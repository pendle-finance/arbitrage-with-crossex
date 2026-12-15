import { http, HttpResponse } from 'msw';
import { setupServer } from 'msw/node';
import type { ApiMeta, RebalanceView } from '../api/types';

/** Shared msw server — tests add handlers per-case with server.use(...). */
export const server = setupServer(
  http.get('/api/boros/agent', () =>
    HttpResponse.json(
      env({
        configured: false,
        root: null,
        rootMasked: null,
        accountId: null,
        expiry: null,
        expired: false,
        canProvision: true,
      }),
    ),
  ),
  // Default: no rebate. A rebated-account case overrides this with server.use.
  http.get('/api/boros/rebate', () => HttpResponse.json(env(null))),
  http.get('/api/asset-prefs/:book', () => HttpResponse.json(env({ sinceByAsset: {}, exclusions: {}, legSince: {} }))),
  http.get('/api/rebalance', async () => {
    const { makeRebalanceView } = await import('./fixtures');
    return HttpResponse.json(env<RebalanceView>(makeRebalanceView()));
  }),
  // Default: no TWAP. A case with one serves it with twapHandler.
  http.get('/api/twap', () => HttpResponse.json(env({ jobs: [] }))),
  http.post('/api/asset-prefs/import', () => HttpResponse.json(env({}))),
  // Default: data sharing off, nothing locking it, already answered (no one-time card).
  http.get('/api/sharing', () => HttpResponse.json(env({ on: false, saved: false, locked: null, asked: true, lastSentAt: null, lastError: null }))),
);

/** Wrap data in the backend's success envelope. */
export function env<T>(data: T, meta: Partial<ApiMeta> = {}): { ok: true; data: T; meta: ApiMeta } {
  return { ok: true, data, meta: { ts: Date.now(), ...meta } };
}
