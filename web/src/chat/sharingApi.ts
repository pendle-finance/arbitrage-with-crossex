import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query';
import { useEffect, useRef } from 'react';
import { useBorosAgent, useTelegram } from '../api/queries';
import { apiUrl, authHeader, fetchJson, postJson, putJson } from '../api/client';
import type { ChatVote, SharingPageEvent, SharingState } from '../api/sharing';

export const sharingKey = ['sharing'] as const;

export function useSharing() {
  const qc = useQueryClient();
  // What unlocks sharing (the Boros login and the Telegram link for its wallet)
  // is read again at once when either changes, not on the next 30 s poll.
  const agent = useBorosAgent().data;
  const telegram = useTelegram().data;
  const unlockKey = [agent?.root, agent?.approval, agent?.expired, telegram?.state, telegram?.alertWallet].join('|');
  const first = useRef(unlockKey);
  useEffect(() => {
    if (first.current === unlockKey) return;
    first.current = unlockKey;
    void qc.invalidateQueries({ queryKey: sharingKey });
  }, [qc, unlockKey]);
  return useQuery({
    queryKey: sharingKey,
    queryFn: () => fetchJson<SharingState>('/sharing'),
    // The caption shows the last send, and a lost login pauses sharing.
    refetchInterval: 30_000,
  });
}

export function useSetSharing() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: (on: boolean) => putJson<SharingState>('/sharing', { on }),
    // Off takes effect at once on the page: the chat closes and a running answer stops
    // without waiting for the server's reply.
    onMutate: (on) => {
      if (on) return;
      void qc.cancelQueries({ queryKey: sharingKey });
      qc.setQueryData<SharingState>(sharingKey, (old) => (old ? { ...old, on: false, saved: false } : old));
    },
    onSuccess: (state) => qc.setQueryData(sharingKey, state),
    onError: () => qc.invalidateQueries({ queryKey: sharingKey }),
  });
}

/** Records a Not now: the page stops offering sharing on this terminal. */
export function useMarkSharingAsked() {
  const qc = useQueryClient();
  return useMutation({
    mutationFn: () => postJson<SharingState>('/sharing/asked', {}),
    // Gone from the page at once, whatever the server answers.
    onMutate: () => {
      void qc.cancelQueries({ queryKey: sharingKey });
      qc.setQueryData<SharingState>(sharingKey, (old) => (old ? { ...old, asked: true } : old));
    },
    onSuccess: (state) => qc.setQueryData(sharingKey, state),
  });
}

/** Whether to offer sharing: Off, never answered on this terminal, and Turn on
 * would succeed now (logged in, Telegram alerts synced for that wallet). */
export function offersSharing(state: SharingState | undefined): boolean {
  return state !== undefined && !state.saved && !state.asked && state.locked === null;
}

/** These routes answer 204 with no body, which fetchJson would read as a failure. Nothing waits on them. */
function postAndForget(path: string, body: unknown): void {
  void fetch(apiUrl(path), {
    method: 'POST',
    credentials: 'same-origin',
    headers: { ...authHeader(), 'content-type': 'application/json' },
    body: JSON.stringify(body),
  }).catch(() => undefined);
}

export function postSharingEvent(event: SharingPageEvent): void {
  postAndForget('/sharing/events', event);
}

export function postChatVote(vote: ChatVote): void {
  postAndForget('/chat/vote', vote);
}

/** Reads the cached switch, so a caller outside the chat never adds a request of its own. */
export function isSharingOn(qc: QueryClient): boolean {
  return qc.getQueryData<SharingState>(sharingKey)?.on === true;
}
