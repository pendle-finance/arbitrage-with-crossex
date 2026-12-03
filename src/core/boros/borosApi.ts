/**
 * `BorosOrderClient` implemented directly against the Boros REST API
 * (https://api-boros.pendle.finance/apis/docs) — no `@pendle/boros-sdk-public`.
 *
 * WHY DIRECT. The SDK's `bulkPlaceOrders` hardcodes `requireSuccess: false`
 * when it submits, so a two-leg batch is best-effort by construction: one leg
 * can revert while the other fills, and the user is left silently directional.
 * The endpoint underneath accepts the flag — `POST /v1/send-txs/bulk-calls`
 * documents `requireSuccess` as "the on-chain `tryAggregate` reverts the entire
 * batch when any inner call fails" — so going direct is what makes an ATOMIC
 * pair possible at all. Everything else here follows from removing that one
 * layer.
 *
 * ⚠ ATOMIC IS NOT THE SAME AS FULLY FILLED. `requireSuccess` guarantees the
 * legs stand or fall TOGETHER: no leg can be rejected while the other trades.
 * It does NOT make an IOC fill completely — an order that matches only part of
 * its size succeeds, it does not revert. So a pair can still come back with two
 * partial fills of different sizes, and the residual reporting downstream
 * stays exactly as necessary as it was.
 *
 * The flow is three calls, all unauthenticated — the agent signature IS the
 * authorisation:
 *
 *   1. POST /v1/calldata-builder/agent/place-order   → calldata per leg
 *   2. POST /v1/send-txs/bulk-calls                  → sign each, submit as ONE
 *                                                      tryAggregate
 *   3. POST /v1/send-txs/tx-status-with-events       → per-call fills
 *
 * Three things the SDK made harder and the API does not:
 *
 * - `rate` is just the rate. The SDK's generated DTO still calls it `rate`
 *   while the backend wanted `desiredRate`, so the old client sent both. The
 *   documented field here is `rate` (human-readable, e.g. 0.085), required for
 *   IOC, and the backend rounds it to the nearest tick in the direction that
 *   favours the user. No workaround needed.
 * - Fills come back as a plain size. `MarketOrderExecutedItem.size` is an
 *   "absolute filled size as a bigint string", already grouped by the
 *   tryAggregate call that emitted it — so there is no packed `Trade` word to
 *   unpack, no signed int128 in the high bits, and no way for a short leg to
 *   render as ~2^256.
 * - No RPC. The relayer submits and pays from the account's off-chain gas
 *   budget, so this module never opens a chain connection.
 *
 * Key handling is unchanged: a DELEGATED AGENT key signs, never the root
 * wallet. Deposits and withdrawals need root, and this module has no verb for
 * either, so the worst a leaked agent key can do is trade.
 */
import { BOROS_NETWORK } from '../../../web/src/lib/borosNetwork';
import { keccak256, formatUnits, parseUnits, type Hex } from 'viem';
import { privateKeyToAccount } from 'viem/accounts';
import { CoreError } from '../errors';
import type { BorosLegDirection } from './pair';
import {
  classifyLegFailure,
  describeLegFailure,
  extractApiDetail,
  type BorosClosePositionRequest,
  type BorosLegFill,
  type BorosMarketOrderRequest,
  type BorosOrderClient,
  type BorosRollSimulation,
  type PlaceOrdersOptions,
} from './orders';

/** The documented production host (the spec's only `servers` entry). */
export const BOROS_API_BASE = BOROS_NETWORK.apiBase;

/** Boros sizes and rates are 18-decimal fixed point on the wire. */
const DECIMALS = 18;

/** Arbitrum One, and the router the agent signature is bound to. Both are
 * part of the EIP-712 domain, so a wrong value produces a signature the
 * backend rejects rather than anything silently mis-sent. */
const CHAIN_ID = BOROS_NETWORK.chainId;
const ROUTER_ADDRESS = BOROS_NETWORK.routerAddress;

/** `marketId` sentinel for a CROSS account — max uint24. */
export const CROSS_MARKET_ID = 0xff_ff_ff;

/**
 * Whole cents of USD as a `payTreasury` amount in a collateral token.
 *
 * `payTreasury` moves scaled cash (18 decimals) in the token of the market it
 * is charged on (MarginManager._transferToTreasury), and the backend credits
 * `amount × token.usdPrice` to the gas budget. So $1 is 1e18 only for a $1
 * token; in the ETH zone it is 1e18 / ethPrice. Rounded UP so the credit never
 * lands under the dollars asked for. Integer maths from here on: the price is
 * fixed to 8 decimals once, and no float ever reaches the amount.
 */
export function usdCentsToCollateralWei(cents: number, priceUsd: number): bigint {
  if (!Number.isInteger(cents) || cents <= 0) throw new CoreError(`invalid top-up amount: ${cents} cents`, 'validation');
  if (!Number.isFinite(priceUsd) || priceUsd <= 0) {
    throw new CoreError('the collateral price is unknown, so a dollar amount cannot be converted', 'validation');
  }
  const priceE8 = BigInt(Math.round(priceUsd * 1e8));
  if (priceE8 <= 0n) throw new CoreError('the collateral price is unknown, so a dollar amount cannot be converted', 'validation');
  const numerator = BigInt(cents) * 10n ** BigInt(DECIMALS - 2) * 10n ** 8n;
  return (numerator + priceE8 - 1n) / priceE8;
}

export { AUTO_TOP_UP_BELOW_USD, AUTO_TOP_UP_USD } from './client';
import { AUTO_TOP_UP_BELOW_USD, AUTO_TOP_UP_USD } from './client';

/** Side enum on the wire: 0 = LONG, 1 = SHORT. */
const SIDE_LONG = 0;
const SIDE_SHORT = 1;

/**
 * Time-in-force 1 = IOC: take what the book gives, cancel the rest. GTC would
 * leave a resting order nobody asked for; FOK turns every thin book into a
 * total miss rather than a partial fill the panel can report and complete.
 * (The roll-over is the exception — its legs go FOK, because there a total
 * miss is the point.)
 */
const TIF_IOC = 1;
const TIF_FOK = 2;

/**
 * Orderbook-only routing, matching what the SDK sent (`ammId ?? 0`). Omitting
 * the field would let the builder also route through the market's active AMM —
 * a behaviour change, so it is opted out of explicitly rather than by default.
 */
const AMM_ORDERBOOK_ONLY = 0;

/** How long one submission may take before the fill state is UNKNOWN. */
const SUBMIT_TIMEOUT_MS = 60_000;
/** How long a roll preview reuses its account reads (see `previewRead`). */
const PREVIEW_READ_TTL_MS = 15_000;
/** Boros books a payTreasury credit only once sync indexes it (9.4 s after the tx, staging 2026-10-21). */
const GAS_CREDIT_POLLS = 20;

