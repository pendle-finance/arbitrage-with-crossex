/** Shapes of the local data-sharing and chat routes, shared by the server and the page. */

export type SharingLock = 'telegram' | 'login';

export interface SharingState {
  /** The saved switch for this terminal. On with `locked: 'login'` means paused: nothing is sent until a login. */
  on: boolean;
  locked: SharingLock | null;
  lastSentAt: number | null;
  lastError: { at: number; message: string } | null;
}

export type SharingPageEvent =
  | { type: 'opportunity-viewed'; coin: string; longVenue: string; shortVenue: string; maturity: number | null }
  | { type: 'contact-clicked' };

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
