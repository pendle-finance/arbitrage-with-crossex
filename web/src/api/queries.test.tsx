import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, renderHook, waitFor } from '@testing-library/react';
import { http, HttpResponse } from 'msw';
import type { ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { env, server } from '../test/server';
import { isSettling, qk, refreshAfterTrade, refreshTelegramFresh, useActiveDeals, useBorosPairContext, usePositions, useSymbolDetail } from './queries';
import { telegramInfo } from '../test/fixtures';

const ADDRESS = '0x' + 'ab'.repeat(20);

const context = () => ({
  markets: [],
  crossByToken: [],
  isolatedByMarket: [],
  defaultSlippageApr: 0.0025,
  maxSlippageApr: 0.1,
});

function hookWrapper() {
  const client = new QueryClient({
    defaultOptions: { queries: { retry: false }, mutations: { retry: false } },
  });
  const wrapper = ({ children }: { children: ReactNode }) => (
    <QueryClientProvider client={client}>{children}</QueryClientProvider>
  );
  return wrapper;
}

afterEach(() => {
  vi.useRealTimers();
});

describe('useBorosPairContext', () => {
  it('stops its 15s poll once the ticket is no longer the shown one, and resumes when shown again', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    server.use(
      http.get('/api/boros/pair/context', () => {
        reads += 1;
        return HttpResponse.json(env(context()));
      }),
    );
    const wrapper = hookWrapper();
    const { result, rerender } = renderHook(({ active }: { active: boolean }) => useBorosPairContext(ADDRESS, active), {
      wrapper,
      initialProps: { active: true },
    });
    await waitFor(() => expect(result.current.isSuccess).toBe(true));
    expect(reads).toBe(1);

    rerender({ active: false });
    await act(() => vi.advanceTimersByTimeAsync(30_000));
    expect(reads).toBe(1);

    rerender({ active: true });
    await waitFor(() => expect(reads).toBeGreaterThan(1));
  });
});

describe('useSymbolDetail', () => {
  it('re-reads every 10s while leverageMax is 0, and stops once CrossEx returns a limit', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    server.use(
      http.get('/api/symbols/:symbol', () => {
        reads += 1;
        return HttpResponse.json(env({ symbol: 'GATE_FUTURE_ETH_USDT', leverageMax: reads < 3 ? 0 : 25 }));
      }),
    );
    const { result } = renderHook(() => useSymbolDetail('GATE_FUTURE_ETH_USDT'), { wrapper: hookWrapper() });
    await waitFor(() => expect(result.current.data?.leverageMax).toBe(0));
    expect(reads).toBe(1);

    await act(() => vi.advanceTimersByTimeAsync(10_000));
    expect(reads).toBe(2);
    await act(() => vi.advanceTimersByTimeAsync(10_000));
    await waitFor(() => expect(result.current.data?.leverageMax).toBe(25));
    expect(reads).toBe(3);

    await act(() => vi.advanceTimersByTimeAsync(60_000));
    expect(reads).toBe(3);
  });
});

describe('refreshTelegramFresh', () => {
  const heldFresh = () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    server.use(
      http.get('/api/telegram', async ({ request }) => {
        if (new URL(request.url).searchParams.get('fresh') === '1') await held;
        return HttpResponse.json(env(telegramInfo({ connected: true, state: 'connected', unlinkedWallet: '0xabc' })));
      }),
    );
    return () => release();
  };

  it('writes the bot answer when the cache did not change meanwhile', async () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.telegram, telegramInfo({ connected: true, state: 'connected' }));
    const release = heldFresh();
    const done = refreshTelegramFresh(qc);
    release();
    await done;
    expect(qc.getQueryData(qk.telegram)).toMatchObject({ unlinkedWallet: '0xabc' });
  });

  it('drops the bot answer when a newer write landed while it was asked', async () => {
    const qc = new QueryClient();
    qc.setQueryData(qk.telegram, telegramInfo({ connected: true, state: 'connected' }), { updatedAt: 1 });
    const release = heldFresh();
    const done = refreshTelegramFresh(qc);
    const saved = telegramInfo({ connected: true, state: 'connected', lastSyncAt: 42 });
    qc.setQueryData(qk.telegram, saved, { updatedAt: 2 });
    release();
    await done;
    expect(qc.getQueryData(qk.telegram)).toEqual(saved);
  });
});

