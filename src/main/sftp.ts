// SFTP over an SSH connection whose host key was already verified. Transfers move fixed-size
// chunks (bounded memory), write into a temporary file next to the destination, check the size,
// and only then rename it into place. A file that already exists is replaced only when the
// rename is atomic; otherwise it is left untouched. No Electron imports, so it can be unit tested.
import { randomBytes, randomUUID } from 'node:crypto';
import fs, { type FileHandle } from 'node:fs/promises';
import path from 'node:path';
import type { SFTPWrapper, Stats } from 'ssh2';
import type { FileFacts, RemoteEntry, RemoteListing, TransferInfo, TransferResult, TransferStart } from '../shared/ipc';

export const SFTP_LIMITS = {
  chunk: 32 * 1024,
  /** Chunks in flight per transfer (512 KiB): enough to hide latency, small enough to stay bounded. */
  window: 16,
  progressMs: 100,
  maxEntries: 5000,
  /** Entries read from one folder before the rest is skipped, so a huge folder cannot exhaust main. */
  readEntries: 20_000,
  /** Closing a handle or deleting a temporary file on a dead connection must not hang. */
  cleanupMs: 3000,
  maxPlans: 16,
} as const;

const PART = '.simpul-part';
const noop = () => undefined;

/** A failure whose message is already fit for the user. */
export class TransferError extends Error {}

/** Wraps an ssh2 callback API; ssh2 also throws synchronously (e.g. on a closed channel). */
function call<T = void>(run: (cb: (err: Error | null | undefined, value?: T) => void) => void): Promise<T> {
  return new Promise((resolve, reject) => {
    try {
      run((err, value) => (err ? reject(err) : resolve(value as T)));
    } catch (err) {
      reject(err);
    }
  });
}

/** Stops waiting when the transfer is aborted; the abandoned request settles on its own. */
function race<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  work.catch(noop);
  if (signal.aborted) return Promise.reject(signal.reason);
  return new Promise((resolve, reject) => {
    const onAbort = () => reject(signal.reason);
    signal.addEventListener('abort', onAbort, { once: true });
    work.then(
      (v) => {
        signal.removeEventListener('abort', onAbort);
        resolve(v);
      },
      (e) => {
        signal.removeEventListener('abort', onAbort);
        reject(e);
      },
    );
  });
}

/**
 * Aborts when the SFTP channel goes away: ssh2 fails the requests pending at that moment, but a
 * request sent afterwards is never answered. `readable` turns false when ssh2 ends the channel.
 */
function watchChannel(sftp: SFTPWrapper, signal: AbortSignal) {
  const lost = new AbortController();
  const onLost = () => lost.abort(new TransferError('Connection closed'));
  if ((sftp as unknown as { readable?: boolean }).readable === false) onLost();
  sftp.once('end', onLost);
  sftp.once('close', onLost);
  return {
    signal: AbortSignal.any([signal, lost.signal]),
    lost: () => lost.signal.aborted,
    dispose: () => {
      sftp.off('end', onLost);
      sftp.off('close', onLost);
    },
  };
}

const TIMED_OUT = new Error('timed out');

function withTimeout<T>(work: Promise<T>, ms: number): Promise<T> {
  work.catch(noop);
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(TIMED_OUT), ms);
  });
  return Promise.race([work, timeout]).finally(() => clearTimeout(timer));
}

/**
 * For a request that creates or moves a file, so cleanup must know how it ended. After an abort
 * it waits `cleanupMs` more for the reply (then the caller goes on as if not aborted), and
 * rejects with TIMED_OUT when the server stays silent, so a hung server cannot hang a cancel.
 */
async function settle<T>(work: Promise<T>, signal: AbortSignal): Promise<T> {
  try {
    return await race(work, signal);
  } catch (err) {
    if (!signal.aborted) throw err;
    return withTimeout(work, SFTP_LIMITS.cleanupMs);
  }
}

/** Same check ssh2 makes before sending the request (SFTP.js ext_openssh_rename); it keeps no public flag. */
function hasExtension(sftp: SFTPWrapper, name: string): boolean {
  // oxlint-disable-next-line no-underscore-dangle -- ssh2 exposes server extensions only here
  return (sftp as unknown as { _extensions?: Record<string, string> })._extensions?.[name] === '1';
}

