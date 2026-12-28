import '@testing-library/jest-dom/vitest';
import { cleanup } from '@testing-library/react';
import { afterAll, afterEach, beforeAll, beforeEach } from 'vitest';
import i18n from '../i18n';
import { pinClock } from './pinnedClock';
import { server } from './server';

pinClock();
// vi.useRealTimers() puts the machine's own Date back after vi.setSystemTime().
beforeEach(pinClock);

// jsdom implements neither scrollIntoView nor scrollTo — the trade rail and the
// tab switcher call them.
if (!Element.prototype.scrollIntoView) {
  Element.prototype.scrollIntoView = () => {};
}
window.scrollTo = () => {};

beforeAll(() => server.listen({ onUnhandledRequest: 'error' }));

afterEach(() => {
  cleanup();
  server.resetHandlers();
  localStorage.clear(); // basket drafts / recent symbols / active tab must not leak across tests
  void i18n.changeLanguage('en'); // tests read English copy; a Chinese test must not leak its language
});

afterAll(() => server.close());