describe('refreshAfterTrade', () => {
  it('re-reads the position feeds now and over the next 10s, past the server cache', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const urls: string[] = [];
    server.use(
      http.get('/api/positions', ({ request }) => {
        urls.push(new URL(request.url).search);
        return HttpResponse.json({ ok: true, data: { positions: [], exposure: [] } });
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    renderHook(() => usePositions(), { wrapper });
    await waitFor(() => expect(urls).toEqual(['']));
    act(() => refreshAfterTrade(client));
    await waitFor(() => expect(urls.length).toBe(2));
    await act(async () => vi.advanceTimersByTimeAsync(2_000));
    await act(async () => vi.advanceTimersByTimeAsync(3_000));
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    await waitFor(() => expect(urls.slice(1).filter((q) => q === '?fresh=1').length).toBeGreaterThanOrEqual(3));
    // Past the window, reads use the cache again.
    await act(async () => vi.advanceTimersByTimeAsync(5_000));
    const last = urls.length;
    await act(async () => vi.advanceTimersByTimeAsync(4_000));
    expect(urls.slice(last).every((q) => q === '')).toBe(true);
  });

  it('figures from before a trade, or a re-read after it, read as settling; a read after it does not', () => {
    vi.useFakeTimers();
    vi.setSystemTime(1_000_000);
    const client = new QueryClient();
    const before = Date.now() - 1;
    refreshAfterTrade(client);
    expect(isSettling({ dataUpdatedAt: before, isFetching: false, isError: false })).toBe(true);
    expect(isSettling({ dataUpdatedAt: Date.now() + 1, isFetching: true, isError: false })).toBe(true);
    expect(isSettling({ dataUpdatedAt: Date.now() + 1, isFetching: false, isError: false })).toBe(false);
    // A re-read that failed is not one on its way.
    expect(isSettling({ dataUpdatedAt: before, isFetching: false, isError: true })).toBe(false);
    // A later poll, past the settle window, is no trade's re-read.
    vi.advanceTimersByTime(20_000);
    expect(isSettling({ dataUpdatedAt: Date.now(), isFetching: true, isError: false })).toBe(false);
    // Reads that never landed stop showing as on their way.
    expect(isSettling({ dataUpdatedAt: before, isFetching: false, isError: false })).toBe(true);
    vi.advanceTimersByTime(10_001);
    expect(isSettling({ dataUpdatedAt: before, isFetching: false, isError: false })).toBe(false);
    vi.clearAllTimers();
  });

  it('ten coin cards share one Boros context read: a perp fill adds none, a Boros trade re-reads it', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    let reads = 0;
    server.use(
      http.get('/api/boros/pair/context', () => {
        reads += 1;
        return HttpResponse.json(env(context()));
      }),
    );
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    for (let card = 0; card < 10; card += 1) renderHook(() => useBorosPairContext(ADDRESS), { wrapper });
    await waitFor(() => expect(reads).toBe(1));

    const minute = async (fill: () => void) => {
      const start = reads;
      for (let tick = 0; tick < 60; tick += 1) {
        if (tick % 2 === 0) act(() => fill());
        await act(async () => vi.advanceTimersByTimeAsync(1_000));
      }
      return reads - start;
    };
    const perpFills = await minute(() => refreshAfterTrade(client));
    expect(perpFills).toBeLessThanOrEqual(5);
    const borosTrades = await minute(() => refreshAfterTrade(client, true));
    expect(borosTrades).toBeGreaterThanOrEqual(30);
  });

  it('a deal that leaves the working list refreshes the position feeds', async () => {
    let active: unknown[] = [{ pair: { id: 'deal-1' } }];
    server.use(http.get('/api/deals', () => HttpResponse.json({ ok: true, data: active })));
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const spy = vi.spyOn(client, 'invalidateQueries');
    const wrapper = ({ children }: { children: ReactNode }) => <QueryClientProvider client={client}>{children}</QueryClientProvider>;
    renderHook(() => useActiveDeals(), { wrapper });
    await waitFor(() => expect(client.getQueryData(qk.activeDeals)).toHaveLength(1));
    expect(spy).not.toHaveBeenCalledWith({ queryKey: ['assetView'] });
    active = [];
    await act(async () => client.refetchQueries({ queryKey: qk.activeDeals }));
    await waitFor(() => expect(spy).toHaveBeenCalledWith({ queryKey: ['assetView'] }));
  });
});
