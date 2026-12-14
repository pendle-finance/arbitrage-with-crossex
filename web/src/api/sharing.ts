/** Shapes of the local data-sharing and chat routes, shared by the server and the page. */

/** What stops sharing. While saved On only `login` can (paused until a login);
 * while Off, Turn on also needs Telegram alerts for the logged-in wallet
 * (`telegram`), or waits for the first Telegram check since start (`checking`). */
export type SharingLock = 'telegram' | 'login' | 'checking';

export interface SharingState {
  /** Sending: saved On, and nothing locks it. */
  on: boolean;
  /** The switch for this terminal is saved On, sending or paused by a lock. */
  saved: boolean;
  locked: SharingLock | null;
  /** The trader answered the offer to turn it on on this terminal: On, Off or Not now. */
  asked: boolean;
  lastSentAt: number | null;
  lastError: { at: number; message: string } | null;
}

/** What a hold or submit press does. */
export type SubmitAction =
  | 'open'
  | 'close'
  | 'roll'
  | 'twap'
  | 'rebalance'
  | 'realize'
  | 'clear-debt'
  | 'delever'
  | 'transfer'
  | 'cancel'
  | 'resume'
  | 'abandon'
  | 'unwind'
  | 'stop'
  | 'pause'
  | 'convert'
  | 'repeg';

export const SUBMIT_ACTIONS: readonly SubmitAction[] = [
  'open',
  'close',
  'roll',
  'twap',
  'rebalance',
  'realize',
  'clear-debt',
  'delever',
  'transfer',
  'cancel',
  'resume',
  'abandon',
  'unwind',
  'stop',
  'pause',
  'convert',
  'repeg',
];

export type ShownUnit = 'usd' | 'pct' | 'bp' | 'apr' | 'coin' | 'sec' | 'x';
export const SHOWN_UNITS: readonly ShownUnit[] = ['usd', 'pct', 'bp', 'apr', 'coin', 'sec', 'x'];

/** A leg as a screen shows it or a send reports it. Boros APRs are fractions
 * (0.05 is 5%); Boros sizes are in the market's own size units. */
export interface SharingLeg {
  kind: 'perp' | 'boros';
  venue?: string | null;
  /** The position the leg opens or closes: closing a long is `long`. */
  positionSide?: 'long' | 'short' | null;
  /** The side the order takes: closing a long is `sell`. A Boros long order is a buy. */
  orderSide?: 'buy' | 'sell' | null;
  notionalUsd?: number | null;
  marketId?: number | null;
  maturity?: number | null;
  symbol?: string | null;
  size?: number | null;
  filledSize?: number | null;
  price?: number | null;
  avgPrice?: number | null;
  apr?: number | null;
  avgApr?: number | null;
  /** The quote's fee estimate. A page leg never carries a fill's fee. */
  estimatedFeesUsd?: number | null;
  reduceOnly?: boolean | null;
}

export interface SubmitShown {
  key: string;
  value: number | null;
  unit: ShownUnit | null;
}

export interface SubmitOption {
  key: string;
  value: string | number;
}

/** One hold or submit press, with what the screen showed at that moment. */
export interface SubmitPageEvent {
  type: 'submit';
  /** `sb-<uuid>`: the page makes it, so the send that follows can carry it. */
  id: string;
  action: SubmitAction;
  button: string;
  coin: string | null;
  legs: SharingLeg[];
  shown: SubmitShown[];
  options: SubmitOption[];
  warnings: string[];
  /** The page's clock at the press, ISO. */
  pressedAt: string | null;
}

export const SUBMIT_LIMITS = { legs: 10, shown: 40, options: 20, warnings: 10 } as const;

/** The send request that follows a press names the press in this header. */
export const SUBMIT_HEADER = 'x-sharing-submit';
export const SUBMIT_ID = /^sb-[0-9a-f-]{36}$/;

/** `press`: a press on a control a blocker held off. `send`: the page
 * refused the send before any request. `simulate`: a quote failed on an open ticket. */
export type BlockedStage = 'press' | 'send' | 'simulate';
/** One `blocked` event per blocker and ticket in this window. */
export const BLOCKED_DEDUPE_MS = 5 * 60_000;
export const BLOCKED_STAGES: readonly BlockedStage[] = ['press', 'send', 'simulate'];

/** A blocker or an error a trader met on a ticket, from the ticket's own blocker objects. */
export interface BlockedPageEvent {
  type: 'blocked';
  button: string;
  stage: BlockedStage;
  code: string | null;
  message: string | null;
  coin: string | null;
  marginRequired: number | null;
  availableMargin: number | null;
  acknowledged: boolean | null;
  pressedAt: string | null;
}

export type SharingPageEvent =
  | { type: 'opportunity-viewed'; coin: string; longVenue: string; shortVenue: string; maturity: number | null }
  | { type: 'contact-clicked' }
  | SubmitPageEvent
  | BlockedPageEvent;

export interface ChatTurn {
  author: 'user' | 'bot';
  content: string;
  at: number;
}

export interface ChatRequest {
  question: string;
  history: ChatTurn[];
}

export type ChatVoteKind = 'upvote' | 'downvote' | 'regenerate' | 'copy';

export interface ChatVote {
  requestId: string;
  kind: ChatVoteKind;
}

/** A frame the local server adds to the chat stream; the others are passed through from the chat API. */
export interface ChatErrorFrame {
  category: 'validation' | 'network' | 'rate_limited' | 'unknown';
  message: string;
  retryAfterSec?: number;
}

export const CHAT_QUESTION_MAX = 1000;
export const CHAT_HISTORY_MAX = 50;
export const CONTACT_BOROS_URL = 'https://boros.pendle.finance/?peepo=tickets';
