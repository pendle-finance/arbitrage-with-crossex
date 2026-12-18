import { useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ApiError, fetchJson } from '../api/client';
import { qk, useDealView } from '../api/queries';
import type { DealView } from '../api/types';
import { localizeServerText } from '../i18n/serverMessages';
import { parseSymbol } from '../lib/fmt';
import { useNow } from '../lib/useNow';
import { HEDGE_DEAL_PREFIXES } from '../panels/assets/collateralHedge';
import type { SendFailure } from './ExecuteControl';
import { clearPendingBasket, pendingBaskets, readPendingBasket } from './pendingBasket';
import type { RunRef } from './RunPanel';
import { dealLegs, finishedDeal, outcomeOf, reportOf } from './runOutcome';

export const HEDGE_CHECKING_MS = 10_000;
export const HEDGE_RESEND_MS = 5_000;
export const HEDGE_RESEND_WINDOW_MS = 30_000;

export type HedgeStatus = 'idle' | 'sending' | 'checking' | 'filled' | 'part' | 'refused' | 'nothing';

export interface HedgeResult {
  status: HedgeStatus;
  symbol: string | null;
  size: number;
  filled: number;
  price: number | null;
  feeUsd: number;
  slippageUsd: number | null;
  reason: string | null;
  exchangeRefused: boolean;
}

export interface HedgeSend {
  symbol: string;
  size: number;
  refPrice: number | null;
  intentKey: string;
}

export interface HedgeRunApi {
  result: HedgeResult;
  busy: boolean;
  sent: (send: HedgeSend) => void;
  accepted: (run: RunRef) => void;
  failed: (failure: SendFailure) => void;
  pressing: (busy: boolean) => void;
}

type Phase =
  | { kind: 'idle' }
  | { kind: 'sent'; send: HedgeSend; at: number }
  | { kind: 'lost'; send: HedgeSend; at: number; dealId: string; resumed: boolean; errorsBefore: number; need: number }
  | { kind: 'live'; send: HedgeSend; at: number; dealId: string }
  | { kind: 'refused'; send: HedgeSend; reason: string }
  | { kind: 'gone'; send: HedgeSend };

const IDLE: Phase = { kind: 'idle' };

export const hedgeIntentKey = (symbol: string, qty: string): string => JSON.stringify(['hedge', symbol, qty]);

const pendingKeyOf = (intentKey: string): string => `${HEDGE_DEAL_PREFIXES[0]}${intentKey}`;

interface SavedHedge {
  intent: string;
  id: string;
  ts: number;
  send: HedgeSend;
}

function savedHedgesOf(coin: string): SavedHedge[] {
  const prefix = HEDGE_DEAL_PREFIXES[0];
  return pendingBaskets(prefix).flatMap((entry) => {
    try {
      const [, symbol, qty] = JSON.parse(entry.intent.slice(prefix.length)) as unknown[];
      if (typeof symbol !== 'string' || typeof qty !== 'string' || parseSymbol(symbol).base.toUpperCase() !== coin.toUpperCase()) return [];
      return [{ ...entry, send: { symbol, size: Number(qty), refPrice: null, intentKey: hedgeIntentKey(symbol, qty) } }];
    } catch {
      return [];
    }
  });
}

const isUnknownDeal = (err: unknown): boolean => err instanceof ApiError && (err.httpStatus === 400 || err.httpStatus === 404);

const mayStillStart = (ts: number): boolean => Math.abs(Date.now() - ts) < HEDGE_RESEND_WINDOW_MS;

const isHedgeLeaving = (coin: string): boolean => savedHedgesOf(coin).some((saved) => mayStillStart(saved.ts));

export function useHedgeLeaving(coin: string): boolean {
  const [, setLeaving] = useState(() => isHedgeLeaving(coin));
  useEffect(() => {
    const timer = setInterval(() => setLeaving(isHedgeLeaving(coin)), 1_000);
    return () => clearInterval(timer);
  }, [coin]);
  return isHedgeLeaving(coin);
}

export async function settleSavedHedges(coin: string): Promise<'clear' | 'busy' | 'failed'> {
  for (const saved of savedHedgesOf(coin)) {
    try {
      const view = await fetchJson<DealView>(`/deals/${encodeURIComponent(saved.id)}`);
      if (view.pair.mode !== 'DONE') return 'busy';
    } catch (err) {
      if (!isUnknownDeal(err)) return 'failed';
      if (mayStillStart(saved.ts)) return 'busy';
    }
    clearPendingBasket(saved.intent);
  }
  return 'clear';
}

const EMPTY: HedgeResult = {
  status: 'idle',
  symbol: null,
  size: 0,
  filled: 0,
  price: null,
  feeUsd: 0,
  slippageUsd: null,
  reason: null,
  exchangeRefused: false,
};

function endedResult(send: HedgeSend, view: DealView): HedgeResult {
  const finished = finishedDeal(view, reportOf(view.pair.reportJson));
  const leg = finished.legs[0];
  const filled = leg?.filled ?? 0;
  const price = leg?.avgPrice ?? null;
  const base = { ...EMPTY, symbol: send.symbol, size: send.size, filled, price, feeUsd: finished.feesUsd };
  const outcome = outcomeOf(dealLegs(view));
  if (outcome !== 'stopped') {
    const slippageUsd = price !== null && send.refPrice !== null ? (price - send.refPrice) * filled : null;
    return { ...base, status: outcome === 'done' ? 'filled' : 'part', slippageUsd };
  }
  return view.refusal ? { ...base, status: 'refused', reason: localizeServerText(view.refusal), exchangeRefused: true } : { ...base, status: 'nothing' };
}

