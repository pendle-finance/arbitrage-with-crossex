import * as fs from 'node:fs';
import * as path from 'node:path';
import { restrictToOwner } from './secretFile';

/** One record on disk, read once and then held. `read()` returns the same
 * object each time, so a route and a runner that read it change one object. */
export class RecordFile<T extends { updatedAt: number }> {
  private record: T | null | undefined;

  constructor(
    private readonly file: string,
    private readonly parse: (value: unknown) => T | null,
    private readonly now: () => number,
  ) {}

  read(): T | null {
    if (this.record !== undefined) return this.record;
    this.record = null;
    if (!fs.existsSync(this.file)) return null;
    try {
      this.record = this.parse(JSON.parse(fs.readFileSync(this.file, 'utf8')));
    } catch {}
    if (this.record === null) console.error(`${path.basename(this.file)} at ${this.file} is unreadable; treating as no job`);
    return this.record;
  }

  write(record: T): void {
    record.updatedAt = this.now();
    writePrivateJson(this.file, record, 2);
    this.record = record;
  }

  /** Removes the file and forgets the record. */
  clear(): void {
    fs.rmSync(this.file, { force: true });
    this.record = null;
  }
}

/** Writes JSON readable by the owner only, through a temp file and a rename,
 * so a crash leaves the old file or the new one, never half of one. */
export function writePrivateJson(file: string, value: unknown, space?: number): void {
  fs.mkdirSync(path.dirname(file), { recursive: true, mode: 0o700 });
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, space), { mode: 0o600 });
  fs.renameSync(tmp, file);
  restrictToOwner(file);
}
