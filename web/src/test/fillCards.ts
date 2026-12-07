import { screen, within } from '@testing-library/react';

export type FillWay = 'Maker + taker' | 'Taker + taker';

/** The "How to fill" radio cards, maker way first. */
export const fillCards = (): HTMLElement[] =>
  within(screen.getByRole('radiogroup', { name: 'How to fill' })).getAllByRole('radio');

/** One "How to fill" card by its way. */
export const fillCard = (way: FillWay): HTMLElement =>
  within(screen.getByRole('radiogroup', { name: 'How to fill' })).getByRole('radio', {
    name: new RegExp(`^${way.replace(/[+.]/g, '\\$&')}`),
  });

/**
 * What a fill card reads: its title, whether it carries the "Cheaper" chip,
 * the Est. cost figure and the Time figure ("about 10 min", "about 1m a slice";
 * the ≈ mark reads "about" to a screen reader).
 */
export function readFillCard(card: HTMLElement): { title: string; cheaper: boolean; cost: string; time: string } {
  const [head, cost, time] = Array.from(card.children) as HTMLElement[];
  const figure = (row: HTMLElement | undefined) => row?.querySelector('.num')?.textContent ?? '';
  const headText = head?.textContent ?? '';
  return {
    title: headText.replace(/Cheaper$/, ''),
    cheaper: headText.endsWith('Cheaper'),
    cost: figure(cost),
    time: figure(time),
  };
}
