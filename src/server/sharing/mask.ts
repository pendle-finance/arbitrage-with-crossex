/**
 * Free text from a venue (a refusal reason, an alert) can echo a key, an
 * address or an account number. These are cut before the text leaves the
 * machine; the backend masks again on its side.
 */

export const MASK = '[masked]';
export const FREE_TEXT_MAX = 300;

const LONG_HEX = /(?:0x)?[0-9a-fA-F]{16,}/g;
const LONG_RUN = /[A-Za-z0-9_\-+/=]{24,}/g;
const LONG_NUMBER = /\b\d{7,}\b/g;

export function maskFreeText(text: string): string {
  return text
    .replace(LONG_HEX, MASK)
    .replace(LONG_RUN, (run) => (/[A-Za-z]/.test(run) && /\d/.test(run) ? MASK : run))
    .replace(LONG_NUMBER, MASK)
    .slice(0, FREE_TEXT_MAX);
}

export const maskOrNull = (text: string | null | undefined): string | null =>
  typeof text === 'string' && text.trim() !== '' ? maskFreeText(text.trim()) : null;
