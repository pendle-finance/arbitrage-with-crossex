import { screen, within } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { useEffect, useState } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { renderWithClient } from '../test/utils';
import { TradeRail, TradeRailTabs, type Venue } from './TradeRail';

function Ticket({ kind, onRunning }: { kind: string; onRunning?: (running: boolean) => void }) {
  const [run, setRun] = useState(false);
  useEffect(() => {
    onRunning?.(run);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [run]);
  return (
    <button type="button" onClick={() => setRun(!run)}>
      {run ? `${kind} run` : `${kind} form`}
    </button>
  );
}

vi.mock('./PairTicket', () => ({ PairTicket: (props: { onRunning?: (running: boolean) => void }) => <Ticket kind="pair" {...props} /> }));
vi.mock('./SingleTicket', () => ({ SingleTicket: (props: { onRunning?: (running: boolean) => void }) => <Ticket kind="single" {...props} /> }));
vi.mock('./BorosPairTicket', () => ({ BorosPairTicket: () => <div>boros ticket</div> }));

function Harness() {
  const [venue, setVenue] = useState<Venue>('perp');
  return (
    <>
      <TradeRailTabs venue={venue} onChange={setVenue} />
      <TradeRail venue={venue} onVenueChange={setVenue} />
    </>
  );
}

describe('TradeRail with a running perp order', () => {
  it('keeps the run when the trader picks the other ticket kind on the Boros side', async () => {
    renderWithClient(<Harness />);
    const kind = () => within(screen.getByRole('radiogroup', { name: 'Ticket kind' }));

    await userEvent.click(screen.getByRole('button', { name: 'pair form' }));
    expect(screen.queryByRole('radiogroup', { name: 'Ticket kind' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: 'Boros rates' }));
    await userEvent.click(kind().getByRole('radio', { name: 'Single' }));
    await userEvent.click(screen.getByRole('radio', { name: 'CrossEx perps' }));

    expect(screen.getByRole('button', { name: 'pair run' })).toBeInTheDocument();
    expect(screen.queryByRole('button', { name: 'single form' })).not.toBeInTheDocument();

    await userEvent.click(screen.getByRole('button', { name: 'pair run' }));
    expect(screen.getByRole('button', { name: 'single form' })).toBeInTheDocument();
  });
});
