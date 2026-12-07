import { fireEvent, screen, within } from '@testing-library/react';

/**
 * Sets the TWAP duration the way a trader does: the unit from its picker,
 * then the count. `span` is "30m" or "2h".
 */
export function setTwapDuration(span: string): void {
  const m = /^(\d+(?:\.\d+)?)(m|h)$/.exec(span);
  if (!m) throw new Error(`bad span ${span}`);
  const unit = m[2] === 'h' ? 'Hours' : 'Minutes';
  const picker = screen.getByRole('button', { name: 'Duration unit' });
  if (!picker.textContent?.includes(unit)) {
    fireEvent.click(picker);
    fireEvent.click(within(screen.getByRole('listbox')).getByRole('option', { name: unit }));
  }
  fireEvent.change(screen.getByRole('textbox', { name: 'Duration' }), { target: { value: m[1] } });
}

/** The duration as shown: "1h", "12m". */
export function shownTwapDuration(): string {
  const count = (screen.getByRole('textbox', { name: 'Duration' }) as HTMLInputElement).value;
  const unit = screen.getByRole('button', { name: 'Duration unit' }).textContent ?? '';
  return `${count}${unit.includes('Hours') ? 'h' : 'm'}`;
}
