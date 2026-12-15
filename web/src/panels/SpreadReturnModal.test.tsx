import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { describe, expect, it } from 'vitest';
import { makeOpportunitiesResult, makeOpportunityGroup, makeOpportunityPair } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { opportunityPairKey } from './opportunityFilters';
import { SpreadReturnModal } from './SpreadReturnModal';

describe('SpreadReturnModal', () => {
  it('says when a position limit stops the pair short of the capital typed', async () => {
    const pair = makeOpportunityPair();
    const group = makeOpportunityGroup({ pairs: [pair] });
    const reason = 'This pair takes at most $40,000 of capital, not $1,000,000. One of its perps stops at $400,000, 3% under the CrossEx risk-limit cap.';
    const capped = makeOpportunityGroup({ pairs: [makeOpportunityPair({ capitalUsd: 40_000, reasons: [reason] })] });
    server.use(
      http.get('/api/opportunities', ({ request }) =>
        HttpResponse.json(env(makeOpportunitiesResult({ groups: [new URL(request.url).searchParams.get('capitalUsd') === '1000000' ? capped : group] }))),
      ),
    );
    renderWithClient(
      <SpreadReturnModal
        params={{ sizeBy: 'capital', sizeUsd: 100_000, borosEntry: 'market', entryMode: 'both-market', exitMode: 'close' }}
        pairKey={opportunityPairKey(group, pair)}
        group={group}
        pair={pair}
        hasPerps={false}
        rebate={null}
        onClose={() => {}}
      />,
    );
    expect(screen.queryByRole('alert')).toBeNull();
    const input = screen.getByRole('textbox', { name: 'Capital' });
    await userEvent.clear(input);
    await userEvent.type(input, '1000000');
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(reason), { timeout: 3000 });
  });

  it('keeps a what-if that failed to price failed, never showing other settings\' numbers', async () => {
    const pair = makeOpportunityPair();
    const group = makeOpportunityGroup({ pairs: [pair] });
    const at90 = makeOpportunityGroup({ pairs: [makeOpportunityPair({ capitalUsd: (pair.capitalUsd ?? 0) * 0.5 })] });
    let failures = 0;
    server.use(
      http.get('/api/opportunities', async ({ request }) => {
        const share = new URL(request.url).searchParams.get('leverageShare');
        if (share === '0.8') {
          // The second try is slow, so the screen during the retry can be read.
          if (failures++ > 0) await delay(400);
          return HttpResponse.json({ ok: false, error: { label: 'X', message: 'down' } }, { status: 500 });
        }
        return HttpResponse.json(env(makeOpportunitiesResult({ groups: [share === '0.9' ? at90 : group] })));
      }),
    );
    renderWithClient(
      <SpreadReturnModal
        params={{ sizeBy: 'capital', sizeUsd: 100_000, borosEntry: 'market', entryMode: 'both-market', exitMode: 'close' }}
        pairKey={opportunityPairKey(group, pair)}
        group={group}
        pair={pair}
        hasPerps={false}
        rebate={null}
        onClose={() => {}}
      />,
    );
    const failedLine = 'Could not price these settings. Change one to try again.';
    await userEvent.click(screen.getByRole('radio', { name: '80% of max' }));
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(failedLine));
    expect(screen.getByText('No returns to chart at these settings.')).toBeInTheDocument();

    await userEvent.click(screen.getByRole('radio', { name: '90% of max' }));
    await waitFor(() => expect(screen.queryByText(failedLine)).not.toBeInTheDocument());
    // Back to the failed key: while it asks again, the 90% list is the placeholder.
    await userEvent.click(screen.getByRole('radio', { name: '80% of max' }));
    expect(failures).toBe(2);
    expect(screen.getByRole('alert')).toHaveTextContent(failedLine);
    expect(screen.queryByText('Updating…')).not.toBeInTheDocument();
    expect(screen.getByText('No returns to chart at these settings.')).toBeInTheDocument();
    await waitFor(() => expect(screen.getByRole('alert')).toHaveTextContent(failedLine));
  });
});
