import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { expect } from 'vitest';

/** The "Splits the taker order" hover under the TWAP switch, or null when no impact is read. */
export const twapSplits = (): HTMLElement | null => screen.queryByRole('button', { name: /^Splits the taker order/ });

/**
 * The "Price impact" whole → sliced figures behind the "Splits the taker
 * order" hover, as text ("$1,320$240", "—$240" when the book is too thin).
 */
export async function twapImpactFigures(): Promise<string> {
  const trigger = twapSplits();
  expect(trigger).not.toBeNull();
  await userEvent.hover(trigger!);
  const title = await screen.findByText('Impact of the whole size at once, then the sum over all slices');
  const card = title.closest('[role="tooltip"]') as HTMLElement;
  const figures = card.querySelector('.num')?.textContent ?? '';
  await userEvent.unhover(trigger!);
  await waitFor(() => expect(card).not.toBeInTheDocument());
  return figures;
}