/** Replacing an existing file is only safe with posix-rename (atomic rename(2) on the server). */
export function canReplace(sftp: SFTPWrapper): boolean {
  return hasExtension(sftp, 'posix-rename@openssh.com');
}

function facts(st: { size: number; mtime: number | Date }): FileFacts {
  return { size: st.size, mtime: typeof st.mtime === 'number' ? st.mtime * 1000 : st.mtime.getTime() };
}

/** Longest prefix of `s` that fits in `max` UTF-8 bytes, without splitting a character. */
export function trimBytes(s: string, max: number): string {
  let out = '';
  for (const ch of s) {
    if (Buffer.byteLength(out + ch) > max) break;
    out += ch;
  }
  return out;
}

/** A remote name made valid as a Windows file name. */
export function localFileName(name: string): string {
  let n = [...name].map((c) => (c < ' ' || '<>:"/\\|?*'.includes(c) ? '_' : c)).join('').replace(/[. ]+$/, '');
  if (!n) n = '_';
  if (/^(con|prn|aux|nul|com\d|lpt\d)(\.|$)/i.test(n)) n = `_${n}`;
  return n;
}

/** Temporary name next to the destination; the name part is cut so the result stays within 255 bytes. */
export function tempName(name: string, hidden: boolean): string {
  return `${hidden ? '.' : ''}${trimBytes(name, 200)}.${randomBytes(4).toString('hex')}${PART}`;
}

/** Reads a folder in batches until the end or past `max` entries (readdir by path reads everything). */
async function readEntries(sftp: SFTPWrapper, dir: string, max: number): Promise<{ items: { filename: string; attrs: Stats }[]; more: boolean }> {
  const handle = await call<Buffer>((cb) => sftp.opendir(dir, cb));
  const items: { filename: string; attrs: Stats }[] = [];
  try {
    for (;;) {
      const batch = await call<{ filename: string; attrs: Stats }[]>((cb) => sftp.readdir(handle, cb)).catch((err: unknown) => {
        if ((err as { code?: unknown }).code === 1) return undefined; // SSH_FX_EOF
        throw err;
      });
      if (!batch?.length) return { items, more: false }; // an empty batch would loop forever
      for (const i of batch) if (i.filename !== '.' && i.filename !== '..') items.push(i);
      if (items.length > max) return { items: items.slice(0, max), more: true };
    }
  } finally {
    await call((cb) => sftp.close(handle, cb)).catch(noop);
  }
}

export async function listDir(sftp: SFTPWrapper, dir: string): Promise<RemoteListing> {
  const real = await call<string>((cb) => sftp.realpath(dir, cb));
  const { items, more } = await readEntries(sftp, real, SFTP_LIMITS.readEntries);
  const entries = await Promise.all(
    items.map(async (i): Promise<RemoteEntry> => {
      const link = i.attrs.isSymbolicLink();
      const st = link ? await call<Stats>((cb) => sftp.stat(path.posix.join(real, i.filename), cb)).catch(() => undefined) : i.attrs;
      return {
        name: i.filename,
        kind: st?.isDirectory() ? 'dir' : st?.isFile() ? 'file' : 'other',
        link,
        size: st?.size ?? 0,
        mtime: (st ?? i.attrs).mtime * 1000,
      };
    }),
  );
  entries.sort((a, b) => Number(b.kind === 'dir') - Number(a.kind === 'dir') || a.name.localeCompare(b.name));
  return { ok: true, path: real, entries: entries.slice(0, SFTP_LIMITS.maxEntries), truncated: more || entries.length > SFTP_LIMITS.maxEntries };
}

