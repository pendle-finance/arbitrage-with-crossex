import type { ReactNode } from 'react';
import { Trans, useTranslation } from 'react-i18next';
import { ArrowRight } from 'lucide-react';
import type { ConvertFill, MarketKind, Trade } from '../api/types';
import { Chip, type ChipTone } from '../components/Chip';
import type { Column } from '../components/DataTable';
import { SignedNumber } from '../components/SignedNumber';
import { microLabelClass } from '../components/Th';
import { SideChip, SymbolCell } from '../components/VenueChip';
import { t as tr } from '../i18n';
import { isUsdCollateral } from '../lib/boros';
import { bps, fmtTime, fmtUsd, num, parseSymbol, sig, toDate } from '../lib/fmt';

type Role = 'maker' | 'taker' | 'mixed';

const ROLE_TONE: Record<Role, ChipTone> = { maker: 'link', taker: 'amber', mixed: 'neutral' };

const ROLE_LABEL = {
  maker: 'opportunities.trades.roleMaker',
  taker: 'opportunities.trades.roleTaker',
  mixed: 'opportunities.trades.roleMixed',
} as const satisfies Record<Role, string>;

const KIND_TAG = {
  perp: 'opportunities.trades.tagPerp',
  spot: 'opportunities.trades.tagSpot',
  convert: 'opportunities.trades.tagConvert',
} as const satisfies Partial<Record<MarketKind, string>>;

function asRole(v: string): Role {
  const k = v.toLowerCase();
  return k === 'maker' || k === 'taker' ? k : 'mixed';
}

function orderTypeLabel(t: Trade): string | null {
  if (t.kind === 'convert') return tr('opportunities.trades.orderQuote');
  if (!t.orderType) return null;
  const type = t.orderType.toUpperCase();
  if (type === 'MARKET') return tr('opportunities.trades.typeMarket');
  const tif = (t.orderTif ?? '').toUpperCase();
  if (tif === 'POC') return tr('opportunities.orders.postOnly');
  const base = type === 'LIMIT' ? tr('opportunities.trades.typeLimit') : type;
  return tif ? `${base} ${tif}` : base;
}

export interface TradeRow {
  key: string;
  fills: Trade[];
  symbol: string;
  side: string;
  kind: MarketKind;
  time: Date | null;
  qty: number;
  price: number;
  value: number;
  base: string;
  quote: string;
  fee: number;
  feeCoin: string;
  feeRate: number;
  rpnl: number;
  role: Role;
  typeLabel: string | null;
  convert: ConvertFill | null;
}

export function sumConverts(list: ConvertFill[]): ConvertFill | null {
  if (!list.length) return null;
  let sent = 0;
  let received = 0;
  let costUsd = 0;
  for (const c of list) {
    sent += c.sent;
    received += c.received;
    costUsd += c.costUsd;
  }
  return { from: list[0].from, to: list[0].to, sent, received, rate: received / sent, costUsd };
}

export function summarize(key: string, fills: Trade[]): TradeRow {
  let qty = 0;
  let value = 0;
  let fee = 0;
  let weightedRate = 0;
  let rpnl = 0;
  let time: Date | null = null;
  for (const f of fills) {
    const size = Number(f.qty) || 0;
    const notional = size * (Number(f.price) || 0);
    qty += size;
    value += notional;
    fee += Number(f.fee) || 0;
    weightedRate += (Number(f.feeRate) || 0) * notional;
    rpnl += Number(f.rpnl) || 0;
    const d = toDate(f.createTime);
    if (d && (!time || d < time)) time = d;
  }
  const converts = fills.flatMap((f) => (f.convert ? [f.convert] : []));
  const roles = new Set(fills.map((f) => asRole(f.matchRole)));
  const withType = fills.find((f) => f.orderType) ?? fills[0];
  const { base, quote } = parseSymbol(fills[0].symbol);
  return {
    key,
    fills,
    symbol: fills[0].symbol,
    side: fills[0].side,
    kind: fills[0].kind,
    time,
    qty,
    price: qty > 0 ? value / qty : 0,
    value,
    base,
    quote,
    fee,
    feeCoin: fills[0].feeCoin,
    feeRate: value > 0 ? weightedRate / value : 0,
    rpnl,
    role: roles.size === 1 ? asRole(fills[0].matchRole) : 'mixed',
    typeLabel: orderTypeLabel(withType),
    convert: converts.length === fills.length ? sumConverts(converts) : null,
  };
}

export function groupByOrder(trades: Trade[]): TradeRow[] {
  const byOrder = new Map<string, Trade[]>();
  for (const t of trades) {
    const key = t.orderId || t.transactionId;
    const list = byOrder.get(key);
    if (list) list.push(t);
    else byOrder.set(key, [t]);
  }
  return [...byOrder.entries()].map(([key, fills]) => summarize(key, fills));
}

export const fillRows = (trades: Trade[]): TradeRow[] => trades.map((t) => summarize(t.transactionId, [t]));

export const money = (amount: number, coin: string, dp = 2): string =>
  isUsdCollateral(coin) ? fmtUsd(amount, dp) : `${num(amount, 4)} ${coin}`.trim();

export function SubCell({ value, sub }: { value: ReactNode; sub: ReactNode }) {
  return (
    <span className="inline-flex flex-col gap-0.5">
      <span className="num">{value}</span>
      <span className="num text-xs text-ink-500">{sub}</span>
    </span>
  );
}

