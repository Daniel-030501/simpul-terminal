// SFTP transfers against an in-process ssh2 server whose SFTP subsystem is backed by a temp folder.
// Like OpenSSH, plain RENAME refuses an existing target; posix-rename replaces it. ssh2's server
// cannot advertise extensions, so tests that need posix-rename switch it on in the client.
import { createHash, randomBytes } from 'node:crypto';
import fsSync from 'node:fs';
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Client, Server, utils, type Connection, type SFTPWrapper } from 'ssh2';
import type { TransferResult } from '../src/shared/ipc';
import { localFileName, listDir, planDownload, planUpload, SFTP_LIMITS, tempName, Transfers, trimBytes, type TransferPlan } from '../src/main/sftp';

const { STATUS_CODE, flagsToString } = utils.sftp;
const hostKey = utils.generateKeyPairSync('ed25519');

interface Hooks {
  /** Called after each WRITE with the total bytes written so far on this connection. */
  onWrite?(total: number, conn: Connection): void | Promise<void>;
  writeDelayMs?: number;
  denyRemove?: boolean;
  /** Runs before the server handles an OPEN; 'hang' leaves it unanswered, like a stuck server. */
  onOpen?(): void | 'hang';
}

interface Lab {
  port: number;
  root: string;
  hooks: Hooks;
  maxInFlight: number;
  maxWrite: number;
  close(): Promise<void>;
}

const sha = (file: string) => createHash('sha256').update(fsSync.readFileSync(file)).digest('hex');

function toAttrs(st: fsSync.Stats) {
  return { mode: st.mode, uid: 0, gid: 0, size: st.size, atime: Math.floor(st.atimeMs / 1000), mtime: Math.floor(st.mtimeMs / 1000) };
}

function sftpCode(err: unknown) {
  const code = (err as NodeJS.ErrnoException).code;
  if (code === 'ENOENT') return STATUS_CODE.NO_SUCH_FILE;
  if (code === 'EACCES' || code === 'EPERM') return STATUS_CODE.PERMISSION_DENIED;
  return STATUS_CODE.FAILURE;
}