/** Copies `size` bytes in chunks with a bounded number of requests in flight. */
async function pump(
  size: number,
  read: (pos: number, len: number) => Promise<Buffer>,
  write: (buf: Buffer, pos: number) => Promise<void>,
  signal: AbortSignal,
  onBytes: (n: number) => void,
): Promise<void> {
  let next = 0;
  let firstError: { err: unknown } | undefined;
  const worker = async () => {
    for (;;) {
      if (firstError || next >= size) return;
      const pos = next;
      const len = Math.min(SFTP_LIMITS.chunk, size - pos);
      next += len;
      const buf = await race(read(pos, len), signal);
      if (buf.length !== len) throw new TransferError('The source file got shorter during the transfer');
      await race(write(buf, pos), signal);
      onBytes(len);
    }
  };
  await Promise.all(
    Array.from({ length: SFTP_LIMITS.window }, () =>
      worker().catch((err: unknown) => {
        firstError ??= { err };
      }),
    ),
  );
  if (firstError) throw firstError.err;
  signal.throwIfAborted();
}

async function readFully(readAt: (buf: Buffer, off: number, len: number, pos: number) => Promise<number>, pos: number, len: number): Promise<Buffer> {
  const buf = Buffer.allocUnsafe(len);
  let got = 0;
  while (got < len) {
    const n = await readAt(buf, got, len - got, pos + got);
    if (!n) break;
    got += n;
  }
  return got === len ? buf : buf.subarray(0, got);
}

const remoteRead = (sftp: SFTPWrapper, handle: Buffer) => (buf: Buffer, off: number, len: number, pos: number) =>
  call<number>((cb) => sftp.read(handle, buf, off, len, pos, cb));
const localRead = (fh: FileHandle) => async (buf: Buffer, off: number, len: number, pos: number) => (await fh.read(buf, off, len, pos)).bytesRead;

export interface TransferPlan {
  direction: 'upload' | 'download';
  name: string;
  from: string;
  to: string;
  total: number;
  /** Destination identity, so two transfers can never write the same file at once. */
  dest: string;
  /** Set when the destination already exists. */
  existing?: FileFacts;
  /** False when an existing destination cannot be replaced safely (refused before any data moves). */
  replaceable: boolean;
  run(overwrite: boolean, signal: AbortSignal, onBytes: (n: number) => void): Promise<TransferResult>;
}

async function remoteStat(sftp: SFTPWrapper, p: string, follow = false): Promise<Stats | undefined> {
  try {
    return await call<Stats>((cb) => (follow ? sftp.stat(p, cb) : sftp.lstat(p, cb)));
  } catch (err) {
    if ((err as { code?: unknown }).code === 2) return undefined; // SSH_FX_NO_SUCH_FILE
    throw err;
  }
}

