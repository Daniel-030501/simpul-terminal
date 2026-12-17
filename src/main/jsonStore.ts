// Versioned JSON file with serialized, atomic writes. A damaged file or one written by a newer
// version is never overwritten: reads and writes fail until the user moves it aside explicitly.
import { randomUUID } from 'node:crypto';
import fs from 'node:fs/promises';
import { basename, dirname, join } from 'node:path';

export type StoreErrorKind = 'corrupt' | 'newer' | 'io';

export class StoreError extends Error {
  constructor(
    readonly kind: StoreErrorKind,
    readonly path: string,
    message: string,
  ) {
    super(message);
  }
}

export interface JsonFileOptions<T> {
  version: number;
  empty: () => T;
  /** Throws on an invalid shape. Receives the parsed file with a matching version. */
  validate: (data: unknown) => T;
}

type Loaded<T> = { ok: true; value: T } | { ok: false; error: StoreError };

const RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

export class JsonFile<T extends { version: number }> {
  private loaded: Loaded<T> | undefined;
  private queue: Promise<unknown> = Promise.resolve();

  constructor(
    readonly path: string,
    private readonly opts: JsonFileOptions<T>,
  ) {}

  read(): Promise<T> {
    return this.serial(async () => this.current());
  }

  /** Applies fn to the latest value and persists it; the cache changes only after a durable write. */
  update(fn: (current: T) => T): Promise<T> {
    return this.serial(async () => {
      const next = fn(await this.current());
      await this.writeAtomic(next);
      this.loaded = { ok: true, value: next };
      return next;
    });
  }

  /**
   * Explicit user action: keep a damaged or newer-version file as `<name>.corrupt-<time>.json` and
   * start empty. A readable file is refused, so a stray call cannot wipe saved trust or profiles.
   */
  moveAside(): Promise<string | null> {
    return this.serial(async () => {
      const loaded = await this.load();
      if (loaded.ok) throw new Error('file is readable; nothing to move aside');
      if (loaded.error.kind === 'io') throw loaded.error;
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      const dest = this.path.replace(/\.json$/, '') + `.corrupt-${stamp}.json`;
      try {
        await fs.rename(this.path, dest);
      } catch (err) {
        if ((err as NodeJS.ErrnoException).code !== 'ENOENT') throw err;
        this.loaded = undefined;
        return null;
      }
      this.loaded = undefined;
      return dest;
    });
  }

  private serial<R>(op: () => Promise<R>): Promise<R> {
    const run = this.queue.then(op, op);
    this.queue = run.catch(() => undefined);
    return run;
  }

  private async current(): Promise<T> {
    const loaded = this.loaded ?? (await this.load());
    // A read I/O error may be transient (file locked): retry on next access instead of caching it.
    if (loaded.ok || loaded.error.kind !== 'io') this.loaded = loaded;
    if (!loaded.ok) throw loaded.error;
    return loaded.value;
  }

  private async load(): Promise<Loaded<T>> {
    let text: string;
    try {
      text = await fs.readFile(this.path, 'utf8');
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === 'ENOENT') return { ok: true, value: this.opts.empty() };
      return { ok: false, error: new StoreError('io', this.path, 'cannot read file') };
    }
    let data: unknown;
    try {
      data = JSON.parse(text);
    } catch {
      return { ok: false, error: new StoreError('corrupt', this.path, 'not valid JSON') };
    }
    const version = (data as { version?: unknown } | null)?.version;
    if (typeof version === 'number' && version > this.opts.version) {
      return { ok: false, error: new StoreError('newer', this.path, `schema version ${version} is newer than ${this.opts.version}`) };
    }
    if (version !== this.opts.version) {
      return { ok: false, error: new StoreError('corrupt', this.path, 'missing or unknown schema version') };
    }
    try {
      return { ok: true, value: this.opts.validate(data) };
    } catch {
      return { ok: false, error: new StoreError('corrupt', this.path, 'unexpected content') };
    }
  }

  private async writeAtomic(value: T) {
    const dir = dirname(this.path);
    await fs.mkdir(dir, { recursive: true });
    const tmp = join(dir, `.${basename(this.path)}.${randomUUID()}.tmp`);
    try {
      const handle = await fs.open(tmp, 'wx');
      try {
        await handle.writeFile(JSON.stringify(value, null, 2) + '\n', 'utf8');
        await handle.sync();
      } finally {
        await handle.close();
      }
      // Antivirus or indexers can briefly lock the target on Windows.
      for (let attempt = 0; ; attempt++) {
        try {
          await fs.rename(tmp, this.path);
          return;
        } catch (err) {
          if (attempt >= 5 || !RETRY_CODES.has((err as NodeJS.ErrnoException).code ?? '')) throw err;
          await new Promise((r) => setTimeout(r, 50 * (attempt + 1)));
        }
      }
    } catch (err) {
      await fs.rm(tmp, { force: true });
      throw new StoreError('io', this.path, `cannot write file (${(err as NodeJS.ErrnoException).code ?? 'error'})`);
    }
  }
}
