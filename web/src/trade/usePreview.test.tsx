import { screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { delay, http, HttpResponse } from 'msw';
import { useState } from 'react';
import { describe, expect, it } from 'vitest';
import type { ActionInput, PreviewResponse } from '../api/types';
import { previewFor } from '../test/fixtures';
import { env, server } from '../test/server';
import { renderWithClient } from '../test/utils';
import { usePreviewDebounced } from './usePreview';

const open = (symbol: string, qty: string): ActionInput => ({ kind: 'open-market', symbol, side: 'BUY', qty });
const BTC = 'GATE_FUTURE_BTC_USDT';
const SOL = 'GATE_FUTURE_SOL_USDT';

function Quote() {
  const [action, setAction] = useState(open(BTC, '1'));
  const { previews } = usePreviewDebounced('test', [action], { debounceMs: 10 });
  return (
    <>
      <p data-testid="quote">{previews ? `${previews[0].symbol} ${previews[0].qty}` : 'none'}</p>
      <button type="button" onClick={() => setAction(open(BTC, '2'))}>
        size
      </button>
      <button type="button" onClick={() => setAction(open(SOL, '2'))}>
        coin
      </button>
    </>
  );
}

describe('usePreviewDebounced', () => {
  it('keeps the last quote while a new size loads, and drops it at once for a new coin', async () => {
    const user = userEvent.setup();
    let wait = 0;
    server.use(
      http.post('/api/preview', async ({ request }) => {
        const { actions } = (await request.json()) as { actions: ActionInput[] };
        await delay(wait);
        return HttpResponse.json(env<PreviewResponse>({ previews: actions.map((a) => previewFor(a, { qty: a.qty })) }));
      }),
    );
    renderWithClient(<Quote />);
    const quote = screen.getByTestId('quote');
    await waitFor(() => expect(quote).toHaveTextContent(`${BTC} 1`));
    wait = 150;
    await user.click(screen.getByRole('button', { name: 'size' }));
    expect(quote).toHaveTextContent(`${BTC} 1`);
    await waitFor(() => expect(quote).toHaveTextContent(`${BTC} 2`));
    await user.click(screen.getByRole('button', { name: 'coin' }));
    expect(quote).toHaveTextContent('none');
    await waitFor(() => expect(quote).toHaveTextContent(`${SOL} 2`));
  });
});