async function localStat(p: string) {
  try {
    return await fs.lstat(p);
  } catch (err) {
    if ((err as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw err;
  }
}

export async function planUpload(sftp: SFTPWrapper, localPath: string, remoteDir: string): Promise<TransferPlan> {
  const st = await fs.stat(localPath);
  if (!st.isFile()) throw new TransferError('Only files can be uploaded');
  const name = path.basename(localPath);
  const dir = await call<string>((cb) => sftp.realpath(remoteDir, cb));
  const target = path.posix.join(dir, name);
  const existing = await remoteStat(sftp, target);
  if (existing && !existing.isFile()) throw new TransferError(`“${name}” already exists on the server and is not a regular file`);
  return {
    direction: 'upload',
    name,
    from: localPath,
    to: target,
    total: st.size,
    dest: `remote:${target}`,
    existing: existing && facts(existing),
    replaceable: canReplace(sftp),
    run: (overwrite, signal, onBytes) => runUpload(sftp, localPath, target, overwrite, signal, onBytes),
  };
}

async function runUpload(
  sftp: SFTPWrapper,
  localPath: string,
  target: string,
  overwrite: boolean,
  outer: AbortSignal,
  onBytes: (n: number) => void,
): Promise<TransferResult> {
  const channel = watchChannel(sftp, outer);
  const signal = channel.signal;
  const name = path.posix.basename(target);
  const temp = path.posix.join(path.posix.dirname(target), tempName(name, true));
  let local: FileHandle | undefined;
  let handle: Buffer | undefined;
  let created = false;
  try {
    local = await fs.open(localPath, 'r');
    const size = (await local.stat()).size;
    // 'wx': never reuse or truncate an existing file, even one with the same temporary name.
    // A cancel during the open still learns whether the server created the file, so it is removed.
    signal.throwIfAborted();
    handle = await settle(
      call<Buffer>((cb) => sftp.open(temp, 'wx', cb)),
      signal,
    ).catch((err: unknown) => {
      if (err === TIMED_OUT) created = true; // unknown: try to remove it, or report it
      throw err;
    });
    created = true;
    signal.throwIfAborted();
    const h = handle;
    await pump(size, (pos, len) => readFully(localRead(local!), pos, len), (buf, pos) => call((cb) => sftp.write(h, buf, 0, buf.length, pos, cb)), signal, onBytes);
    if (hasExtension(sftp, 'fsync@openssh.com')) await race(call((cb) => sftp.ext_openssh_fsync(h, cb)), signal);
    const written = await race(call<Stats>((cb) => sftp.fstat(h, cb)), signal);
    if (written.size !== size) throw new TransferError('The uploaded size does not match the local file');
    handle = undefined;
    await race(call((cb) => sftp.close(h, cb)), signal);
    signal.throwIfAborted();

    const existing = await race(remoteStat(sftp, target), signal);
    if (existing && !overwrite) throw new TransferError(`“${name}” appeared on the server during the upload. The existing file was kept.`);
    if (existing) {
      if (!canReplace(sftp)) throw new TransferError('This server cannot replace files atomically. The existing file was kept.');
      // Keep the permissions of the file being replaced (e.g. an executable script).
      await race(call((cb) => sftp.setstat(temp, { mode: existing.mode & 0o7777 }, cb)), signal).catch(noop);
      signal.throwIfAborted();
      await settle(call((cb) => sftp.ext_openssh_rename(temp, target, cb)), signal);
    } else {
      // Plain SFTP rename refuses an existing target, so a file created meanwhile is never clobbered.
      await settle(call((cb) => sftp.rename(temp, target, cb)), signal);
    }
    created = false;
    return { ok: true };
  } catch (err) {
    const h = handle;
    if (h && !channel.lost()) await withTimeout(call((cb) => sftp.close(h, cb)), SFTP_LIMITS.cleanupMs).catch(noop);
    let leftover: { where: 'remote'; path: string } | undefined;
    if (created) {
      try {
        if (!channel.lost()) await withTimeout(call((cb) => sftp.unlink(temp, cb)), SFTP_LIMITS.cleanupMs);
        else leftover = { where: 'remote', path: temp };
      } catch (e) {
        // NO_SUCH_FILE: the open never created it, or the rename already moved it.
        if ((e as { code?: unknown }).code !== 2) leftover = { where: 'remote', path: temp };
      }
    }
    return failure(err, signal, channel.lost(), leftover);
  } finally {
    channel.dispose();
    await local?.close().catch(noop);
  }
}

export async function planDownload(sftp: SFTPWrapper, remotePath: string, localDir: string): Promise<TransferPlan> {
  const st = await remoteStat(sftp, remotePath, true);
  if (!st) throw new TransferError('The file no longer exists on the server');
  if (!st.isFile()) throw new TransferError('Only files can be downloaded');
  const name = localFileName(path.posix.basename(remotePath));
  const target = path.join(localDir, name);
  const existing = await localStat(target);
  if (existing && !existing.isFile()) throw new TransferError(`“${name}” already exists in that folder and is not a file`);
  return {
    direction: 'download',
    name,
    from: remotePath,
    to: target,
    total: st.size,
    dest: `local:${target.toLowerCase()}`,
    existing: existing && facts(existing),
    // NTFS replaces with one atomic rename.
    replaceable: true,
    run: (overwrite, signal, onBytes) => runDownload(sftp, remotePath, target, overwrite, signal, onBytes),
  };
}

async function runDownload(
  sftp: SFTPWrapper,
  remotePath: string,
  target: string,
  overwrite: boolean,
  outer: AbortSignal,
  onBytes: (n: number) => void,
): Promise<TransferResult> {
  const channel = watchChannel(sftp, outer);
  const signal = channel.signal;
  const name = path.basename(target);
  const temp = path.join(path.dirname(target), tempName(name, false));
  let handle: Buffer | undefined;
  let local: FileHandle | undefined;
  let created = false;
  try {
    // Settled, so a handle opened during a cancel is still closed (see runUpload).
    signal.throwIfAborted();
    handle = await settle(
      call<Buffer>((cb) => sftp.open(remotePath, 'r', cb)),
      signal,
    );
    const h = handle;
    const size = (await race(call<Stats>((cb) => sftp.fstat(h, cb)), signal)).size;
    local = await fs.open(temp, 'wx');
    created = true;
    const fh = local;
    await pump(size, (pos, len) => readFully(remoteRead(sftp, h), pos, len), async (buf, pos) => void (await fh.write(buf, 0, buf.length, pos)), signal, onBytes);
    await fh.sync();
    if ((await fh.stat()).size !== size) throw new TransferError('The downloaded size does not match the server file');
    local = undefined;
    await fh.close();
    handle = undefined;
    await withTimeout(call((cb) => sftp.close(h, cb)), SFTP_LIMITS.cleanupMs).catch(noop);
    signal.throwIfAborted();

    // shortcut: check-then-rename leaves a millisecond window in which a file created by another
    // program could be replaced; Windows has no no-replace rename in Node. Fine for one desktop user.
    if (!overwrite && (await localStat(target))) throw new TransferError(`“${name}” appeared in the folder during the download. The existing file was kept.`);
    await fs.rename(temp, target);
    created = false;
    return { ok: true };
  } catch (err) {
    await local?.close().catch(noop);
    const h = handle;
    if (h && !channel.lost()) await withTimeout(call((cb) => sftp.close(h, cb)), SFTP_LIMITS.cleanupMs).catch(noop);
    let leftover: { where: 'local'; path: string } | undefined;
    if (created) {
      try {
        await fs.rm(temp, { force: true, maxRetries: 3, retryDelay: 50 });
      } catch {
        leftover = { where: 'local', path: temp };
      }
    }
    return failure(err, signal, channel.lost(), leftover);
  } finally {
    channel.dispose();
  }
}

function failure(err: unknown, signal: AbortSignal, lost: boolean, leftover: { where: 'remote' | 'local'; path: string } | undefined): TransferResult {
  if (lost) return { ok: false, cancelled: false, reason: 'Connection closed', leftover };
  if (signal.aborted) {
    const reason = signal.reason instanceof TransferError ? signal.reason.message : 'Cancelled';
    return { ok: false, cancelled: reason === 'Cancelled', reason, leftover };
  }
  return { ok: false, cancelled: false, reason: describeError(err), leftover };
}

export function describeError(err: unknown): string {
  if (err instanceof TransferError) return err.message;
  const e = err as { code?: unknown; message?: string };
  switch (e.code) {
    case 2:
      return 'No such file or folder on the server';
    case 3:
      return 'Permission denied on the server';
    case 4:
      return `The server refused the operation${e.message && e.message !== 'Failure' ? `: ${e.message}` : ''}`;
    case 'ENOENT':
      return 'The local file or folder no longer exists';
    case 'EACCES':
    case 'EPERM':
      return 'Permission denied on this computer';
    case 'EBUSY':
      return 'The local file is in use by another program';
    case 'ENOSPC':
      return 'Not enough disk space on this computer';
    case 'ENAMETOOLONG':
      return 'The path is too long';
  }
  return `SFTP error: ${e.message ?? 'unknown error'}`;
}

/** A remote path names a file on one server only, so uploads are keyed by the session's connection. */
const destKey = (sessionId: string, plan: TransferPlan) => (plan.direction === 'upload' ? `${sessionId}:${plan.dest}` : plan.dest);

interface Active {
  owner: number;
  sessionId: string;
  dest: string;
  abort: AbortController;
  done: Promise<void>;
}

interface Pending {
  owner: number;
  sessionId: string;
  plan: TransferPlan;
}

export interface TransferSink {
  progress(owner: number, id: string, bytes: number): void;
  done(owner: number, id: string, bytes: number, result: TransferResult): void;
}

/**
 * Every running transfer and every unanswered overwrite question. Events go to the owning
 * webContents only; a destination can be written by one transfer at a time.
 */
export class Transfers {
  private readonly active = new Map<string, Active>();
  private readonly pending = new Map<string, Pending>();

  constructor(private readonly sink: TransferSink) {}

  /** Starts the plan, or parks it and asks the renderer when it would replace a file. */
  offer(owner: number, sessionId: string, plan: TransferPlan): TransferStart {
    if (plan.existing && !plan.replaceable) {
      return { kind: 'error', reason: `“${plan.name}” already exists, and this server cannot replace files safely. Rename or delete it first.` };
    }
    if (this.busy(sessionId, plan)) return { kind: 'error', reason: `“${plan.name}” is already being transferred` };
    if (!plan.existing) return this.start(owner, sessionId, plan, false);
    const planId = randomUUID();
    this.pending.set(planId, { owner, sessionId, plan });
    // Unanswered questions are dropped oldest first, so the map stays bounded.
    for (const id of this.pending.keys()) if (this.pending.size > SFTP_LIMITS.maxPlans) this.pending.delete(id);
    return { kind: 'conflict', planId, name: plan.name, where: plan.direction === 'upload' ? 'remote' : 'local', existing: plan.existing, incoming: { size: plan.total, mtime: Date.now() } };
  }

  resolve(owner: number, planId: string, overwrite: boolean): TransferStart {
    const p = this.pending.get(planId);
    if (!p || p.owner !== owner) return { kind: 'error', reason: 'This request has expired' };
    this.pending.delete(planId);
    if (!overwrite) return { kind: 'cancelled' };
    if (this.busy(p.sessionId, p.plan)) return { kind: 'error', reason: `“${p.plan.name}” is already being transferred` };
    return this.start(owner, p.sessionId, p.plan, true);
  }

  cancel(owner: number, id: string) {
    const t = this.active.get(id);
    if (t && t.owner === owner) t.abort.abort();
  }

  /** Cancels the session's transfers and waits until their temporary files are cleaned up. */
  async closeSession(owner: number, sessionId: string, reason: string): Promise<void> {
    await this.closeWhere((t) => t.owner === owner && t.sessionId === sessionId, reason);
  }

  async closeOwner(owner: number, reason: string): Promise<void> {
    await this.closeWhere((t) => t.owner === owner, reason);
  }

  count(owner?: number): number {
    return [...this.active.values()].filter((t) => owner === undefined || t.owner === owner).length;
  }

  private async closeWhere(match: (t: { owner: number; sessionId: string }) => boolean, reason: string) {
    for (const [id, p] of this.pending) if (match(p)) this.pending.delete(id);
    const closing = [...this.active.values()].filter(match);
    for (const t of closing) t.abort.abort(new TransferError(reason));
    await Promise.all(closing.map((t) => t.done));
  }

  private busy(sessionId: string, plan: TransferPlan) {
    const dest = destKey(sessionId, plan);
    return [...this.active.values()].some((t) => t.dest === dest);
  }

  private start(owner: number, sessionId: string, plan: TransferPlan, overwrite: boolean): TransferStart {
    const id = randomUUID();
    const abort = new AbortController();
    const info: TransferInfo = { id, sessionId, direction: plan.direction, name: plan.name, from: plan.from, to: plan.to, total: plan.total };
    let bytes = 0;
    let sentAt = 0;
    const onBytes = (n: number) => {
      bytes += n;
      const now = Date.now();
      if (now - sentAt >= SFTP_LIMITS.progressMs) {
        sentAt = now;
        this.sink.progress(owner, id, bytes);
      }
    };
    // Begin after the reply carrying `info` has been sent, so the renderer knows the id first.
    const done = new Promise<void>((resolve) => setImmediate(resolve))
      .then(() => plan.run(overwrite, abort.signal, onBytes))
      .catch((err: unknown): TransferResult => ({ ok: false, cancelled: false, reason: describeError(err) }))
      .then((result) => {
        this.active.delete(id);
        this.sink.done(owner, id, bytes, result);
      });
    this.active.set(id, { owner, sessionId, dest: destKey(sessionId, plan), abort, done });
    return { kind: 'started', transfer: info };
  }
}