const errorsOf = (qc: QueryClient, id: string): number => qc.getQueryState(qk.deal(id))?.errorUpdateCount ?? 0;

function resumePhase(qc: QueryClient, coin: string | undefined): Phase {
  const saved = coin ? savedHedgesOf(coin).sort((x, y) => y.ts - x.ts)[0] : undefined;
  if (!saved) return IDLE;
  return { kind: 'lost', send: saved.send, at: saved.ts, dealId: saved.id, resumed: true, errorsBefore: errorsOf(qc, saved.id), need: 1 };
}

export function useHedgeRun(resumeCoin?: string): HedgeRunApi {
  const qc = useQueryClient();
  const [phase, setPhase] = useState<Phase>(() => resumePhase(qc, resumeCoin));
  const [isPressing, setPressing] = useState(false);
  const resendRef = useRef<(() => void) | null>(null);
  const resending = useRef(false);
  const followed = useRef<string | null>(null);
  const now = useNow(1_000);

  const followId = phase.kind === 'live' || phase.kind === 'lost' ? phase.dealId : null;
  const deal = useDealView(followId);
  const view = deal.data && deal.data.pair.id === followId ? deal.data : null;

  const sent = useCallback((send: HedgeSend) => {
    resendRef.current = null;
    resending.current = false;
    setPhase({ kind: 'sent', send, at: Date.now() });
  }, []);

  const accepted = useCallback(
    (run: RunRef) => {
      const dealId = run.kind === 'deal' ? run.ids[0] : undefined;
      if (!dealId) return;
      resendRef.current = null;
      resending.current = false;
      void qc.invalidateQueries({ queryKey: qk.activeDeals });
      setPhase((prev) =>
        prev.kind === 'idle' || prev.kind === 'refused' || prev.kind === 'gone' ? prev : { kind: 'live', send: prev.send, at: prev.at, dealId },
      );
    },
    [qc],
  );

  const failed = useCallback(
    (failure: SendFailure) => {
      resending.current = false;
      if (failure.kind === 'refused') {
        resendRef.current = null;
        setPhase((prev) => (prev.kind === 'idle' ? prev : { kind: 'refused', send: prev.send, reason: localizeServerText(failure.message) }));
        return;
      }
      resendRef.current = failure.resend;
      const errorsBefore = errorsOf(qc, failure.id);
      setPhase((prev) =>
        prev.kind === 'sent' || prev.kind === 'lost'
          ? { kind: 'lost', send: prev.send, at: prev.at, dealId: failure.id, resumed: false, errorsBefore, need: 2 }
          : prev,
      );
    },
    [qc],
  );

  const resendFrom = phase.kind === 'lost' && !phase.resumed && view === null && now - phase.at < HEDGE_RESEND_WINDOW_MS ? phase.at : null;
  useEffect(() => {
    if (resendFrom === null) return;
    const timer = setInterval(() => {
      if (Date.now() - resendFrom >= HEDGE_RESEND_WINDOW_MS || !resendRef.current) return;
      resending.current = true;
      resendRef.current();
    }, HEDGE_RESEND_MS);
    return () => clearInterval(timer);
  }, [resendFrom]);

  const seenId = phase.kind === 'lost' && view ? phase.dealId : null;
  const seenKey = phase.kind === 'lost' ? pendingKeyOf(phase.send.intentKey) : null;
  useEffect(() => {
    if (!seenId || !seenKey) return;
    if (readPendingBasket(seenKey) === seenId) clearPendingBasket(seenKey);
    void qc.invalidateQueries({ queryKey: qk.activeDeals });
  }, [seenId, seenKey, qc]);

  const oldRun = phase.kind === 'lost' && phase.resumed && view?.pair.mode === 'DONE' && followed.current !== phase.dealId;
  useEffect(() => {
    if (phase.kind !== 'lost' || !phase.resumed) return;
    if (oldRun) setPhase(IDLE);
    else if (view || (deal.errorUpdateCount > phase.errorsBefore && isUnknownDeal(deal.error))) followed.current = phase.dealId;
  }, [phase, oldRun, view, deal.error, deal.errorUpdateCount]);

  const unknownErrors = phase.kind === 'lost' && view === null && isUnknownDeal(deal.error) ? deal.errorUpdateCount : 0;
  useEffect(() => {
    if (phase.kind !== 'lost' || unknownErrors - phase.errorsBefore < phase.need) return;
    if (resending.current || mayStillStart(phase.at)) return;
    const key = pendingKeyOf(phase.send.intentKey);
    if (readPendingBasket(key) === phase.dealId) clearPendingBasket(key);
    resendRef.current = null;
    setPhase(phase.resumed ? IDLE : { kind: 'gone', send: phase.send });
  }, [phase, unknownErrors, now]);

  const result = useMemo((): HedgeResult => {
    if (phase.kind === 'idle') return EMPTY;
    const base = { ...EMPTY, symbol: phase.send.symbol, size: phase.send.size };
    if (phase.kind === 'refused') return { ...base, status: 'refused', reason: phase.reason };
    if (phase.kind === 'gone') return { ...base, status: 'nothing' };
    if (view && view.pair.mode === 'DONE' && !oldRun) return endedResult(phase.send, view);
    const late = phase.kind === 'lost' || now - phase.at >= HEDGE_CHECKING_MS;
    return { ...base, status: late ? 'checking' : 'sending' };
  }, [phase, view, oldRun, now]);

  const busy = isPressing || result.status === 'sending' || result.status === 'checking';
  return { result, busy, sent, accepted, failed, pressing: setPressing };
}
