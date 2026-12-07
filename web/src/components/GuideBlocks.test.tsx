/** The guide's drawn blocks read plain lines, so a typo must degrade to a
 * missing box, never a crash or a box in the wrong place. */
import { render, screen, within } from '@testing-library/react';
import { describe, expect, it } from 'vitest';
import { GuideCards, GuideFlow, parseCards, parseFlow } from './GuideBlocks';

describe('parseFlow', () => {
  it('hangs each yes/no on the question above it, and keeps the end', () => {
    expect(
      parseFlow('? Risk? | chip red\nyes: Protect | add cash\n? Due?\nno: Hold\nyes: Roll\nend: Upkeep | sweep'),
    ).toEqual([
      { kind: 'question', title: 'Risk?', detail: 'chip red', yes: { title: 'Protect', detail: 'add cash' } },
      { kind: 'question', title: 'Due?', no: { title: 'Hold' }, yes: { title: 'Roll' } },
      { kind: 'end', title: 'Upkeep', detail: 'sweep' },
    ]);
  });

  it('drops a branch with no question above it, and lines it does not know', () => {
    expect(parseFlow('yes: Orphan\nsome prose\n? Q')).toEqual([{ kind: 'question', title: 'Q' }]);
  });
});

describe('parseCards', () => {
  it('reads title, text and a known tone', () => {
    expect(parseCards('BTC | **+10%** | good\nETH | +25% | loud\nNo pipe here')).toEqual([
      { title: 'BTC', body: '**+10%**', tone: 'good' },
      { title: 'ETH', body: '+25%' },
    ]);
  });
});

describe('GuideFlow', () => {
  it('shows each answer beside its question and the open side going down', () => {
    render(<GuideFlow source={'? Pays back in 30 days?\nno: Leave it\n? Spare cash?\nyes: Transfer cash\nend: Realize uPnL'} />);
    const steps = within(screen.getByRole('list', { name: 'Decision steps' })).getAllByRole('listitem');
    expect(steps).toHaveLength(3);
    // Numbered question, its answer across, then the side it leaves open down the spine.
    expect(steps[0]).toHaveTextContent(/^1Pays back in 30 days\?NoLeave itYes$/);
    expect(steps[1]).toHaveTextContent(/^2Spare cash\?YesTransfer cashNo$/);
    expect(steps[2]).toHaveTextContent(/^Realize uPnL$/);
  });
});

describe('GuideCards', () => {
  it('renders bold text as bold', () => {
    render(<GuideCards source={'BTC | hold **+10%**'} />);
    expect(screen.getByText('+10%').tagName).toBe('STRONG');
  });
});