/** How long an unsure send is traced before it stays "may or may not have
 * filled": 10 reads, 3 s apart (5 compute units each). */
const TRACE_POLLS = 10;
const TRACE_POLL_MS = 3_000;
const MAY_HAVE_FILLED_HINT = ', so it may or may not have filled. Check the position on Boros before you send again.';

/** The backend's per-call error for the calls that did NOT fail when a
 * `requireSuccess` batch is refused in simulation (send-txs.service). */
const BATCH_ABORTED = /Batch aborted: requireSuccess=true/i;

/** The EIP-712 message an agent signs to authorise one call. Field names and
 * types come from the router ABI's `agentExecute` message struct. */
const PENDLE_SIGN_TX_TYPES = {
  PendleSignTx: [
    { name: 'account', type: 'bytes21' },
    { name: 'connectionId', type: 'bytes32' },
    { name: 'nonce', type: 'uint64' },
  ],
} as const;

const EIP712_DOMAIN = {
  name: 'Pendle Boros Router',
  version: '1.0',
  chainId: CHAIN_ID,
  verifyingContract: ROUTER_ADDRESS as Hex,
} as const;

/** Minimal fetch seam — POST with a JSON body, plus GET for the reads. */
export type ApiFetch = (
  url: string,
  init?: {
    method?: string;
    headers?: Record<string, string>;
    body?: string;
    signal?: AbortSignal;
  },
) => Promise<{ ok: boolean; status: number; json(): Promise<unknown> }>;

export interface BorosApiConfig {
  /** The ROOT account's address. This module never holds its key. */
  root: Hex;
  /** Boros sub-account id (0 for the default). */
  accountId: number;
  /** The delegated agent's private key, already approved on-chain by the root
   * wallet. Generating and approving it is a one-time setup step elsewhere. */
  agentPrivateKey: Hex;
  /** marketId → collateral tokenId, needed to pack a MarketAcc. Async so the
   * caller can serve it off the same TTL-cached markets read the routes use. */
  tokenIdForMarket: (marketId: number) => Promise<number | undefined> | number | undefined;
  /** USD price of one collateral token (tokenId), null when unpriceable. A gas
   * top-up is paid from the cross margin of the market it is charged on, in
   * THAT market's token, so a dollar has to be converted at this price.
   * Without it an order cannot carry its own top-up. Async for the same reason
   * as `tokenIdForMarket`: it comes off the routes' cached markets read. */
  collateralPriceUsd?: (tokenId: number) => Promise<number | null | undefined> | number | null | undefined;
  baseUrl?: string;
  fetchImpl?: ApiFetch;
  /** Receipt polling, exposed so tests need no timers. */
  statusAttempts?: number;
  sleep?: (ms: number) => Promise<void>;
}

// ---------------------------------------------------------------------------
// Packing
// ---------------------------------------------------------------------------

const toHex = (v: bigint, bytes: number): Hex => `0x${v.toString(16).padStart(bytes * 2, '0')}`;

/**
 * The account an order is CHARGED against, as bytes26.
 *
 * ⚠ `marketAcc` and `marketId` are SEPARATE fields on an order: `marketId`
 * says which book to trade, `marketAcc` says which account pays. Packing the
 * traded marketId in here addresses a per-market account holding no cash, and
 * the venue answers "[SIMULATE] Top up at least ~$10 to trade" about an account
 * the user never funded and cannot see. Cross accounts use CROSS_MARKET_ID.
 *
 * Layout: root (20B) · accountId (1B) · tokenId (2B) · marketId (3B).
 */
export function packMarketAcc(
  root: Hex,
  accountId: number,
  tokenId: number,
  marketId: number,
): Hex {
  const packed =
    (BigInt(root) << 48n) |
    (BigInt(accountId) << 40n) |
    (BigInt(tokenId) << 24n) |
    BigInt(marketId);
  return toHex(packed, 26);
}

/** The signer's account handle, as bytes21: root (20B) · accountId (1B). */
export function packAccount(root: Hex, accountId: number): Hex {
  return toHex((BigInt(root) << 8n) | BigInt(accountId), 21);
}

/**
 * A JS number as a plain decimal string `parseUnits` will accept.
 *
 * `String(n)` switches to exponential notation at both ends (`1e-18`, `1e+21`)
 * and parseUnits rejects that outright, so a legitimately tiny or huge size
 * would throw at submit rather than trade.
 */
export function decimalString(n: number): string {
  if (!Number.isFinite(n)) throw new CoreError(`size ${n} is not a finite number`, 'validation');
  if (Math.abs(n) >= 1e21) {
    throw new CoreError(`size ${n} is out of range for an 18-decimal amount`, 'validation');
  }
  const [mantissa, exponent] = String(Math.abs(n)).split('e');
  const plain = exponent === undefined ? mantissa : `0.${'0'.repeat(-Number(exponent) - 1)}${mantissa.replace('.', '')}`;
  const [whole, fraction = ''] = plain.split('.');
  const cut = fraction.slice(0, DECIMALS).replace(/0+$/, '');
  return `${n < 0 ? '-' : ''}${whole}${cut ? `.${cut}` : ''}`;
}

/**
 * The venue's own 18-decimal size as a magnitude, or null when it is not an
 * integer this can trust.
 *
 * Deliberately strict, and matched by a REGEX rather than left to `BigInt`:
 * `BigInt('')` is `0n`, not a throw, so an absent field would have become a
 * cap of ZERO and truncated the close to nothing — the opposite failure, and a
 * worse one. Anything that is not a plain integer literal (a decimal point,
 * exponent notation, an empty string) means the field is not the shape this
 * cap assumes, and inventing a ceiling out of it beats having none only if it
 * is right.
 */
export function absWei(raw: string): bigint | null {
  const t = raw.trim();
  if (!/^-?\d+$/.test(t)) return null;
  const n = BigInt(t);
  return n < 0n ? -n : n;
}

// ---------------------------------------------------------------------------
// Wire shapes (only the fields this module reads)
// ---------------------------------------------------------------------------

interface PlaceOrderCall {
  calldata: Hex;
  accountId?: number;
}
interface SignedCall {
  agent: string;
  message: { account: Hex; connectionId: Hex; nonce: string };
  signature: Hex;
  calldata: Hex;
}
/** The venue's roll-over preview, as it comes off the wire (18-decimal strings). */
interface RollOverSimulationWire {
  status?: string;
  reason?: { errorCode: string; message: string } | null;
  preState?: { availableInitialMargin?: string };
  exitState?: { availableInitialMargin?: string } | null;
  postState?: { availableInitialMargin?: string } | null;
  marginRequired?: string;
  orders?: Array<{
    action: 'close' | 'open';
    marketId: number;
    filled?: boolean;
    matched?: { size: string; rate: number } | null;
    fee?: string | null;
    error?: string | null;
  }>;
}

