import { screen, within } from '@testing-library/react';

/** Text a reader sees: drops aria-hidden marks (a hover's "i") but keeps sr-only text. */
export const shownText = (el: Element): string => {
  const copy = el.cloneNode(true) as Element;
  copy.querySelectorAll('[aria-hidden="true"], [aria-hidden=""]').forEach((n) => n.remove());
  return copy.textContent ?? '';
};

/** The result table (ResultGrid) inside the "Summary" section. */
export const resultGrid = (root: HTMLElement = screen.getByRole('region', { name: 'Summary' })): HTMLElement =>
  within(root).getByRole('table');

/** The leg columns' headers, e.g. ["Gate LONG", "Hyperliquid SHORT"], then "Total". */
export function resultColumns(root?: HTMLElement): string[] {
  const head = within(resultGrid(root)).getAllByRole('row')[0]!;
  return Array.from(head.querySelectorAll('th'))
    .slice(1)
    .map((th) => (th.textContent ?? '').replace(/(LONG|SHORT)$/, ' $1').trim());
}

/** A ResultGrid row by its label: the row element, its cell per leg, and its Total cell. */
export function resultRow(label: string, root?: HTMLElement): { row: HTMLElement; legs: string[]; total: string } {
  const grid = resultGrid(root);
  const row = within(grid)
    .getAllByRole('row')
    .find((r) => {
      const head = r.querySelector('th[scope="row"]');
      return head !== null && shownText(head).trim() === label;
    });
  if (!row) throw new Error(`no result row "${label}"`);
  const cells = Array.from(row.querySelectorAll('td')).map(shownText);
  return { row, legs: cells.slice(0, -1), total: cells[cells.length - 1] ?? '' };
}

/** A ResultGrid row by its label, or null when the grid has none. */
export function maybeResultRow(label: string, root?: HTMLElement): ReturnType<typeof resultRow> | null {
  try {
    return resultRow(label, root);
  } catch {
    return null;
  }
}
