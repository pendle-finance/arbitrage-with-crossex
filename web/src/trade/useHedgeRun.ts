import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { useDealView } from '../api/queries';
import type { DealReport, DealView } from '../api/types';
import { localizeServerText } from '../i18n/serverMessages';
import { useNow } from '../lib/useNow';
import { HEDGE_DEAL_PREFIXES } from '../panels/assets/collateralHedge';
import type { SendFailure } from './ExecuteControl';
import { readPendingBasket } from './pendingBasket';
import type { RunRef } from './RunPanel';
import { dealLegs, finishedDeal, outcomeOf } from './runOutcome';

export const HEDGE_CHECKING_MS = 10_000;
export const HEDGE_RESEND_MS = 5_000;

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
  | { kind: 'lost'; send: HedgeSend; at: number; dealId: string | null }
  | { kind: 'live'; send: HedgeSend; at: number; dealId: string }
  | { kind: 'refused'; send: HedgeSend; reason: string };

export const hedgeIntentKey = (symbol: string, qty: string): string => JSON.stringify(['hedge', symbol, qty]);

const pendingIdOf = (intentKey: string): string | null => readPendingBasket(`${HEDGE_DEAL_PREFIXES[0]}${intentKey}`);

const reportOf = (reportJson: string | null): DealReport | null => (reportJson ? (JSON.parse(reportJson) as DealReport) : null);

function venueReasonOf(view: DealView): string | null {
  const raw = [...view.orders].sort((x, y) => y.createdAt - x.createdAt).find((order) => order.venueReason)?.venueReason ?? null;
  if (!raw) return null;
  try {
    const parsed = JSON.parse(raw) as { label?: unknown; message?: unknown };
    const text = typeof parsed.message === 'string' && parsed.message ? parsed.message : typeof parsed.label === 'string' ? parsed.label : '';
    return text ? localizeServerText(text) : null;
  } catch {
    return localizeServerText(raw);
  }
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
  const reason = venueReasonOf(view);
  return reason ? { ...base, status: 'refused', reason, exchangeRefused: true } : { ...base, status: 'nothing' };
}

export function useHedgeRun(): HedgeRunApi {
  const [phase, setPhase] = useState<Phase>({ kind: 'idle' });
  const [isPressing, setPressing] = useState(false);
  const resendRef = useRef<(() => void) | null>(null);
  const now = useNow(1_000);

  const followId = phase.kind === 'live' || phase.kind === 'lost' ? phase.dealId : null;
  const deal = useDealView(followId);
  const view = deal.data && deal.data.pair.id === followId ? deal.data : null;

  const sent = useCallback((send: HedgeSend) => {
    resendRef.current = null;
    setPhase({ kind: 'sent', send, at: Date.now() });
  }, []);

  const accepted = useCallback((run: RunRef) => {
    const dealId = run.kind === 'deal' ? run.ids[0] : undefined;
    if (!dealId) return;
    resendRef.current = null;
    setPhase((prev) => (prev.kind === 'idle' || prev.kind === 'refused' ? prev : { kind: 'live', send: prev.send, at: prev.at, dealId }));
  }, []);

  const failed = useCallback((failure: SendFailure) => {
    if (failure.kind === 'refused') {
      resendRef.current = null;
      setPhase((prev) => (prev.kind === 'idle' ? prev : { kind: 'refused', send: prev.send, reason: localizeServerText(failure.message) }));
      return;
    }
    resendRef.current = failure.resend;
    setPhase((prev) =>
      prev.kind === 'idle' || prev.kind === 'refused' || prev.kind === 'live'
        ? prev
        : { kind: 'lost', send: prev.send, at: prev.at, dealId: prev.kind === 'lost' ? prev.dealId : pendingIdOf(prev.send.intentKey) },
    );
  }, []);

  const lostAndUnseen = phase.kind === 'lost' && view === null;
  useEffect(() => {
    if (!lostAndUnseen) return;
    const timer = setInterval(() => resendRef.current?.(), HEDGE_RESEND_MS);
    return () => clearInterval(timer);
  }, [lostAndUnseen]);

  const result = useMemo((): HedgeResult => {
    if (phase.kind === 'idle') return EMPTY;
    const base = { ...EMPTY, symbol: phase.send.symbol, size: phase.send.size };
    if (phase.kind === 'refused') return { ...base, status: 'refused', reason: phase.reason };
    if (view && view.pair.mode === 'DONE') return endedResult(phase.send, view);
    const late = phase.kind === 'lost' || now - phase.at >= HEDGE_CHECKING_MS;
    return { ...base, status: late ? 'checking' : 'sending' };
  }, [phase, view, now]);

  const busy = isPressing || result.status === 'sending' || result.status === 'checking';
  return { result, busy, sent, accepted, failed, pressing: setPressing };
}
