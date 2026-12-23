import { app } from 'electron';
import { readFileSync, renameSync, writeFileSync, mkdirSync } from 'node:fs';
import { join } from 'node:path';

/**
 * Tiny JSON-file persistence in the app's userData dir. No native deps.
 * Each collection is one file; writes are debounced so rapid updates
 * (e.g. history on every navigation) don't thrash the disk.
 */
export class JsonStore<T> {
  private data: T;
  private readonly file: string;
  private timer: NodeJS.Timeout | null = null;
  /** Nothing readable was on disk at startup (first run, or a lost / damaged file). */
  readonly fresh: boolean = false;

  constructor(name: string, fallback: T) {
    const dir = join(app.getPath('userData'), 'data');
    mkdirSync(dir, { recursive: true });
    this.file = join(dir, `${name}.json`);
    try {
      this.data = JSON.parse(readFileSync(this.file, 'utf8')) as T;
    } catch {
      this.data = fallback;
      this.fresh = true;
    }
  }

  get(): T {
    return this.data;
  }

  set(next: T): void {
    this.data = next;
    this.scheduleWrite();
  }

  update(fn: (draft: T) => T): void {
    this.set(fn(this.data));
  }

  private scheduleWrite(): void {
    if (this.timer) clearTimeout(this.timer);
    this.timer = setTimeout(() => this.flush(), 400);
  }

  flush(): void {
    if (this.timer) {
      clearTimeout(this.timer);
      this.timer = null;
    }
    try {
      // Written beside it, then swapped in: a crash mid-write can't leave half a file.
      const tmp = `${this.file}.tmp`;
      writeFileSync(tmp, JSON.stringify(this.data), { mode: 0o600 });
      renameSync(tmp, this.file);
    } catch (e) {
      console.error(`[store] failed to write ${this.file}`, e);
    }
  }
}
