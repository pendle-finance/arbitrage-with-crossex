import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { render } from '@testing-library/react';
import type { ReactElement } from 'react';
import type { SharingState } from '../api/sharing';
import { sharingKey } from '../chat/sharingApi';
import { ToastProvider } from '../components/Toast';
import { TrackedAddressProvider } from '../panels/trackedAddress';
import { TradeFlowProvider } from '../trade/TradeFlow';

/** Render under a fresh QueryClient (no retries, no polling) + toast host +
 * the trade-flow modal host (fetches nothing until used, so monitoring-only
 * tests are unaffected) + the tracked-address store the positions view and the
 * settings drawer share. */
export function renderWithClient(ui: ReactElement, opts: { sharingOn?: boolean } = {}) {
  const queryClient = new QueryClient({
    defaultOptions: {
      queries: { retry: false, refetchInterval: false, refetchOnWindowFocus: false },
      mutations: { retry: false },
    },
  });
  // The cached switch is what a press reads before it records a submit event.
  if (opts.sharingOn) {
    queryClient.setQueryData<SharingState>(sharingKey, { on: true, saved: true, locked: null, asked: true, lastSentAt: null, lastError: null });
  }
  return render(
    <QueryClientProvider client={queryClient}>
      <ToastProvider>
        <TradeFlowProvider>
          <TrackedAddressProvider>{ui}</TrackedAddressProvider>
        </TradeFlowProvider>
      </ToastProvider>
    </QueryClientProvider>,
  );
}