interface TxResponse {
  txHash?: string;
  status?: string;
  index?: number;
  error?: string;
}
interface MarketOrderExecuted {
  marketId?: number;
  size?: string;
  side?: number;
  /** The taker's MarketAcc. */
  user?: string;
}
/** `/v1/send-txs/trace` for one (agent, nonce). */
interface TraceResponse {
  submissionStatus?: 'HAVENT_SEEN' | 'PROCESSING' | 'PROCESSED' | 'SEND_FAILED';
  result?: { txHash?: string };
}
interface TxStatusItem {
  status?: string;
  index?: number;
  error?: string;
  marketOrdersExecuted?: MarketOrderExecuted[];
}
interface TxStatusResponse {
  status?: string;
  statuses?: TxStatusItem[];
}

/**
 * A usable sentence out of an API error body, rather than a bare status code.
 *
 * Deliberately the SAME extractor `describeLegFailure` uses: `classifyLegFailure`
 * regex-matches the text produced here, so a second key list would sort the same
 * venue response into a different failure category.
 */
function describeApiError(status: number, body: unknown): string {
  const detail = extractApiDetail(body);
  return detail ? `HTTP ${status}: ${detail}` : `HTTP ${status}`;
}

export function makeBorosApiOrderClient(config: BorosApiConfig): BorosOrderClient {
  const base = (config.baseUrl ?? BOROS_API_BASE).replace(/\/$/, '');
  const fetchImpl: ApiFetch =
    config.fetchImpl ?? (globalThis.fetch as unknown as ApiFetch);
  const account = privateKeyToAccount(config.agentPrivateKey);
  const statusAttempts = config.statusAttempts ?? 5;
  const sleep = config.sleep ?? ((ms: number) => new Promise<void>((r) => setTimeout(r, ms)));

  const call = async <T>(path: string, body?: unknown, method = 'POST'): Promise<T> => {
    let resp: Awaited<ReturnType<ApiFetch>>;
    try {
      resp = await fetchImpl(`${base}${path}`, {
        method,
        headers: { 'content-type': 'application/json' },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      });
    } catch (err) {
      throw new CoreError(
        `Boros API ${path} is unreachable: ${(err as Error)?.message ?? err}`,
        'network',
      );
    }
    let json: unknown = null;
    try {
      json = await resp.json();
    } catch {
      json = null;
    }
    if (!resp.ok) {
      throw new CoreError(
        `Boros API ${path} — ${describeApiError(resp.status, json)}`,
        resp.status === 429 ? 'rate-limited' : 'venue-rejected',
        { status: resp.status },
      );
    }
    return json as T;
  };

  const withTimeout = async <T>(p: Promise<T>, what: string): Promise<T> => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        p,
        new Promise<never>((_, reject) => {
          timer = setTimeout(
            () => reject(new CoreError(`Boros ${what} timed out`, 'network')),
            SUBMIT_TIMEOUT_MS,
          );
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  };

  const marketAccFor = async (marketId: number): Promise<Hex> => {
    const tokenId = await config.tokenIdForMarket(marketId);
    if (tokenId === undefined) {
      throw new CoreError(`unknown collateral token for Boros market ${marketId}`, 'symbol-invalid');
    }
    // Cross: this panel's pairs share one collateral pool.
    return packMarketAcc(config.root, config.accountId, tokenId, CROSS_MARKET_ID);
  };

  /**
   * Sign one calldata per entry.
   *
   * Nonces are per signer and the endpoint rejects "unsorted/used" ones, so
   * they are handed out strictly ascending from a single millisecond-derived
   * base — the same scheme the SDK used, kept so a mixed deployment cannot
   * collide.
   */
  const signCalls = async (calldatas: Hex[]): Promise<SignedCall[]> => {
    const packedAccount = packAccount(config.root, config.accountId);
    const baseNonce = Date.now() * 1000;
    return Promise.all(
      calldatas.map(async (calldata, i) => {
        const message = {
          account: packedAccount,
          connectionId: keccak256(calldata),
          nonce: BigInt(baseNonce + i),
        };
        const signature = await account.signTypedData({
          domain: EIP712_DOMAIN,
          types: PENDLE_SIGN_TX_TYPES,
          primaryType: 'PendleSignTx',
          message,
        });
        return {
          agent: account.address,
          // The wire wants the nonce as a string; everything else is hex.
          message: { ...message, nonce: message.nonce.toString() },
          signature,
          calldata,
        };
      }),
    );
  };

  /**
   * Submit signed calls as ONE tryAggregate.
   *
   * `requireSuccess` is the whole point of talking to this endpoint directly:
   * with several calls it is TRUE, so the batch is all-or-nothing. A single
   * call passes false — there is nothing to be atomic with, and true would
   * only turn a plain rejection into a less specific revert.
   */
  const submitCalls = async (datas: SignedCall[]): Promise<TxResponse[]> => {
    const out = await withTimeout(
      call<TxResponse[]>('/v1/send-txs/bulk-calls', {
        datas,
        requireSuccess: datas.length > 1,
      }),
      'order submission',
    );
    return Array.isArray(out) ? out : [];
  };

  /**
   * Per-call fills for a submitted transaction.
   *
   * Returns null when the status never resolves — which is a genuinely UNKNOWN
   * fill state, not a zero fill, and the caller must report it as such.
   */
  const fillsByIndex = async (txHash: string): Promise<Map<number, TxStatusItem> | null> => {
    for (let attempt = 0; attempt < statusAttempts; attempt += 1) {
      let res: TxStatusResponse | null = null;
      try {
        res = await call<TxStatusResponse>('/v1/send-txs/tx-status-with-events', { txHash });
      } catch {
        res = null;
      }
      const statuses = res?.statuses;
      if (Array.isArray(statuses) && statuses.length > 0) {
        return new Map(statuses.map((s, i) => [s.index ?? i, s]));
      }
      if (attempt < statusAttempts - 1) await sleep(1_000);
    }
    return null;
  };

  const readGasBalance = async (): Promise<number | null> => {
    const res = await call<{ balanceInUSD?: number }>(
      `/v1/accounts/gas-balance?root=${config.root}`,
      undefined,
      'GET',
    );
    return typeof res?.balanceInUSD === 'number' ? res.balanceInUSD : null;
  };

  /**
   * `cents`, not dollars: the exact integer→wei step is the whole point, so
   * no float ever reaches the amount.
   *
   * Charged to the CROSS account of `marketId`'s collateral zone, in that
   * zone's token — the dollars are converted at the token's price. Throws when
   * the zone or its price cannot be read: guessing would either pay from the
   * wrong zone or treat token units as dollars.
   */
  const buildPayTreasuryCalldata = async (cents: number, marketId: number): Promise<Hex[]> => {
    const tokenId = await config.tokenIdForMarket(marketId);
    if (tokenId === undefined) {
      throw new CoreError(`Boros market ${marketId} is not listed, so its collateral is unknown.`, 'validation');
    }
    const priceUsd = config.collateralPriceUsd ? await config.collateralPriceUsd(tokenId) : null;
    if (typeof priceUsd !== 'number' || !(priceUsd > 0)) {
      throw new CoreError(
        `The USD price of Boros collateral token ${tokenId} is unknown, so a $${cents / 100} gas top-up cannot be converted into it.`,
        'venue-rejected',
      );
    }
    const { calls } = await call<{ calls: PlaceOrderCall[] }>(
      '/v1/calldata-builder/agent/pay-treasury',
      {
        accountId: config.accountId,
        isCross: true,
        marketId,
        amount: usdCentsToCollateralWei(cents, priceUsd).toString(),
      },
    );
    if (!calls?.length) {
      throw new CoreError(
        `Boros returned no calldata for a $${cents / 100} gas top-up.`,
        'venue-rejected',
      );
    }
    return calls.map((c) => c.calldata as Hex);
  };

  /**
   * The top-up an order carries so it can pay its own gas — see
   * AUTO_TOP_UP_BELOW_USD. Empty when the budget is healthy, unreadable, or
   * the collateral cannot be priced.
   *
   * Charged on `marketId`, a market the batch itself trades, unless
   * `pickMarket` names another zone because this one cannot spare it.
   * Charging the USD zone regardless refused every order from an account with
   * no USDT (its `_checkIMStrict` reverts, and `requireSuccess` takes the
   * whole batch down with it).
   *
   * Best effort ON PURPOSE. Every failure here returns [] and lets the order go
   * out: the budget may well be fine, and refusing to trade because a
   * supplementary read failed would reinstate exactly the dead end this
   * removes. If the balance really was too low the venue refuses the bundle and
   * `classifyLegFailure` reports that as a gas failure, which is the truth.
   */
  const autoTopUpCalldata = async (
    reducing: boolean,
    marketId: number | undefined,
    pickMarket?: PlaceOrdersOptions['gasTopUpMarket'],
    /** Top up whatever the balance: the relayer just refused it for gas. */
    always = false,
  ): Promise<Hex[]> => {
    if (!config.collateralPriceUsd || marketId === undefined) return [];
    try {
      const balance = await readGasBalance();
      // An EXIT is funded at debt, or when the relayer has just refused it for
      // gas (`always`): a balance a few cents above zero can still be short of
      // the cents a close costs. Topping up every low balance would spend a
      // dollar of margin, and add a `_checkIMStrict` that can revert, on closes
      // that did not need it. An OPEN keeps the buffer: it is the order that
      // should not stall next time.
      const floor = reducing ? 0 : AUTO_TOP_UP_BELOW_USD;
      if (balance === null || (!always && balance >= floor)) return [];
      // A negative budget is debt. Clear it and leave the full amount on top,
      // which is what Boros charges its own users in the same state.
      //
      // Counted in CENTS, and the wei built from those, so no float tail
      // reaches the amount: $1.80 as a float is 1.80000000000000004…. Round
      // rather than ceil — a sub-cent under-recovery of the debt is absorbed by
      // the whole dollar sitting on top of it.
      const owed = balance < 0 ? -balance : 0;
      const cents = Math.round(AUTO_TOP_UP_USD * 100) + Math.round(owed * 100);
      return await buildPayTreasuryCalldata(cents, pickMarket ? pickMarket(cents / 100, marketId) : marketId);
    } catch {
      return [];
    }
  };

  const buildOrderCalldata = async (req: BorosMarketOrderRequest, tif: number): Promise<Hex> => {
    const { calls } = await call<{ calls: PlaceOrderCall[] }>(
      '/v1/calldata-builder/agent/place-order',
      {
        marketAcc: await marketAccFor(req.marketId),
        marketId: req.marketId,
        side: req.direction === 'long' ? SIDE_LONG : SIDE_SHORT,
        size: (req.sizeWei ?? parseUnits(decimalString(req.size), DECIMALS)).toString(),
        tif,
        // The worst rate this leg accepts. `slippage` is deliberately NOT sent
        // alongside: the backend derives its guard from mid ± slippage, which
        // would silently replace the bound the user's tolerance produced.
        rate: req.limitApr,
        ammId: AMM_ORDERBOOK_ONLY,
      },
    );
    const calldata = calls?.[0]?.calldata;
    if (!calldata) {
      throw new CoreError(
        `Boros returned no calldata for the ${req.marketId} order`,
        'venue-rejected',
      );
    }
    return calldata;
  };

  const emptyLeg = (req: BorosMarketOrderRequest) => ({
    marketId: req.marketId,
    direction: req.direction,
    filledSize: 0,
    shortfallSize: req.size,
    execApr: null,
    feeSize: null,
  });
  const failedLeg = (req: BorosMarketOrderRequest, message: string, cause?: 'this-leg' | 'batch'): BorosLegFill => ({
    ...emptyLeg(req),
    failure: {
      // This used to pass `marketEntered: true`, arguing that since every order
      // carries `enterMarket`, "Top up ~$10" could only mean gas. Backwards:
      // carrying `enterMarket` is what MAKES the venue run its minimum-cash
      // check. The classifier reads the sentence itself now.
      code: classifyLegFailure(new Error(message)),
      message,
      ...(cause ? { cause } : {}),
    },
  });
  /**
   * A leg refused before anything reached the chain — calldata could not be
   * built, or the submission itself was turned away with a status code. The
   * fill state is CERTAIN (nothing traded), so a transport-style error here
   * is reported as a plain refusal, never as "may or may not have filled".
   */
  const neverSentLeg = (req: BorosMarketOrderRequest, err: unknown): BorosLegFill => {
    const message = describeLegFailure(err);
    const code = classifyLegFailure(err);
    return { ...emptyLeg(req), failure: { code: code === 'unknown' ? 'rejected' : code, message } };
  };
  /**
   * A leg whose outcome the venue never told us. NOT a zero fill: it may have
   * traded, so the message has to send the user to look rather than to retry.
   */
  const unknownLeg = (req: BorosMarketOrderRequest, message: string): BorosLegFill => ({
    ...emptyLeg(req),
    failure: { code: 'unknown', message },
  });
  /** A leg read off the market orders it executed on-chain. */
  const filledLeg = (req: BorosMarketOrderRequest, executed: MarketOrderExecuted[] = [], noneMessage = 'Nothing matched inside the rate bound.'): BorosLegFill => {
    const filled = executed.reduce((sum, e) => sum + Number(formatUnits(BigInt(e.size ?? '0'), DECIMALS)), 0);
    // An 18-decimal size cannot survive a float64 round-trip exactly: a full
    // 100,000 fill comes back as 99999.99999999999, and without a dust band
    // every complete fill would report a phantom residual.
    const dust = Math.max(1e-12, req.size * 1e-9);
    const shortfallRaw = req.size - filled;
    const shortfall = shortfallRaw > dust ? shortfallRaw : 0;
    return {
      marketId: req.marketId,
      direction: req.direction,
      filledSize: filled,
      shortfallSize: shortfall,
      // No event carries an execution rate, and inventing one from the
      // estimate would report a fill the user did not get.
      execApr: null,
      // The execution events carry no fee, so this is genuinely unsaid
      // rather than zero.
      feeSize: null,
      failure:
        shortfall > 0
          ? {
              code: 'insufficient-depth' as const,
              message: filled === 0 ? noneMessage : `Only ${filled} of ${req.size} matched inside the rate bound.`,
            }
          : null,
    };
  };

  /**
   * What became of a batch whose answer never came back (a 408, a 5xx, a
   * timeout, or a reply with no transaction). Boros keeps a trace per agent
   * and nonce for 24 h. Null while the trace cannot settle it, so the caller
   * keeps "may or may not have filled".
   *
   * The trace names the transaction but not each call's place in it (the
   * relayer may merge other signers' calls into it), so a leg's fill is the
   * market orders this account took on its market and side.
   */
  const tracedLegs = async (reqs: BorosMarketOrderRequest[], legSigned: SignedCall[]): Promise<BorosLegFill[] | null> => {
    const trace = (s: SignedCall) =>
      call<TraceResponse>('/v1/send-txs/trace', { agent: account.address, nonce: s.message.nonce }).catch(() => null);
    let first: TraceResponse | null = null;
    for (let poll = 0; poll < TRACE_POLLS; poll += 1) {
      first = await trace(legSigned[0]);
      if (first?.submissionStatus === 'PROCESSED' || first?.submissionStatus === 'SEND_FAILED') break;
      if (poll < TRACE_POLLS - 1) await sleep(TRACE_POLL_MS);
    }
    // SEND_FAILED is set only when no transaction went out (trace.service).
    if (first?.submissionStatus === 'SEND_FAILED') {
      return reqs.map((req) => neverSentLeg(req, new Error('Boros could not send the batch, so nothing traded. Try again.')));
    }
    if (first?.submissionStatus !== 'PROCESSED') return null;
    // One submission, one status. The transaction is named per call.
    const rest = await Promise.all(legSigned.slice(1).map(trace));
    const txHashes = [first, ...rest].map((t) => (t?.submissionStatus === 'PROCESSED' ? (t.result?.txHash ?? null) : undefined));
    const byTx = new Map(
      await Promise.all([...new Set(txHashes.filter((h): h is string => !!h))].map(async (h) => [h, await fillsByIndex(h)] as const)),
    );
    const marketAccs = await Promise.all(reqs.map((req) => marketAccFor(req.marketId)));
    return reqs.map((req, i) => {
      const txHash = txHashes[i];
      if (txHash === undefined) return unknownLeg(req, `Boros did not say what became of this order${MAY_HAVE_FILLED_HINT}`);
      // PROCESSED with no transaction for this call: its check before sending failed.
      if (txHash === null) return neverSentLeg(req, new Error('Boros refused this order before sending it, so nothing traded.'));
      const statuses = byTx.get(txHash);
      // Two legs on one market and side cannot be told apart by their fills.
      const twin = reqs.some((o, j) => j !== i && o.marketId === req.marketId && o.direction === req.direction);
      if (!statuses || twin) return unknownLeg(req, `Submitted as ${txHash} but its fills could not be read${MAY_HAVE_FILLED_HINT}`);
      const side = req.direction === 'long' ? SIDE_LONG : SIDE_SHORT;
      const acc = marketAccs[i].toLowerCase();
      const executed = [...statuses.values()]
        .flatMap((s) => s.marketOrdersExecuted ?? [])
        .filter((e) => e.marketId === req.marketId && e.side === side && e.user?.toLowerCase() === acc);
      return filledLeg(req, executed, `Boros sent ${txHash}, and this order did not trade in it.`);
    });
  };

  /** `bulkCancels` calldata clearing every resting order on these markets. */
  const cancelCalldatas = async (marketIds: number[] = []): Promise<Hex[]> => {
    const perMarket = await Promise.all(
      marketIds.map(async (marketId) => {
        const marketAcc = await marketAccFor(marketId);
        const { calls } = await call<{ calls: PlaceOrderCall[] }>('/v1/calldata-builder/agent/cancel-orders', {
          markets: [{ marketAcc, marketId, cancelAll: true, orderIds: [] }],
        });
        return (calls ?? []).map((c) => c.calldata as Hex);
      }),
    );
    return perMarket.flat();
  };

  /**
   * An open roll window previews on a poll (4 s until 1.7.6, now 10 s), and
   * the venue meters each client IP at 200 computing units a minute (the
   * root's market-acc infos cost 5). Read afresh on every 4 s poll, the
   * preview alone spent 14 units a poll, 210 a minute, and every read from the IP failed with 429 until the minute
   * turned. So a polled preview reuses its account reads for
   * PREVIEW_READ_TTL_MS. The check before a send reads fresh (`fresh`), and a
   * send or a cancel clears the reads before it starts and after it ends, so
   * no read taken mid-send outlives it.
   */
  const previewReads = new Map<string, { at: number; value: Promise<unknown> }>();
  const previewRead = <T>(key: string, load: () => Promise<T>): Promise<T> => {
    const hit = previewReads.get(key);
    if (hit && Date.now() - hit.at < PREVIEW_READ_TTL_MS) return hit.value as Promise<T>;
    const value = load();
    previewReads.set(key, { at: Date.now(), value });
    value.catch(() => previewReads.delete(key));
    return value;
  };

  type MarketAccInfo = { marketAcc?: string; positions?: Array<{ marketId: number; signedSize?: string; orders?: unknown[] }> };
  const readMarketAccInfos = async (cached = false): Promise<MarketAccInfo[]> => {
    const read = async () =>
      (await call<{ results?: MarketAccInfo[] }>(`/v1/accounts/market-acc-infos-by-root?root=${config.root}`, undefined, 'GET')).results ?? [];
    return cached ? previewRead('infos', read) : read();
  };
  const readEnteredMarkets = (marketAcc: string, cached = false) => {
    const read = () =>
      call<{ results?: Array<{ marketId: number; isMatured?: boolean }> }>(`/v1/accounts/entered-markets?marketAcc=${marketAcc}`, undefined, 'GET');
    return cached ? previewRead(`entered:${marketAcc}`, read) : read();
  };

  /**
   * `enterExitMarkets` calldata that frees market slots on the cross accounts
   * these markets trade on, for the head of the same batch.
   *
   * A cross account may be in only so many markets (`MMMarketLimitExceeded`,
   * MarginManager.sol), and a matured market keeps its slot until it is
   * exited. The core builder the Boros app uses exits markets before every
   * order (pendle-backend-v3 `TradeService.getExitMarketIds`); the open-api
   * `place-order` this client uses does not, so it is done here:
   * - always, every matured market: the contract lets a matured market go
   *   even with a residual position (MarketHubEntry.sol `exitMarket`);
   * - with `withEmpty`, also every market holding no position and no order.
   * Never a market this batch trades.
   *
   * Best effort, like the gas top-up: a failed read sends the batch without
   * exits, and the venue stays the check.
   */
  /**
   * The cross markets an opening batch exits at its head, per account: every
   * matured one, and with `withEmpty` every one holding no position and no
   * order. Never a market the batch trades. Empty when they cannot be read.
   */
  const exitMarketIdsFor = async (marketIds: number[], withEmpty: boolean, cached = false): Promise<Array<{ marketAcc: string; ids: number[] }>> => {
    try {
      const keep = new Set(marketIds);
      const accs = [...new Set((await Promise.all(marketIds.map(marketAccFor))).map((a) => a.toLowerCase()))];
      const infos = withEmpty ? await readMarketAccInfos(cached) : [];
      const out: Array<{ marketAcc: string; ids: number[] }> = [];
      for (const marketAcc of accs) {
        const { results } = await readEnteredMarkets(marketAcc, cached);
        const exits = new Set((results ?? []).filter((m) => m.isMatured === true).map((m) => m.marketId));
        const positions = infos.find((r) => r.marketAcc?.toLowerCase() === marketAcc)?.positions ?? [];
        for (const p of positions) {
          if (BigInt(p.signedSize ?? '0') === 0n && (p.orders ?? []).length === 0) exits.add(p.marketId);
        }
        const ids = [...exits].filter((id) => !keep.has(id));
        if (ids.length > 0) out.push({ marketAcc, ids });
      }
      return out;
    } catch {
      return [];
    }
  };

  const exitCalldataFor = async (ids: number[]): Promise<Hex[]> => {
    if (ids.length === 0) return [];
    const built = await call<{ calls?: PlaceOrderCall[] }>('/v1/calldata-builder/agent/exit-markets', {
      accountId: config.accountId,
      isCross: true,
      marketIds: ids,
    });
    return (built.calls ?? []).map((c) => c.calldata as Hex);
  };

  const exitCalldatas = async (marketIds: number[], withEmpty: boolean): Promise<Hex[]> => {
    try {
      const out: Hex[] = [];
      for (const { ids } of await exitMarketIdsFor(marketIds, withEmpty)) out.push(...(await exitCalldataFor(ids)));
      return out;
    } catch {
      return [];
    }
  };

  /**
   * The markets the first `closeCount` legs leave empty, to exit between
   * those closes and the opens behind them. The head exits cannot take them:
   * the markets are still live when the batch starts, so at the cap the
   * opens' `enterMarket` breaks it (MMMarketLimitExceeded). Once its close
   * has run, a market at size 0 with no order may go (MarketHubEntry.sol
   * `exitMarket`).
   *
   * A leg counts only when the venue says it takes the WHOLE cross position:
   * the opposite side, the held size to the wei, no order left on the market
   * (none, or the batch cancels them at its head), and no other leg on it. A
   * part close, a market another pair also holds, or a market with an order
   * the batch keeps keeps its slot. Best effort, like the head exits: an
   * unreadable account exits nothing.
   */
  const flatAfterCloses = async (reqs: BorosMarketOrderRequest[], closeCount: number, cancelled: number[] = [], cached = false): Promise<number[]> => {
    if (closeCount <= 0) return [];
    try {
      const infos = await readMarketAccInfos(cached);
      const out: number[] = [];
      for (const req of reqs.slice(0, closeCount)) {
        const marketAcc = (await marketAccFor(req.marketId)).toLowerCase();
        const p = infos.find((r) => r.marketAcc?.toLowerCase() === marketAcc)?.positions?.find((x) => x.marketId === req.marketId);
        const held = BigInt(p?.signedSize ?? '0');
        const size = BigInt(req.sizeWei ?? parseUnits(decimalString(req.size), DECIMALS));
        const flattens = held !== 0n && (held > 0n ? req.direction === 'short' : req.direction === 'long') && (held < 0n ? -held : held) === size;
        const noOrders = (p?.orders ?? []).length === 0 || cancelled.includes(req.marketId);
        if (flattens && noOrders && reqs.filter((r) => r.marketId === req.marketId).length === 1) out.push(req.marketId);
      }
      return out;
    } catch {
      return [];
    }
  };

  /**
   * Run an OPENING batch with the matured exits at its head, and the markets
   * its leading closes empty exited right behind them. In an opening batch
   * the legs ahead of `topUpAfter` are the closes (the roll is the one such
   * batch). When the venue still refuses it for the market cap, nothing
   * traded (the batch is atomic), so it is rebuilt once with the empty
   * markets exited too — the same slots the Boros app frees at the cap.
   */
  const executeOpening = async (
    reqs: BorosMarketOrderRequest[],
    legCalldatas: Hex[],
    opts: PlaceOrdersOptions | undefined,
    cancels: Hex[],
    marketIds: number[],
  ): Promise<BorosLegFill[]> => {
    const [exits, between] = await Promise.all([
      exitCalldatas(marketIds, false),
      flatAfterCloses(reqs, opts?.topUpAfter ?? 0, opts?.cancelOrdersOn).then(exitCalldataFor).catch((): Hex[] => []),
    ]);
    const fills = await execute(reqs, legCalldatas, opts, [...cancels, ...exits], between);
    if (!fills.every((f) => f.failure?.code === 'market-limit' && f.filledSize === 0)) return fills;
    const more = await exitCalldatas(marketIds, true);
    if (more.length === 0 || more.join() === exits.join()) return fills;
    return execute(reqs, legCalldatas, opts, [...cancels, ...more], between);
  };

  const placeMarketOrders = async (
    reqs: BorosMarketOrderRequest[],
    opts?: PlaceOrdersOptions,
  ): Promise<BorosLegFill[]> => {
    if (reqs.length === 0) return [];
    const tif = opts?.timeInForce === 'fill-or-kill' ? TIF_FOK : TIF_IOC;
    let legs: Hex[];
    let cancels: Hex[];
    try {
      [legs, cancels] = await Promise.all([Promise.all(reqs.map((req) => buildOrderCalldata(req, tif))), cancelCalldatas(opts?.cancelOrdersOn)]);
    } catch (err) {
      return reqs.map((req) => neverSentLeg(req, err));
    }
    // A close enters no market, so it needs no slot.
    if (opts?.reducing === true) return execute(reqs, legs, opts, cancels);
    return executeOpening(reqs, legs, opts, cancels, reqs.map((r) => r.marketId));
  };

  const readRollSimulation = (res: RollOverSimulationWire): BorosRollSimulation => {
    const units = (raw: string | null | undefined): number | null =>
      raw === null || raw === undefined ? null : Number(formatUnits(BigInt(raw), DECIMALS));
    return {
      status: res.status === 'Succeed' ? 'Succeed' : 'Refused',
      reason: res.reason ? { code: res.reason.errorCode, message: res.reason.message } : null,
      orders: (res.orders ?? []).map((o) => ({
        action: o.action,
        marketId: o.marketId,
        filled: o.filled === true,
        matchedSize: o.matched ? Math.abs(units(o.matched.size) ?? 0) : null,
        matchedApr: o.matched?.rate ?? null,
        fee: units(o.fee),
        error: o.error ?? null,
      })),
      availableBefore: units(res.preState?.availableInitialMargin) ?? 0,
      availableAfter: units(res.postState?.availableInitialMargin),
      availableAfterExit: units(res.exitState?.availableInitialMargin),
      marginRequired: units(res.marginRequired) ?? 0,
    };
  };

  /**
   * A roll previewed as the batch `placeMarketOrders` sends: the cancels of
   * `cancelOrdersOn` and the market exits at its head, every close, the
   * exits of the markets those closes empty, then every open, FOK, on one
   * simulated account state. The venue sizes
   * each close from the position it holds, capped at the size asked, and
   * judges each order with the rate guard `/place-order` gives it. Like
   * `executeOpening`, a refusal for the market cap is asked again with the
   * empty markets exited too.
   */
  const simulateRollOver = async (
    closes: BorosMarketOrderRequest[],
    opens: BorosMarketOrderRequest[],
    opts?: Pick<PlaceOrdersOptions, 'cancelOrdersOn'> & { fresh?: boolean },
  ): Promise<BorosRollSimulation> => {
    const cancelMarketIds = opts?.cancelOrdersOn ?? [];
    const cached = opts?.fresh !== true;
    const wire = (req: BorosMarketOrderRequest) => ({
      marketId: req.marketId,
      size: req.sizeWei ?? parseUnits(decimalString(req.size), DECIMALS).toString(),
      rate: req.limitApr,
      ammId: AMM_ORDERBOOK_ONLY,
    });
    const marketAcc = await marketAccFor(closes[0].marketId);
    const marketIds = [...closes, ...opens].map((o) => o.marketId);
    const exitsFor = async (withEmpty: boolean): Promise<number[]> =>
      (await exitMarketIdsFor(marketIds, withEmpty, cached)).find((e) => e.marketAcc === marketAcc.toLowerCase())?.ids ?? [];
    const [exits, exitAfterCloseMarketIds] = await Promise.all([
      exitsFor(false),
      flatAfterCloses([...closes, ...opens], closes.length, cancelMarketIds, cached),
    ]);
    const run = async (exitMarketIds: number[]) =>
      readRollSimulation(
        await call<RollOverSimulationWire>('/v2/simulations/roll-over', {
          marketAcc,
          closes: closes.map(wire),
          opens: opens.map((req) => ({ ...wire(req), side: req.direction === 'long' ? SIDE_LONG : SIDE_SHORT })),
          ...(exitMarketIds.length > 0 ? { exitMarketIds } : {}),
          ...(exitAfterCloseMarketIds.length > 0 ? { exitAfterCloseMarketIds } : {}),
          ...(cancelMarketIds.length > 0 ? { cancelMarketIds } : {}),
        }),
      );
    const first = await run(exits);
    if (first.status !== 'Refused' || first.reason?.code !== 'MM_MARKET_LIMIT_EXCEEDED') return first;
    const more = await exitsFor(true);
    return more.length === 0 || more.join() === exits.join() ? first : run(more);
  };

  /**
   * Sign and submit one batch, then read a fill per leg.
   *
   * The top-up sits at `topUpAfter` (default first, which is what the
   * backend's own builders do — payTreasury goes first in
   * getPositionTransferCallData and getCancelOrderCallData).
   *
   * Position does NOT decide whether the batch is funded: the relayer sums
   * the whole submission and checks it once, before anything executes
   * (gas-tracking.service), so the credit counts wherever the call sits.
   * What position does decide is when `payTreasury`'s own `_checkIMStrict`
   * runs (MarginManager.sol) — a caller whose leading legs CLOSE positions
   * places it after them, so that check sees the margin they free.
   */
  const execute = async (...args: Parameters<typeof executeOnce>): ReturnType<typeof executeOnce> => {
    // A send changes the account: no read from before or during it is reused.
    previewReads.clear();
    try {
      return await executeOnce(...args);
    } finally {
      previewReads.clear();
    }
  };
  const executeOnce = async (
    reqs: BorosMarketOrderRequest[],
    legCalldatas: Hex[],
    opts?: PlaceOrdersOptions,
    /** Calls that run ahead of everything else (resting-order cancels). */
    leading: Hex[] = [],
    /** Calls that run after the first `at` legs, ahead of the top-up (the
     * exits of the markets those closes empty). */
    between: Hex[] = [],
    alwaysTopUp = false,
  ): Promise<BorosLegFill[]> => {
    let signed: SignedCall[];
    let topUpCount: number;
    const at = Math.max(0, Math.min(reqs.length, opts?.topUpAfter ?? 0));
    try {
      // Every leg of a batch shares one collateral (an eligible pair must, and
      // a roll moves a position within its token), so the first leg names it.
      const topUp = await autoTopUpCalldata(opts?.reducing === true, reqs[0]?.marketId, opts?.gasTopUpMarket, alwaysTopUp);
      topUpCount = topUp.length;
      signed = await signCalls([...leading, ...legCalldatas.slice(0, at), ...between, ...topUp, ...legCalldatas.slice(at)]);
    } catch (err) {
      return reqs.map((req) => neverSentLeg(req, err));
    }
    // Everything below indexes BY LEG: the leading cancels come first, and the
    // `between` exits then the top-up occupy `inserted` slots starting at leg
    // `at`. Read leg results off a view with those slots removed, or a leg
    // reads another call's outcome as its own.
    const inserted = between.length + topUpCount;
    const submissionIndex = (i: number): number => leading.length + (i < at ? i : i + inserted);
    const legSigned = reqs.map((_, i) => signed[submissionIndex(i)]);
    let responses: TxResponse[];
    try {
      responses = await submitCalls(signed);
    } catch (err) {
      // A 4xx is a refusal at the door (nothing ran). A 408 is the relayer
      // still sending it ("do not resubmit; poll /trace"). A 5xx, a timeout or
      // a dropped connection may have gone through too.
      const status = err instanceof CoreError ? (err.details as { status?: number } | undefined)?.status : undefined;
      if (status !== undefined && status < 500 && status !== 408) {
        // The relayer charges gas before it sends, and a close tops up only at
        // debt, so a budget a few cents above zero is refused here. Nothing
        // ran: send it once more carrying the top-up.
        if (topUpCount === 0 && !alwaysTopUp && classifyLegFailure(err) === 'no-gas') {
          return executeOnce(reqs, legCalldatas, opts, leading, between, true);
        }
        return reqs.map((req) => neverSentLeg(req, err));
      }
      const traced = await tracedLegs(reqs, legSigned);
      if (traced) return traced;
      throw err;
    }
    const afterLead = responses.slice(leading.length);
    const legResponses = [...afterLead.slice(0, at), ...afterLead.slice(at + inserted)];

    // With `requireSuccess` the legs stand or fall together, so one error is
    // the whole batch's — the top-up's included: it is in the same submission,
    // so if it reverted nothing else traded either. Report every leg failed
    // rather than implying the others might have traded.
    //
    // ⚠ Under `requireSuccess` EVERY call carries an error: the one that
    // failed carries the reason, the rest "Batch aborted". Report the reason,
    // wherever it sits — the first error in the array is the top-up's or leg
    // A's "aborted" whenever the real failure is behind it.
    const failure =
      responses.find((r) => r?.error && !BATCH_ABORTED.test(r.error)) ?? responses.find((r) => r?.error);
    if (failure) {
      // The top-up's own refusal (its strict margin check, usually) is named as
      // the top-up's: reported bare it reads as the LEGS lacking margin.
      // Appended, never prefixed — the classifier reads a leading "[SIMULATE]".
      const topUpFailed = afterLead.slice(at + between.length, at + inserted).includes(failure);
      const exitFailed = afterLead.slice(at, at + between.length).includes(failure);
      const reason = topUpFailed
        ? `${failure.error as string} (refused call: the automatic gas top-up, paid from Boros cross margin)`
        : exitFailed
          ? `${failure.error as string} (refused call: the exit of a market the closes leave empty)`
          : (failure.error as string);
      return reqs.map((req, i) => failedLeg(req, reason, legResponses[i] === failure ? 'this-leg' : 'batch'));
    }

    const txHash = responses.find((r) => r?.txHash)?.txHash;
    if (!txHash) {
      const traced = await tracedLegs(reqs, legSigned);
      if (traced) return traced;
      return reqs.map((req) =>
        unknownLeg(
          req,
          'Boros accepted the batch but returned no transaction hash, so the fill state is unknown. Check the position on Boros before you send again.',
        ),
      );
    }

    const byIndex = await fillsByIndex(txHash);
    return reqs.map((req, i) => {
      if (!byIndex) {
        return unknownLeg(
          req,
          `Submitted as ${txHash} but no status came back, so this order may or may not have filled. Check the position on Boros before you send again.`,
        );
      }
      const status = byIndex.get(legResponses[i]?.index ?? submissionIndex(i));
      // A status array that skips this call says nothing about it — exactly
      // the uncertainty the `!byIndex` branch above reports. Falling through
      // would compute `filled` as 0 and claim "nothing matched", telling the
      // user a leg definitively did not trade when it may have; re-issuing on
      // that would double the position.
      if (!status) {
        return unknownLeg(
          req,
          `Submitted as ${txHash} but no status came back for this order, so it may or may not have filled. Check the position on Boros before you send again.`,
        );
      }
      if (status.error) return failedLeg(req, status.error, 'this-leg');

      // Already grouped by the call that emitted them; filtered by market so a
      // merged submission cannot lend one leg another's fill.
      return filledLeg(req, status.marketOrdersExecuted?.filter((e) => e.marketId === undefined || e.marketId === req.marketId));
    });
  };

  return {
    root: config.root,
    placeMarketOrders,
    simulateRollOver,

    async cancelOrders(marketId: number, gasTopUpMarket?: PlaceOrdersOptions['gasTopUpMarket']): Promise<void> {
      const cancels = await cancelCalldatas([marketId]);
      if (!cancels.length) return;
      previewReads.clear();
      let topUp = await autoTopUpCalldata(true, marketId, gasTopUpMarket);
      const send = () => signCalls([...cancels, ...topUp]).then(submitCalls);
      const res = await send()
        .catch(async (err: unknown) => {
          // Refused at the door for gas a few cents above zero (see executeOnce).
          if (topUp.length || classifyLegFailure(err) !== 'no-gas') throw err;
          topUp = await autoTopUpCalldata(true, marketId, gasTopUpMarket, true);
          if (!topUp.length) throw err;
          return send();
        })
        .finally(() => previewReads.clear());
      // An empty result is "we cannot tell",
      // and reporting a cancel that may never have been submitted as done is
      // the one answer a remediation path must not give.
      if (!res.length) {
        throw new CoreError(
          `Boros returned no result for the cancel on market ${marketId} — cannot tell whether it landed.`,
          'venue-rejected',
        );
      }
      const refused = res.find((r) => r?.error && !BATCH_ABORTED.test(r.error)) ?? res.find((r) => r?.error);
      if (refused && res.slice(cancels.length).includes(refused)) {
        throw new CoreError(
          'Gas top-up failed, so nothing was cancelled or closed. Add cash to this coin\'s Boros cross account, then close again. ' +
            `(Boros: ${(refused.error as string).replace(/^\[SIMULATE\] /, '')})`,
          'venue-rejected',
        );
      }
      if (refused) {
        throw new CoreError(`Boros refused the cancel: ${refused.error}`, 'venue-rejected');
      }
      for (let poll = 0; topUp.length && poll < GAS_CREDIT_POLLS; poll += 1) {
        await sleep(1_000);
        if (((await readGasBalance().catch(() => null)) ?? -1) >= 0) return;
      }
    },

    getGasBalance: readGasBalance,

    /**
     * A close is an ordinary opposing market order — Boros has no close
     * primitive and no reduce-only flag — so it goes out on exactly the same
     * path as any other leg and reports its fill and shortfall the same way.
     *
     * ⚠ WHICH IS WHY THE CAP HAS TO BE APPLIED HERE, IN WEI.
     *
     * With no reduce-only flag, nothing at the venue stops a close at flat:
     * an order one unit larger than the position crosses it and opens a fresh
     * one the other way. The route already clamps the size to what is open,
     * but it clamps two DOUBLES — and the order is not built from a double.
     *
     * So the float is only ever allowed to make the order SMALLER here. The
     * venue's own integer is the ceiling, and it is never re-derived.
     */
    async closePosition(req: BorosClosePositionRequest): Promise<BorosLegFill> {
      const asked = parseUnits(decimalString(req.size), DECIMALS);
      const open = absWei(req.openSizeWei);
      const [fill] = await placeMarketOrders([
        {
          marketId: req.marketId,
          direction: req.direction,
          size: req.size,
          limitApr: req.limitApr,
          clientOrderId: req.clientOrderId,
          // A cap we could not read is no cap: fall back to the float the
          // route already clamped, which is exactly the old behaviour rather
          // than a new failure. `openSizeWei` is the venue's own field, so
          // this is a shape change on their side, not a routine case.
          ...(open === null ? {} : { sizeWei: (asked < open ? asked : open).toString() }),
        },
      ], { reducing: true, topUpAfter: 1, gasTopUpMarket: req.gasTopUpMarket });
      return fill;
    },
  };
}
