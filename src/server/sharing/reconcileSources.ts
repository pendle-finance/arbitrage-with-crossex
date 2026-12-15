/** The venue reads and record lookups the reconciler runs on. */
import type { Hex } from 'viem';
import { CROSS_MARKET_ID, packMarketAcc } from '../../core/boros/borosApi';
import { fetchBorosTransactions, norm18, resolveCollateralPricesUsd, type BorosMarket, type FetchLike } from '../../core/boros/client';
import type { Clients } from '../../core/clients';
import type { Store } from '../../engine/db';
import type { TtlCache } from '../cache';
import { jobIdOf, type Job } from '../rebalanceJob';
import type { TwapJob } from '../twap/twapJob';
import type { BorosFill, GateFill, ReconcileDeps, RunOrder } from './reconcile';

/** Pages of 1,000 fills one Gate read may walk. */
const GATE_PAGES = 3;
const GATE_PAGE_SIZE = 1_000;

const num = (v: unknown): number => {
  const n = typeof v === 'string' ? Number(v) : v;
  return typeof n === 'number' && Number.isFinite(n) ? n : 0;
};

const marketsOf = (cache: TtlCache): BorosMarket[] | undefined =>
  cache.peek<BorosMarket[]>('boros:markets:quote') ?? cache.peek<BorosMarket[]>('boros:markets');

export function reconcileSources(opts: {
  cache: TtlCache;
  borosFetch: FetchLike;
  getClients: () => Clients;
  store?: Pick<Store, 'listPairs' | 'listOrders'>;
  rebalance: { read(): Job | null; replaced(): Job | null };
  twaps: { list(): TwapJob[] };
}): Pick<ReconcileDeps, 'borosFills' | 'borosPriceUsd' | 'gateFills' | 'runOrders' | 'runStart'> {
  const { store } = opts;
  return {
    async borosFills(root, marketId, signal): Promise<BorosFill[]> {
      const market = marketsOf(opts.cache)?.find((m) => m.marketId === marketId);
      if (!market) throw new Error('no market');
      // The terminal trades Boros on the cross account only.
      const marketAcc = packMarketAcc(root as Hex, 0, market.tokenId, CROSS_MARKET_ID);
      // Off or a login change ends the read along with the request's own timeout.
      const fetchImpl: FetchLike = (url, init) => opts.borosFetch(url, { ...init, signal: init?.signal ? AbortSignal.any([init.signal, signal]) : signal });
      const { txns } = await fetchBorosTransactions(fetchImpl, marketAcc, marketId, { pages: 1 });
      return txns.map((t) => ({
        id: t.id,
        marketId: t.marketId,
        timeMs: t.time * 1000,
        size: norm18(t.postPositionS) - norm18(t.prevPositionS),
        apr: t.fixedApr,
        fee: norm18(t.fee),
        pnl: norm18(t.pnl),
        maker: t.maker ?? null,
        txHash: t.txHash ?? null,
      }));
    },
    borosPriceUsd(marketId) {
      const markets = marketsOf(opts.cache);
      const market = markets?.find((m) => m.marketId === marketId);
      return markets && market ? (resolveCollateralPricesUsd(markets).get(market.tokenId) ?? null) : null;
    },
    async gateFills(fromMs, beforePage): Promise<GateFill[]> {
      const out: GateFill[] = [];
      for (let page = 1; page <= GATE_PAGES; page += 1) {
        beforePage();
        const rows = (await opts.getClients().crossEx.listCrossexHistoryTrades({ page, limit: GATE_PAGE_SIZE, from: fromMs })).body;
        for (const t of rows) {
          if (!t.orderId) continue;
          const role = String(t.matchRole ?? '').toLowerCase();
          out.push({
            orderId: String(t.orderId),
            qty: Math.abs(num(t.qty)),
            price: num(t.price),
            fee: Math.abs(num(t.fee)),
            feeCoin: String(t.feeCoin ?? ''),
            rpnl: t.rpnl === undefined || t.rpnl === '' ? null : num(t.rpnl),
            maker: role === 'maker' ? true : role === 'taker' ? false : null,
          });
        }
        if (rows.length < GATE_PAGE_SIZE) break;
      }
      return out;
    },
    runOrders(runId, action): RunOrder[] {
      if (!store) return [];
      // A deal's outcome is its own orders; a job's is its child deals'.
      const ownDeal = action === 'open' || action === 'close';
      return store
        .listPairs()
        .filter((p) => (ownDeal ? p.id === runId && jobIdOf(p.id) === null : jobIdOf(p.id) === runId))
        .flatMap((p) =>
          store.listOrders(p.id).map((order) => ({ order, symbol: order.leg === 'A' ? p.a.contract : (p.b ?? p.a).contract })),
        );
    },
    runStart(runId) {
      const job = [opts.rebalance.read(), opts.rebalance.replaced()].find((j) => j?.id === runId);
      if (job) return job.createdAt;
      return opts.twaps.list().find((t) => t.id === runId)?.createdAt ?? null;
    },
  };
}