function startServer(root: string): Promise<Lab> {
  const conns: Connection[] = [];
  const lab = { root, hooks: {} as Hooks, maxInFlight: 0, maxWrite: 0 };
  const local = (p: string) => path.join(root, path.posix.resolve('/', p));
  const server = new Server({ hostKeys: [hostKey.private] }, (conn) => {
    conns.push(conn);
    conn.on('error', () => undefined);
    conn.on('authentication', (ctx) => (ctx.method === 'password' && ctx.password === 'pw' ? ctx.accept() : ctx.reject(['password'])));
    conn.on('ready', () =>
      conn.on('session', (accept) =>
        accept().on('sftp', (acceptSftp) => {
          const sftp = acceptSftp();
          const handles = new Map<number, { fd?: number; names?: string[]; dir?: string }>();
          let nextHandle = 0;
          let written = 0;
          let inFlight = 0;
          const handleOf = (buf: Buffer) => handles.get(buf.readUInt32BE(0));
          const newHandle = (h: { fd?: number; names?: string[]; dir?: string }) => {
            const b = Buffer.alloc(4);
            b.writeUInt32BE(++nextHandle);
            handles.set(nextHandle, h);
            return b;
          };
          const reply = (reqid: number, work: () => void) => {
            try {
              work();
            } catch (err) {
              sftp.status(reqid, sftpCode(err), (err as Error).message);
            }
          };
          sftp.on('REALPATH', (reqid, p) => {
            const abs = path.posix.resolve('/', p === '.' || p === '' ? '/home' : p);
            sftp.name(reqid, [{ filename: abs, longname: abs, attrs: {} as never }]);
          });
          sftp.on('STAT', (reqid, p) => reply(reqid, () => sftp.attrs(reqid, toAttrs(fsSync.statSync(local(p))))));
          sftp.on('LSTAT', (reqid, p) => reply(reqid, () => sftp.attrs(reqid, toAttrs(fsSync.lstatSync(local(p))))));
          sftp.on('FSTAT', (reqid, h) => reply(reqid, () => sftp.attrs(reqid, toAttrs(fsSync.fstatSync(handleOf(h)!.fd!)))));
          sftp.on('OPEN', (reqid, p, flags) => lab.hooks.onOpen?.() !== 'hang' && reply(reqid, () => sftp.handle(reqid, newHandle({ fd: fsSync.openSync(local(p), flagsToString(flags)!) }))));
          sftp.on('READ', (reqid, h, offset, len) =>
            reply(reqid, () => {
              const buf = Buffer.alloc(len);
              const n = fsSync.readSync(handleOf(h)!.fd!, buf, 0, len, offset);
              if (n === 0) sftp.status(reqid, STATUS_CODE.EOF);
              else sftp.data(reqid, buf.subarray(0, n));
            }),
          );
          sftp.on('WRITE', async (reqid, h, offset, data) => {
            inFlight++;
            lab.maxInFlight = Math.max(lab.maxInFlight, inFlight);
            lab.maxWrite = Math.max(lab.maxWrite, data.length);
            if (lab.hooks.writeDelayMs) await new Promise((r) => setTimeout(r, lab.hooks.writeDelayMs));
            inFlight--;
            reply(reqid, () => {
              fsSync.writeSync(handleOf(h)!.fd!, data, 0, data.length, offset);
              written += data.length;
              sftp.status(reqid, STATUS_CODE.OK);
            });
            await lab.hooks.onWrite?.(written, conn);
          });
          sftp.on('CLOSE', (reqid, h) =>
            reply(reqid, () => {
              const entry = handleOf(h)!;
              if (entry.fd !== undefined) fsSync.closeSync(entry.fd);
              handles.delete(h.readUInt32BE(0));
              sftp.status(reqid, STATUS_CODE.OK);
            }),
          );
          sftp.on('OPENDIR', (reqid, p) => reply(reqid, () => sftp.handle(reqid, newHandle({ names: fsSync.readdirSync(local(p)), dir: p }))));
          sftp.on('READDIR', (reqid, h) => {
            const entry = handleOf(h)!;
            if (!entry.names?.length) return sftp.status(reqid, STATUS_CODE.EOF);
            const names = entry.names.splice(0).map((n) => ({ filename: n, longname: n, attrs: toAttrs(fsSync.lstatSync(local(path.posix.join(entry.dir!, n)))) }));
            sftp.name(reqid, names);
          });
          sftp.on('REMOVE', (reqid, p) =>
            reply(reqid, () => {
              if (lab.hooks.denyRemove) return sftp.status(reqid, STATUS_CODE.PERMISSION_DENIED);
              fsSync.unlinkSync(local(p));
              sftp.status(reqid, STATUS_CODE.OK);
            }),
          );
          sftp.on('RENAME', (reqid, from, to) =>
            reply(reqid, () => {
              if (fsSync.existsSync(local(to))) return sftp.status(reqid, STATUS_CODE.FAILURE);
              fsSync.renameSync(local(from), local(to));
              sftp.status(reqid, STATUS_CODE.OK);
            }),
          );
          sftp.on('SETSTAT', (reqid) => sftp.status(reqid, STATUS_CODE.OK));
          sftp.on('EXTENDED', (reqid, name, data: Buffer) =>
            reply(reqid, () => {
              if (name !== 'posix-rename@openssh.com') return sftp.status(reqid, STATUS_CODE.OP_UNSUPPORTED);
              const a = data.readUInt32BE(0);
              const from = data.toString('utf8', 4, 4 + a);
              const to = data.toString('utf8', 8 + a, 8 + a + data.readUInt32BE(4 + a));
              fsSync.renameSync(local(from), local(to));
              sftp.status(reqid, STATUS_CODE.OK);
            }),
          );
        }),
      ),
    );
  });
  return new Promise((resolve) =>
    server.listen(0, '127.0.0.1', () =>
      resolve(
        Object.assign(lab, {
          port: (server.address() as net.AddressInfo).port,
          close: () =>
            new Promise<void>((r) => {
              for (const c of conns) c.end();
              server.close(() => r());
            }),
        }),
      ),
    ),
  );
}

let dir: string;
let remoteRoot: string;
let localDir: string;
let lab: Lab;
let client: Client;
let sftp: SFTPWrapper;