export function LabelValue({ label, children }: { label: ReactNode; children: ReactNode }) {
  return (
    <span className="flex flex-col gap-0.5">
      <span className={microLabelClass}>{label}</span>
      <span className="num font-medium text-ink-50">{children}</span>
    </span>
  );
}

export function Amount({ value, coin, dp = 4 }: { value: number; coin: string; dp?: number }) {
  return (
    <span className="num">
      {num(value, dp)}
      <span className="ml-1 text-xs text-ink-500">{coin}</span>
    </span>
  );
}

export function CostValue({ c }: { c: ConvertFill }) {
  return <SignedNumber value={-c.costUsd} format={(n) => fmtUsd(Math.abs(n))} plus />;
}

export function CostBps({ c, label = (b) => b }: { c: ConvertFill; label?: (bps: string) => string }) {
  return <SignedNumber value={-c.costUsd / c.sent} format={(n) => label(bps(Math.abs(n)))} />;
}

export function ConvertFlow({ c }: { c: ConvertFill }) {
  return (
    <span className="inline-flex items-center gap-1 font-medium text-ink-100">
      {c.from}
      <ArrowRight size={13} className="text-warning" aria-hidden />
      {c.to}
    </span>
  );
}

function RoleChip({ role }: { role: Role }) {
  const { t } = useTranslation();
  return <Chip sm tone={ROLE_TONE[role]}>{t(ROLE_LABEL[role])}</Chip>;
}

function MarketCell({ row }: { row: TradeRow }) {
  const { t } = useTranslation();
  const tag = row.kind === 'other' ? null : KIND_TAG[row.kind];
  return (
    <span className="inline-flex items-center gap-2">
      <SymbolCell symbol={row.symbol} />
      {tag && (
        <Chip sm tone={row.kind === 'convert' ? 'amber' : 'neutral'}>
          {t(tag)}
        </Chip>
      )}
    </span>
  );
}

function FeeCell({ row }: { row: TradeRow }) {
  const { t } = useTranslation();
  if (row.kind === 'convert') {
    if (!row.convert) return dash;
    return (
      <SubCell value={<CostValue c={row.convert} />} sub={<CostBps c={row.convert} label={(b) => t('opportunities.trades.costInRate', { bps: b })} />} />
    );
  }
  return <SubCell value={money(row.fee, row.feeCoin, 4)} sub={bps(row.feeRate)} />;
}

const dash = <span className="text-ink-500">—</span>;

const priceCell =(r: TradeRow) => <span className="num">{sig(r.convert?.rate ?? r.price)}</span>;

function valueCell(r: TradeRow): ReactNode {
  if (r.kind !== 'convert') return <span className="num">{money(r.value, r.quote)}</span>;
  return r.convert ? <span className="num">{money(r.convert.sent, r.convert.from)}</span> : dash;
}

export const COL = {
  time: { key: 'time', header: <Trans i18nKey="opportunities.trades.time" />, render: (r) => <span className="num text-xs text-ink-300">{fmtTime(r.time)}</span> },
  txn: { key: 'txn', header: <Trans i18nKey="opportunities.trades.transaction" />, render: (r) => <span className="num text-xs text-ink-400">{r.fills[0].transactionId}</span> },
  market: { key: 'market', header: <Trans i18nKey="opportunities.trades.market" />, render: (r) => <MarketCell row={r} /> },
  side: { key: 'side', header: <Trans i18nKey="common.side" />, render: (r) => (r.convert ? <ConvertFlow c={r.convert} /> : <SideChip side={r.side} />) },
  size: {
    key: 'size',
    header: <Trans i18nKey="opportunities.trades.qty" />,
    align: 'right',
    render: (r) => (r.convert ? <Amount value={r.convert.sent} coin={r.convert.from} /> : <Amount value={r.qty} coin={r.base} />),
  },
  avg: { key: 'avg', header: <Trans i18nKey="opportunities.trades.avgPrice" />, align: 'right', render: priceCell },
  price: { key: 'price', header: <Trans i18nKey="opportunities.trades.price" />, align: 'right', render: priceCell },
  value: { key: 'value', header: <Trans i18nKey="opportunities.trades.value" />, align: 'right', render: valueCell },
  fee: { key: 'fee', header: <Trans i18nKey="common.fee" />, align: 'right', render: (r) => <FeeCell row={r} /> },
  role: { key: 'role', header: <Trans i18nKey="opportunities.trades.role" />, render: (r) => <RoleChip role={r.role} /> },
  order: {
    key: 'order',
    header: <Trans i18nKey="opportunities.trades.order" />,
    render: (r) => (r.typeLabel ? <Chip sm className="num">{r.typeLabel}</Chip> : dash),
  },
  fills: { key: 'fills', header: <Trans i18nKey="opportunities.trades.fills" />, align: 'right', render: (r) => <span className="num text-ink-300">{r.fills.length}</span> },
  rpnl: {
    key: 'rpnl',
    header: <Trans i18nKey="opportunities.trades.rpnl" />,
    align: 'right',
    render: (r) => <SignedNumber value={r.rpnl} format={(n) => num(n, 2)} />,
  },
} satisfies Record<string, Column<TradeRow>>;

export const withConvert =
  (render: (c: ConvertFill) => ReactNode) =>
  (r: TradeRow): ReactNode =>
    r.convert ? render(r.convert) : dash;
