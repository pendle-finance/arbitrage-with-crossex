import { prettyVenue } from '../../web/src/lib/fmt';
import { estimatedNearMid, NEAR_MID, type NormalizedBook, touchOf } from './estimate/books';
import { CoreError } from './errors';
import { parseSymbol } from './numbers';
import { heldQty, type Side } from './orders';

export interface OpenLeg {
  symbol: string;
  side: Side;
  qty: number;
  canGoToMarket: boolean;
}

export interface OpenRefusal {
  code: 'ref-price-unavailable' | 'pair-price-gap' | 'exceeds-book-depth';
  message: string;
  advice: string;
}

interface OpenCheckDeps {
  book: (symbol: string) => Promise<NormalizedBook | null>;
  onlyShrinks: (leg: OpenLeg) => Promise<boolean>;
}

const placeOf = (symbol: string): { coin: string; venue: string } => {
  const { base, exchange } = parseSymbol(symbol);
  return { coin: base, venue: prettyVenue(exchange) };
};

const rounded = (value: number, digits: number): string => `$${value.toLocaleString('en-US', { maximumSignificantDigits: digits })}`;

export function noPriceText(symbol: string): string {
  const { coin, venue } = placeOf(symbol);
  return `No ${coin} price on ${venue} right now.`;
}

interface RefusedOpen {
  refusedOpen: OpenRefusal['code'];
}

const refusedOpen = (code: OpenRefusal['code']): RefusedOpen => ({ refusedOpen: code });

export const noPriceError = (symbol: string): CoreError =>
  new CoreError(`${noPriceText(symbol)} Nothing was sent. Try again.`, 'network', refusedOpen('ref-price-unavailable'));

export function refusalError(refusal: OpenRefusal, isSlice: boolean): CoreError {
  const advice = isSlice && refusal.code === 'exceeds-book-depth' ? '' : ` ${refusal.advice}`;
  const category = refusal.code === 'ref-price-unavailable' ? 'network' : 'validation';
  return new CoreError(`${refusal.message} Nothing was sent.${advice}`, category, refusedOpen(refusal.code));
}

export const isRefusedOpen = (err: unknown): boolean =>
  err instanceof CoreError && typeof (err.details as RefusedOpen | undefined)?.refusedOpen === 'string';

export function shrinksHeld(positions: Parameters<typeof heldQty>[0], leg: Pick<OpenLeg, 'symbol' | 'side' | 'qty'>): boolean {
  const held = heldQty(positions, leg.symbol);
  return (leg.side === 'BUY' ? held < 0 : held > 0) && leg.qty <= Math.abs(held);
}

type Quoted = OpenLeg & { book: NormalizedBook | null; mid: number | null };

function refusalOf(legs: Quoted[], opening: Quoted[]): OpenRefusal | null {
  const unpriced = opening.find((leg) => leg.mid === null);
  if (unpriced) return { code: 'ref-price-unavailable', message: noPriceText(unpriced.symbol), advice: 'Try again.' };
  const [a, b] = legs;
  if (a?.mid && b?.mid && Math.max(a.mid, b.mid) / Math.min(a.mid, b.mid) - 1 > NEAR_MID) {
    const [at, on] = [placeOf(a.symbol), placeOf(b.symbol)];
    return {
      code: 'pair-price-gap',
      message: `${at.coin} is ${rounded(a.mid, 4)} on ${at.venue} but ${rounded(b.mid, 4)} on ${on.venue}. A pair needs both prices within 2%.`,
      advice: 'Pick another venue.',
    };
  }
  for (const leg of opening) {
    const depth = leg.canGoToMarket ? estimatedNearMid(leg) : null;
    if (depth === null || leg.qty <= depth) continue;
    const { coin, venue } = placeOf(leg.symbol);
    return {
      code: 'exceeds-book-depth',
      message: `${venue} has about ${rounded(depth * (leg.mid ?? 0), 2)} of ${coin} orders within 2% of the price, less than this order.`,
      advice: 'Lower the size or use a TWAP.',
    };
  }
  return null;
}

export async function openRefusal(deps: OpenCheckDeps, legs: OpenLeg[]): Promise<OpenRefusal | null> {
  const quoted = await Promise.all(
    legs.map(async (leg): Promise<Quoted> => {
      const book = await deps.book(leg.symbol);
      return { ...leg, book, mid: touchOf(book)?.mid ?? null };
    }),
  );
  const refusal = refusalOf(quoted, quoted);
  if (!refusal) return null;
  const shrinks = await Promise.all(quoted.map((leg) => deps.onlyShrinks(leg)));
  const opening = quoted.filter((_, index) => !shrinks[index]);
  return opening.length > 0 ? refusalOf(quoted, opening) : null;
}