async function connect(): Promise<SFTPWrapper> {
  client = new Client();
  client.on('error', () => undefined);
  await new Promise<void>((resolve, reject) => {
    client.once('ready', () => resolve());
    client.once('error', reject);
    client.connect({ host: '127.0.0.1', port: lab.port, username: 'admin', password: 'pw', hostVerifier: () => true });
  });
  return new Promise((resolve, reject) => client.sftp((err, s) => (err ? reject(err) : resolve(s))));
}

beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'simpul-sftp-'));
  remoteRoot = path.join(dir, 'remote');
  localDir = path.join(dir, 'local');
  await fs.mkdir(path.join(remoteRoot, 'home'), { recursive: true });
  await fs.mkdir(localDir);
  lab = await startServer(remoteRoot);
  sftp = await connect();
});

afterEach(async () => {
  client.end();
  await lab.close();
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

const remote = (...p: string[]) => path.join(remoteRoot, 'home', ...p);
const parts = async (d: string) => (await fs.readdir(d)).filter((n) => n.endsWith('.simpul-part'));
const enableReplace = () => {
  // oxlint-disable-next-line no-underscore-dangle -- the fixture cannot advertise extensions; pretend it did
  (sftp as unknown as { _extensions: Record<string, string> })._extensions['posix-rename@openssh.com'] = '1';
};

/** Runs a plan straight through (no registry), recording progress. */
async function run(plan: TransferPlan, overwrite = false, signal = new AbortController().signal) {
  let bytes = 0;
  const result = await plan.run(overwrite, signal, (n) => (bytes += n));
  return { result, bytes };
}

describe('names and paths', () => {
  it('makes remote names valid on Windows', () => {
    expect(localFileName('a:b*c?.txt')).toBe('a_b_c_.txt');
    expect(localFileName('trailing. ')).toBe('trailing');
    expect(localFileName('CON')).toBe('_CON');
    expect(localFileName('nul.txt')).toBe('_nul.txt');
    expect(localFileName('console.log')).toBe('console.log');
    expect(localFileName('...')).toBe('_');
    expect(localFileName('Laporan ✓ 日本語.txt')).toBe('Laporan ✓ 日本語.txt');
  });

  it('keeps temporary names within 255 bytes without splitting characters', () => {
    const long = '日'.repeat(85); // 255 bytes
    expect(Buffer.byteLength(long)).toBe(255);
    const t = tempName(long, true);
    expect(Buffer.byteLength(t)).toBeLessThanOrEqual(255);
    expect(t.startsWith('.')).toBe(true);
    expect(t.endsWith('.simpul-part')).toBe(true);
    expect(trimBytes('a日b', 2)).toBe('a');
  });
});

describe('listing', () => {
  it('lists folders first, resolves the home folder and reports kinds', async () => {
    await fs.mkdir(remote('zeta-dir'));
    await fs.writeFile(remote('alpha.txt'), 'abc');
    const l = await listDir(sftp, '.');
    if (!l.ok) throw new Error(l.reason);
    expect(l.path).toBe('/home');
    expect(l.entries.map((e) => [e.name, e.kind])).toEqual([
      ['zeta-dir', 'dir'],
      ['alpha.txt', 'file'],
    ]);
    expect(l.entries[1]!.size).toBe(3);
    const up = await listDir(sftp, '/home/zeta-dir/..');
    expect(up.ok && up.path).toBe('/home');
  });

  it('stops reading a huge folder at the cap and closes the folder handle', async () => {
    // A fake server folder with a million entries, served 100 per READDIR like OpenSSH.
    const total = 1_000_000;
    let served = 0;
    let open = 0;
    const attrs = { isSymbolicLink: () => false, isDirectory: () => false, isFile: () => true, size: 1, mtime: 0 };
    const fake = {
      realpath: (_p: string, cb: (e: undefined, p: string) => void) => cb(undefined, '/big'),
      opendir: (_p: string, cb: (e: undefined, h: Buffer) => void) => (open++, cb(undefined, Buffer.from('h'))),
      readdir: (_h: Buffer, cb: (e: Error | undefined, list?: unknown[]) => void) => {
        if (served >= total) return cb(Object.assign(new Error('eof'), { code: STATUS_CODE.EOF }));
        const list = Array.from({ length: 100 }, (_, i) => ({ filename: `f${served + i}`, longname: '', attrs }));
        served += 100;
        cb(undefined, list);
      },
      close: (_h: Buffer, cb: (e: undefined) => void) => (open--, cb(undefined)),
    } as unknown as SFTPWrapper;
    const l = await listDir(fake, '/big');
    if (!l.ok) throw new Error(l.reason);
    expect(l.truncated).toBe(true);
    expect(l.entries).toHaveLength(SFTP_LIMITS.maxEntries);
    expect(served).toBeLessThanOrEqual(SFTP_LIMITS.readEntries + 100);
    expect(open).toBe(0);
  });

  it('fails for a missing folder', async () => {
    await expect(listDir(sftp, '/nope')).rejects.toMatchObject({ code: STATUS_CODE.NO_SUCH_FILE });
  });
});

describe('upload and download', () => {
  it('round-trips a Unicode name, an empty file and a large file with matching checksums', async () => {
    lab.hooks.writeDelayMs = 1; // lets the server see requests overlap
    const files = { 'Laporan Ünïcödé 日本語 ✓.txt': randomBytes(1000), 'empty.bin': Buffer.alloc(0), 'large.bin': randomBytes(24 * 1024 * 1024 + 123) };
    for (const [name, data] of Object.entries(files)) {
      const src = path.join(localDir, name);
      await fs.writeFile(src, data);
      const up = await run(await planUpload(sftp, src, '/home'));
      expect(up.result).toEqual({ ok: true });
      expect(up.bytes).toBe(data.length);
      expect(sha(remote(name))).toBe(sha(src));

      const back = path.join(dir, 'back');
      await fs.mkdir(back, { recursive: true });
      const down = await run(await planDownload(sftp, `/home/${name}`, back));
      expect(down.result).toEqual({ ok: true });
      expect(sha(path.join(back, name))).toBe(sha(src));
    }
    expect(await parts(remote())).toEqual([]);
    expect(await parts(path.join(dir, 'back'))).toEqual([]);
    // Streaming: requests are bounded chunks with a bounded number in flight, never the whole file.
    expect(lab.maxWrite).toBeLessThanOrEqual(SFTP_LIMITS.chunk);
    expect(lab.maxInFlight).toBeLessThanOrEqual(SFTP_LIMITS.window);
    expect(lab.maxInFlight).toBeGreaterThan(1);
  });

  it('handles path limits: a 255-byte name in a deep folder and a local path over 260 characters', async () => {
    const deep = Array.from({ length: 12 }, (_, i) => `level-${i}-${'d'.repeat(20)}`).join('/');
    await fs.mkdir(remote(...deep.split('/')), { recursive: true });
    const name = '日'.repeat(85);
    const src = path.join(localDir, name);
    await fs.writeFile(src, 'deep');
    expect((await run(await planUpload(sftp, src, `/home/${deep}`))).result).toEqual({ ok: true });

    const longLocal = path.join(localDir, ...Array.from({ length: 6 }, (_, i) => `${i}-${'x'.repeat(50)}`));
    await fs.mkdir(longLocal, { recursive: true });
    expect(path.join(longLocal, name).length).toBeGreaterThan(260);
    expect((await run(await planDownload(sftp, `/home/${deep}/${name}`, longLocal))).result).toEqual({ ok: true });
    expect(await fs.readFile(path.join(longLocal, name), 'utf8')).toBe('deep');
  });

  it('refuses folders and missing files before any data moves', async () => {
    await fs.mkdir(remote('folder'));
    await expect(planDownload(sftp, '/home/folder', localDir)).rejects.toThrow('Only files can be downloaded');
    await expect(planDownload(sftp, '/home/missing', localDir)).rejects.toThrow('no longer exists');
    await expect(planUpload(sftp, localDir, '/home')).rejects.toThrow('Only files can be uploaded');
  });
});

describe('conflicts', () => {
  it('never replaces a server file when the server has no atomic rename', async () => {
    await fs.writeFile(remote('same.txt'), 'old');
    await fs.writeFile(path.join(localDir, 'same.txt'), 'new');
    const plan = await planUpload(sftp, path.join(localDir, 'same.txt'), '/home');
    expect(plan.existing?.size).toBe(3);
    expect(plan.replaceable).toBe(false);
    const t = new Transfers({ progress: () => undefined, done: () => undefined });
    const start = t.offer(1, 's', plan);
    expect(start).toMatchObject({ kind: 'error' });
    expect(start.kind === 'error' && start.reason).toMatch(/cannot replace files safely/);
    expect(await fs.readFile(remote('same.txt'), 'utf8')).toBe('old');
  });

  it('replaces a server file atomically with posix-rename after confirmation', async () => {
    enableReplace();
    await fs.writeFile(remote('same.txt'), 'old');
    await fs.writeFile(path.join(localDir, 'same.txt'), 'new content');
    const done: TransferResult[] = [];
    const t = new Transfers({ progress: () => undefined, done: (_o, _id, _b, r) => done.push(r) });
    const start = t.offer(1, 's', await planUpload(sftp, path.join(localDir, 'same.txt'), '/home'));
    expect(start).toMatchObject({ kind: 'conflict', name: 'same.txt', where: 'remote', existing: { size: 3 }, incoming: { size: 11 } });
    if (start.kind !== 'conflict') throw new Error();
    expect(t.resolve(2, start.planId, true)).toMatchObject({ kind: 'error' }); // another window cannot answer
    expect(t.resolve(1, start.planId, true)).toMatchObject({ kind: 'started' });
    await waitFor(() => done.length === 1);
    expect(done[0]).toEqual({ ok: true });
    expect(await fs.readFile(remote('same.txt'), 'utf8')).toBe('new content');
    expect(t.resolve(1, start.planId, true)).toMatchObject({ kind: 'error' }); // answered once only
  });

  it('keeps a server file that appears during the upload', async () => {
    await fs.writeFile(path.join(localDir, 'race.txt'), randomBytes(200_000));
    lab.hooks.onWrite = () => fs.writeFile(remote('race.txt'), 'theirs');
    const { result } = await run(await planUpload(sftp, path.join(localDir, 'race.txt'), '/home'));
    expect(result).toMatchObject({ ok: false, cancelled: false });
    expect(!result.ok && result.reason).toMatch(/appeared on the server/);
    expect(await fs.readFile(remote('race.txt'), 'utf8')).toBe('theirs');
    expect(await parts(remote())).toEqual([]);
  });

  it('asks before replacing a local file, and keeps it when the answer is no', async () => {
    await fs.writeFile(remote('doc.txt'), 'server');
    await fs.writeFile(path.join(localDir, 'doc.txt'), 'local');
    const done: TransferResult[] = [];
    const t = new Transfers({ progress: () => undefined, done: (_o, _id, _b, r) => done.push(r) });
    const first = t.offer(1, 's', await planDownload(sftp, '/home/doc.txt', localDir));
    if (first.kind !== 'conflict') throw new Error(first.kind);
    expect(first.where).toBe('local');
    expect(t.resolve(1, first.planId, false)).toEqual({ kind: 'cancelled' });
    expect(await fs.readFile(path.join(localDir, 'doc.txt'), 'utf8')).toBe('local');

    const second = t.offer(1, 's', await planDownload(sftp, '/home/doc.txt', localDir));
    if (second.kind !== 'conflict') throw new Error(second.kind);
    t.resolve(1, second.planId, true);
    await waitFor(() => done.length === 1);
    expect(await fs.readFile(path.join(localDir, 'doc.txt'), 'utf8')).toBe('server');
    expect(await parts(localDir)).toEqual([]);
  });
});

describe('cancel, duplicates and connection loss', () => {
  it('refuses a second transfer to the same destination while one is running', async () => {
    lab.hooks.writeDelayMs = 20;
    await fs.writeFile(path.join(localDir, 'dup.bin'), randomBytes(1024 * 1024));
    const done: TransferResult[] = [];
    const t = new Transfers({ progress: () => undefined, done: (_o, _id, _b, r) => done.push(r) });
    const a = t.offer(1, 's', await planUpload(sftp, path.join(localDir, 'dup.bin'), '/home'));
    const b = t.offer(1, 's', await planUpload(sftp, path.join(localDir, 'dup.bin'), '/home'));
    expect(a.kind).toBe('started');
    expect(b).toMatchObject({ kind: 'error', reason: '“dup.bin” is already being transferred' });
    // The same remote path through another tab's connection names a file on that tab's server.
    const c = t.offer(1, 's2', await planUpload(sftp, path.join(localDir, 'dup.bin'), '/home'));
    expect(c.kind).toBe('started');
    await waitFor(() => done.length === 2);
    // Here both tabs reach one server: the first rename wins and the other never overwrites it.
    expect(done.filter((r) => r.ok)).toHaveLength(1);
  });

  it('a cancel while the temporary file is being created still removes it', async () => {
    await fs.writeFile(path.join(localDir, 'early.bin'), randomBytes(1024));
    const done: TransferResult[] = [];
    const t = new Transfers({ progress: () => undefined, done: (_o, _id, _b, r) => done.push(r) });
    const start = t.offer(1, 's', await planUpload(sftp, path.join(localDir, 'early.bin'), '/home'));
    if (start.kind !== 'started') throw new Error(start.kind);
    // The cancel arrives after the OPEN was sent; the server still creates the file.
    lab.hooks.onOpen = () => t.cancel(1, start.transfer.id);
    await waitFor(() => done.length === 1);
    expect(done[0]).toEqual({ ok: false, cancelled: true, reason: 'Cancelled', leftover: undefined });
    expect(await parts(remote())).toEqual([]);
  });

  it('closing the tab does not hang when the server never answers the open', async () => {
    await fs.writeFile(path.join(localDir, 'stuck.bin'), randomBytes(1024));
    const done: TransferResult[] = [];
    const t = new Transfers({ progress: () => undefined, done: (_o, _id, _b, r) => done.push(r) });
    lab.hooks.onOpen = () => 'hang'; // e.g. a home folder on a stuck network mount
    t.offer(1, 's', await planUpload(sftp, path.join(localDir, 'stuck.bin'), '/home'));
    await new Promise((r) => setTimeout(r, 100));
    const started = Date.now();
    await t.closeSession(1, 's', 'Cancelled because the tab was closed');
    expect(Date.now() - started).toBeLessThan(SFTP_LIMITS.cleanupMs + 1500);
    // The server answered the cleanup (no such file), so nothing is reported as left behind.
    expect(done).toEqual([{ ok: false, cancelled: false, reason: 'Cancelled because the tab was closed', leftover: undefined }]);
  }, 10_000);

  it('cancelling a download whose open is never answered still finishes', async () => {
    await fs.writeFile(remote('silent.bin'), randomBytes(1024));
    const done: TransferResult[] = [];
    const t = new Transfers({ progress: () => undefined, done: (_o, _id, _b, r) => done.push(r) });
    lab.hooks.onOpen = () => 'hang';
    const start = t.offer(1, 's', await planDownload(sftp, '/home/silent.bin', localDir));
    if (start.kind !== 'started') throw new Error(start.kind);
    await new Promise((r) => setTimeout(r, 100));
    t.cancel(1, start.transfer.id);
    await waitFor(() => done.length === 1, SFTP_LIMITS.cleanupMs + 1500);
    expect(done[0]).toEqual({ ok: false, cancelled: true, reason: 'Cancelled', leftover: undefined });
    expect(await fs.readdir(localDir)).toEqual([]);
  });

  it('cancels mid-transfer, removes the temporary file and leaves no target', async () => {
    lab.hooks.writeDelayMs = 5;
    await fs.writeFile(path.join(localDir, 'big.bin'), randomBytes(8 * 1024 * 1024));
    const events: { progress: number[]; done?: TransferResult } = { progress: [] };
    const t = new Transfers({ progress: (_o, _id, b) => events.progress.push(b), done: (_o, _id, _b, r) => (events.done = r) });
    const start = t.offer(1, 's', await planUpload(sftp, path.join(localDir, 'big.bin'), '/home'));
    if (start.kind !== 'started') throw new Error(start.kind);
    await waitFor(() => events.progress.length > 0);
    t.cancel(2, start.transfer.id); // not the owner: ignored
    t.cancel(1, start.transfer.id);
    await waitFor(() => !!events.done);
    expect(events.done).toEqual({ ok: false, cancelled: true, reason: 'Cancelled', leftover: undefined });
    expect(t.count()).toBe(0);
    expect(await parts(remote())).toEqual([]);
    expect(fsSync.existsSync(remote('big.bin'))).toBe(false);
  });

  it('closing the tab cancels its transfers and waits for the cleanup', async () => {
    lab.hooks.writeDelayMs = 5;
    await fs.writeFile(path.join(localDir, 'tab.bin'), randomBytes(4 * 1024 * 1024));
    const done: TransferResult[] = [];
    const t = new Transfers({ progress: () => undefined, done: (_o, _id, _b, r) => done.push(r) });
    t.offer(1, 's', await planUpload(sftp, path.join(localDir, 'tab.bin'), '/home'));
    await waitFor(() => lab.maxInFlight > 0);
    await t.closeSession(1, 'other-session', 'x'); // different session: untouched
    expect(t.count()).toBe(1);
    await t.closeSession(1, 's', 'Cancelled because the tab was closed');
    expect(done).toEqual([{ ok: false, cancelled: false, reason: 'Cancelled because the tab was closed', leftover: undefined }]);
    expect(await parts(remote())).toEqual([]);
  });

  it('reports the temporary file left on the server when the connection drops', async () => {
    await fs.writeFile(path.join(localDir, 'drop.bin'), randomBytes(4 * 1024 * 1024));
    lab.hooks.onWrite = (total, conn) => {
      if (total > 512 * 1024) conn.end();
    };
    const { result } = await run(await planUpload(sftp, path.join(localDir, 'drop.bin'), '/home'));
    expect(result).toMatchObject({ ok: false, reason: 'Connection closed', leftover: { where: 'remote' } });
    const left = !result.ok && result.leftover!.path;
    expect(left).toMatch(/^\/home\/\.drop\.bin\.[0-9a-f]{8}\.simpul-part$/);
    expect(await parts(remote())).toEqual([path.posix.basename(left as string)]);
    expect(fsSync.existsSync(remote('drop.bin'))).toBe(false);
  });

  it('reports a server temp file it could not delete even while connected', async () => {
    lab.hooks.writeDelayMs = 5;
    lab.hooks.denyRemove = true;
    await fs.writeFile(path.join(localDir, 'stuck.bin'), randomBytes(2 * 1024 * 1024));
    const abort = new AbortController();
    lab.hooks.onWrite = () => abort.abort();
    const { result } = await run(await planUpload(sftp, path.join(localDir, 'stuck.bin'), '/home'), false, abort.signal);
    expect(result).toMatchObject({ ok: false, cancelled: true, leftover: { where: 'remote' } });
  });

  it('removes the local temporary file when a download loses its connection', async () => {
    await fs.writeFile(remote('dl.bin'), randomBytes(4 * 1024 * 1024));
    let reads = 0;
    const origRead = sftp.read.bind(sftp);
    sftp.read = ((...args: Parameters<SFTPWrapper['read']>) => {
      if (++reads === 40) client.end();
      return origRead(...args);
    }) as SFTPWrapper['read'];
    const { result } = await run(await planDownload(sftp, '/home/dl.bin', localDir));
    expect(result).toMatchObject({ ok: false, reason: 'Connection closed', leftover: undefined });
    expect(await fs.readdir(localDir)).toEqual([]);
  });

  it('throttles progress to about ten events a second', async () => {
    lab.hooks.writeDelayMs = 1;
    await fs.writeFile(path.join(localDir, 'p.bin'), randomBytes(6 * 1024 * 1024));
    const progress: number[] = [];
    let finished = 0;
    const t = new Transfers({ progress: () => progress.push(Date.now()), done: () => (finished = Date.now()) });
    const started = Date.now();
    t.offer(1, 's', await planUpload(sftp, path.join(localDir, 'p.bin'), '/home'));
    await waitFor(() => finished > 0, 20_000);
    expect(progress.length).toBeLessThanOrEqual(Math.ceil((finished - started) / SFTP_LIMITS.progressMs) + 1);
  });
});

async function waitFor(cond: () => boolean, ms = 10_000) {
  const end = Date.now() + ms;
  while (!cond()) {
    if (Date.now() > end) throw new Error('timed out waiting');
    await new Promise((r) => setTimeout(r, 10));
  }
}

