import { beforeEach } from 'vitest';
import { pinClock } from '../../web/src/test/pinnedClock';

pinClock();
// vi.useRealTimers() puts the machine's own Date back after vi.setSystemTime().
beforeEach(pinClock);
