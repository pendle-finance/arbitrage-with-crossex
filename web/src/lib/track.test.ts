import { QueryClient } from '@tanstack/react-query';
import { describe, expect, it } from 'vitest';
import { submitHeader } from '../api/submitHeader';
import { sharingKey } from '../chat/sharingApi';
import { trackSubmit } from './track';

describe('trackSubmit', () => {
  it('returns null and arms no header when the event cannot be built, so the press goes ahead', () => {
    const qc = new QueryClient();
    qc.setQueryData(sharingKey, { on: true, saved: true, locked: null, lastSentAt: null, lastError: null });
    const shown = Object.defineProperty({}, 'feesUsd', {
      enumerable: true,
      get() {
        throw new Error('not ready');
      },
    });
    expect(trackSubmit(qc, { action: 'open', button: 'pair-ticket', shown })).toBeNull();
    expect(submitHeader()).toBeUndefined();
  });
});
