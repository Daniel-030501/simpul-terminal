// Real SSH handshakes against an in-process ssh2 server on 127.0.0.1. Host and user keys are
// generated per run; nothing secret is stored in the repo.
import fs from 'node:fs/promises';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { Server, utils, type Connection, type ParsedKey } from 'ssh2';
import type { SessionStatus, SshPrompt } from '../src/shared/ipc';
import { SshTransport, type SshDeps, type SshTarget } from '../src/main/ssh';
import { canonicalEndpoint, fingerprint, trustFile, TrustStore } from '../src/main/trust';

const PASSWORD = 'correct horse';
const PASSPHRASE = 'key passphrase';
const userKey = utils.generateKeyPairSync('ed25519', { passphrase: PASSPHRASE, cipher: 'aes256-ctr', rounds: 16 });
const userPublic = utils.parseKey(userKey.public) as ParsedKey;
const hostA = utils.generateKeyPairSync('ed25519');
const hostB = utils.generateKeyPairSync('ed25519');
const blob = (pub: string) => Buffer.from(pub.split(' ')[1]!, 'base64');

interface Lab {
  port: number;
  events: string[];
  windows: Array<{ cols: number; rows: number }>;
  conns: Connection[];
  close(): Promise<void>;
}

function startServer(hostKey: string, port = 0, bind = '127.0.0.1'): Promise<Lab> {
  const events: string[] = [];
  const windows: Lab['windows'] = [];
  const conns: Connection[] = [];
  const server = new Server({ hostKeys: [hostKey] }, (client) => {
    conns.push(client);
    client.on('error', () => undefined);
    client.on('authentication', (ctx) => {
      events.push(`auth:${ctx.method}`);
      if (ctx.username !== 'admin') return ctx.reject();
      if (ctx.method === 'password') return ctx.password === PASSWORD ? ctx.accept() : ctx.reject(['password', 'publickey']);
      if (ctx.method === 'publickey') {
        if (!ctx.key.data.equals(userPublic.getPublicSSH())) return ctx.reject();
        if (!ctx.signature) return ctx.accept(); // key probe
        return userPublic.verify(ctx.blob!, ctx.signature, ctx.hashAlgo) ? ctx.accept() : ctx.reject();
      }
      ctx.reject(['password', 'publickey']);
    });
    client.on('ready', () => {
      events.push('ready');
      client.on('session', (accept) => {
        const session = accept();
        session.on('pty', (ok, _no, info) => {
          windows.push({ cols: info.cols, rows: info.rows });
          ok?.();
        });
        session.on('window-change', (ok, _no, info) => {
          windows.push({ cols: info.cols, rows: info.rows });
          ok?.();
        });
        session.on('shell', (ok) => {
          const stream = ok();
          stream.write('welcome é\r\n');
          stream.on('data', (d: Buffer) => {
            if (d.toString() === 'exit\r') {
              stream.exit(7);
              stream.end();
            } else stream.write(d);
          });
        });
      });
    });
  });
  return new Promise((resolve) => {
    server.listen(port, bind, () => {
      resolve({
        port: (server.address() as net.AddressInfo).port,
        events,
        windows,
        conns,
        close: () =>
          new Promise((r) => {
            for (const c of conns) c.end();
            server.close(() => r());
          }),
      });
    });
  });
}

let dir: string;
let lab: Lab | undefined;
let keyFile: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'simpul-ssh-'));
  keyFile = path.join(dir, 'id_test');
  await fs.writeFile(keyFile, userKey.private);
});
afterEach(async () => {
  await lab?.close();
  lab = undefined;
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

type Answers = { hostkey?: boolean[]; password?: (string | null)[]; passphrase?: (string | null)[] };

/** Runs one transport and records prompts, statuses, output and the exit. */
function run(target: Partial<SshTarget>, trust: TrustStore, answers: Answers, events: string[] = [], extra: Partial<SshDeps> = {}) {
  const prompts: SshPrompt[] = [];
  const statuses: SessionStatus[] = [];
  let output = '';
  let exited = false;
  const queue = { hostkey: [...(answers.hostkey ?? [])], password: [...(answers.password ?? [])], passphrase: [...(answers.passphrase ?? [])] };
  const signals: AbortSignal[] = [];
  const deps: SshDeps = {
    trust,
    readKey: (p) => fs.readFile(p),
    ask: async (prompt, signal) => {
      prompts.push(prompt);
      signals.push(signal);
      events.push(`prompt:${prompt.kind}`);
      const next = queue[prompt.kind].shift();
      if (next === undefined) return new Promise(() => undefined); // never answered
      return next as never;
    },
    timeoutMs: 5000,
    ...extra,
  };
  const t = new SshTransport({ host: '127.0.0.1', port: lab?.port ?? 1, username: 'admin', auth: 'password', ...target }, 80, 24, deps);
  t.onStatus((s) => statuses.push(s));
  t.onData((d) => (output += d));
  t.onExit(() => (exited = true));
  const until = async (pred: () => boolean, ms = 8000) => {
    const t0 = Date.now();
    while (!pred()) {
      if (Date.now() - t0 > ms) throw new Error(`timeout; statuses=${JSON.stringify(statuses)} prompts=${JSON.stringify(prompts.map((p) => p.kind))}`);
      await new Promise((r) => setTimeout(r, 20));
    }
  };
  const last = () => statuses.at(-1);
  return { t, prompts, statuses, signals, last, until, output: () => output, exited: () => exited };
}

const store = () => new TrustStore(trustFile(path.join(dir, 'host-trust.json')));

describe('SSH host key verification happens before authentication', () => {
  it('first use: shows the SHA256 fingerprint, trusts on accept, then asks for the password', async () => {
    lab = await startServer(hostA.private);
    const trust = store();
    const r = run({}, trust, { hostkey: [true], password: [PASSWORD] }, lab.events);
    await r.until(() => r.last()?.kind === 'connected');
    expect(r.prompts[0]).toEqual({ kind: 'hostkey', host: '127.0.0.1', port: lab.port, keyType: 'ssh-ed25519', fingerprint: fingerprint(blob(hostA.public)) });
    // The host key question came before any authentication reached the server.
    expect(lab.events.indexOf('prompt:hostkey')).toBeLessThan(lab.events.findIndex((e) => e.startsWith('auth:')));
    expect(r.prompts.map((p) => p.kind)).toEqual(['hostkey', 'password']);
    expect(await trust.check(canonicalEndpoint('127.0.0.1', lab.port), blob(hostA.public))).toEqual({ kind: 'match' });
    await r.until(() => r.output().includes('welcome é'));
    r.t.write('ping-123');
    await r.until(() => r.output().includes('ping-123'));
    r.t.kill();
  });

  it('first use: reject cancels before any authentication and saves nothing', async () => {
    lab = await startServer(hostA.private);
    const trust = store();
    const r = run({}, trust, { hostkey: [false], password: [PASSWORD] }, lab.events);
    await expect(r.t.sftp()).rejects.toThrow('not connected'); // SFTP only rides a verified, signed-in connection
    await r.until(() => r.exited());
    await expect(r.t.sftp()).rejects.toThrow('not connected');
    expect(r.last()).toEqual({ kind: 'failed', reason: 'Host key not trusted' });
    expect(r.prompts.map((p) => p.kind)).toEqual(['hostkey']);
    expect(lab.events.filter((e) => e.startsWith('auth:'))).toEqual([]);
    expect(await trust.check(canonicalEndpoint('127.0.0.1', lab.port), blob(hostA.public))).toEqual({ kind: 'unknown' });
  });

  it('the same key is accepted after a restart without asking', async () => {
    lab = await startServer(hostA.private);
    await store().add(canonicalEndpoint('127.0.0.1', lab.port), blob(hostA.public));
    const r = run({}, store(), { password: [PASSWORD] }, lab.events);
    await r.until(() => r.last()?.kind === 'connected');
    expect(r.prompts.map((p) => p.kind)).toEqual(['password']);
    r.t.kill();
  });

  it('a different key trusted in another tab while the prompt was open is not replaced', async () => {
    lab = await startServer(hostB.private);
    const ep = canonicalEndpoint('127.0.0.1', lab.port);
    const trust = store();
    const r = run({}, trust, {}, lab.events, {
      // Two tabs to a new host: the other tab's Trust (key A) lands before this one's (key B).
      ask: async (prompt) => {
        if (prompt.kind !== 'hostkey') return new Promise(() => undefined);
        await trust.add(ep, blob(hostA.public));
        return true as never;
      },
    });
    await r.until(() => r.exited());
    const s = r.last();
    expect(s?.kind === 'failed' && s.hostKey).toMatchObject({ expected: fingerprint(blob(hostA.public)), actual: fingerprint(blob(hostB.public)) });
    expect(lab.events.filter((e) => e.startsWith('auth:'))).toEqual([]);
    expect(await trust.check(ep, blob(hostA.public))).toEqual({ kind: 'match' });
  });

  it('a changed key is blocked before authentication, with both fingerprints, until reset', async () => {
    lab = await startServer(hostB.private);
    const ep = canonicalEndpoint('127.0.0.1', lab.port);
    const trust = store();
    await trust.add(ep, blob(hostA.public));

    const blocked = run({}, trust, { hostkey: [true], password: [PASSWORD] }, lab.events);
    await blocked.until(() => blocked.exited());
    const s = blocked.last();
    expect(s?.kind === 'failed' && s.hostKey).toEqual({
      host: '127.0.0.1',
      port: lab.port,
      keyType: 'ssh-ed25519',
      expected: fingerprint(blob(hostA.public)),
      actual: fingerprint(blob(hostB.public)),
    });
    expect(blocked.prompts).toEqual([]);
    expect(lab.events.filter((e) => e.startsWith('auth:'))).toEqual([]);
    // Reconnecting without a reset stays blocked.
    const again = run({}, trust, { hostkey: [true], password: [PASSWORD] }, lab.events);
    await again.until(() => again.exited());
    expect(again.last()?.kind).toBe('failed');
    expect(lab.events.filter((e) => e.startsWith('auth:'))).toEqual([]);

    // Explicit reset, then a new connection asks to trust the new key.
    await trust.forget(ep);
    const fresh = run({}, trust, { hostkey: [true], password: [PASSWORD] }, lab.events);
    await fresh.until(() => fresh.last()?.kind === 'connected');
    expect(fresh.prompts.map((p) => p.kind)).toEqual(['hostkey', 'password']);
    expect(fresh.prompts[0]).toMatchObject({ fingerprint: fingerprint(blob(hostB.public)) });
    fresh.t.kill();
  });

  it('an unreadable trust file blocks SSH (fails closed) and is not overwritten', async () => {
    lab = await startServer(hostA.private);
    const file = path.join(dir, 'host-trust.json');
    await fs.writeFile(file, '{ broken');
    const r = run({}, new TrustStore(trustFile(file)), { hostkey: [true], password: [PASSWORD] }, lab.events);
    await r.until(() => r.exited());
    expect(r.last()).toMatchObject({ kind: 'failed', trustStoreBroken: true });
    expect(r.prompts).toEqual([]);
    expect(lab.events.filter((e) => e.startsWith('auth:'))).toEqual([]);
    expect(await fs.readFile(file, 'utf8')).toBe('{ broken');
  });
});

describe('SSH authentication', () => {
  it('private key with passphrase: retries a wrong passphrase, then signs in', async () => {
    lab = await startServer(hostA.private);
    const r = run({ auth: 'key', keyPath: keyFile }, store(), { hostkey: [true], passphrase: ['wrong', PASSPHRASE] }, lab.events);
    await r.until(() => r.last()?.kind === 'connected');
    expect(r.prompts.map((p) => [p.kind, 'retry' in p ? p.retry : undefined])).toEqual([
      ['hostkey', undefined],
      ['passphrase', false],
      ['passphrase', true],
    ]);
    expect(lab.events).toContain('auth:publickey');
    r.t.kill();
  });

  it('wrong password three times fails with a clean message that contains no secret', async () => {
    lab = await startServer(hostA.private);
    const r = run({}, store(), { hostkey: [true], password: ['bad-1', 'bad-2', 'bad-3'] }, lab.events);
    await r.until(() => r.exited());
    expect(r.prompts.map((p) => p.kind)).toEqual(['hostkey', 'password', 'password', 'password']);
    expect(r.prompts.slice(1).map((p) => p.kind === 'password' && p.retry)).toEqual([false, true, true]);
    expect(r.last()).toEqual({ kind: 'failed', reason: 'Authentication failed' });
    expect(JSON.stringify(r.statuses)).not.toMatch(/bad-\d/);
  });

  it('cancelling the password prompt fails as cancelled', async () => {
    lab = await startServer(hostA.private);
    const r = run({}, store(), { hostkey: [true], password: [null] }, lab.events);
    await r.until(() => r.exited());
    expect(r.last()).toEqual({ kind: 'failed', reason: 'Sign-in cancelled' });
  });

  it('a missing key file fails without asking for a passphrase', async () => {
    lab = await startServer(hostA.private);
    const r = run({ auth: 'key', keyPath: path.join(dir, 'missing') }, store(), { hostkey: [true] }, lab.events);
    await r.until(() => r.exited());
    expect(r.last()).toEqual({ kind: 'failed', reason: 'Cannot read the private key file (ENOENT)' });
    expect(r.prompts.map((p) => p.kind)).toEqual(['hostkey']);
  });
});

describe('SSH lifecycle', () => {
  it('connects to a bracketed IPv6 literal and trusts it as [::1]:port', async () => {
    lab = await startServer(hostA.private, 0, '::1');
    const trust = store();
    const r = run({ host: '[::1]' }, trust, { hostkey: [true], password: [PASSWORD] });
    await r.until(() => r.last()?.kind === 'connected');
    expect(await trust.check(`[::1]:${lab.port}`, blob(hostA.public))).toEqual({ kind: 'match' });
    r.t.kill();
  });

  it('a re-key keeps the session without asking again, even after the saved key was forgotten', async () => {
    lab = await startServer(hostA.private);
    const trust = store();
    const r = run({}, trust, { hostkey: [true], password: [PASSWORD] });
    await r.until(() => r.last()?.kind === 'connected');
    await trust.forget(canonicalEndpoint('127.0.0.1', lab.port));
    // The server starts a new key exchange; the client verifier runs again.
    await new Promise<void>((res) => lab!.conns[0]!.rekey(res));
    r.t.write('after-rekey');
    await r.until(() => r.output().includes('after-rekey'));
    expect(r.prompts.map((p) => p.kind)).toEqual(['hostkey', 'password']);
    expect(r.last()?.kind).toBe('connected');
    r.t.kill();
  });

  it('resize reaches the server and the shell exit is reported once', async () => {
    lab = await startServer(hostA.private);
    const r = run({}, store(), { hostkey: [true], password: [PASSWORD] }, lab.events);
    await r.until(() => r.last()?.kind === 'connected');
    r.t.resize(132, 40);
    await r.until(() => lab!.windows.some((w) => w.cols === 132 && w.rows === 40));
    expect(lab.windows[0]).toEqual({ cols: 80, rows: 24 });
    r.t.write('exit\r');
    await r.until(() => r.exited());
    expect(r.last()).toEqual({ kind: 'disconnected', reason: 'Session ended (exit 7)' });
    expect(r.statuses.filter((s) => s.kind === 'disconnected' || s.kind === 'failed')).toHaveLength(1);
    // Writes and resizes after the end are harmless no-ops.
    r.t.write('x');
    r.t.resize(10, 10);
  });

  it('a server-side drop is reported as disconnected and releases the timer', async () => {
    lab = await startServer(hostA.private);
    const r = run({}, store(), { hostkey: [true], password: [PASSWORD] }, lab.events);
    await r.until(() => r.last()?.kind === 'connected');
    for (const c of lab.conns) c.end();
    await r.until(() => r.exited());
    expect(r.last()?.kind).toBe('disconnected');
    expect((r.t as unknown as { timer?: unknown }).timer).toBeUndefined();
  });

  it('a reset connection after sign-in is a disconnect (Reconnect), not a failed connect', async () => {
    lab = await startServer(hostA.private);
    const r = run({}, store(), { hostkey: [true], password: [PASSWORD] }, lab.events);
    await r.until(() => r.last()?.kind === 'connected');
    // oxlint-disable-next-line no-underscore-dangle -- ssh2 keeps the server socket private; a reset needs it
    (lab.conns[0] as unknown as { _sock: import('node:net').Socket })._sock.resetAndDestroy();
    await r.until(() => r.exited());
    expect(r.last()).toEqual({ kind: 'disconnected', reason: 'Connection lost' });
  });

  it('closing the tab while the host key prompt is open aborts it and emits nothing more', async () => {
    lab = await startServer(hostA.private);
    const r = run({}, store(), {}, lab.events); // host key prompt never answered
    await r.until(() => r.prompts.length === 1);
    const before = r.statuses.length;
    r.t.kill();
    expect(r.signals[0]!.aborted).toBe(true);
    await new Promise((res) => setTimeout(res, 300));
    expect(r.statuses.length).toBe(before);
    expect(r.exited()).toBe(false);
    expect(lab.events.filter((e) => e.startsWith('auth:'))).toEqual([]);
  });

  it('times out when the server never speaks; time spent in prompts is not counted', async () => {
    const silent = net.createServer(() => undefined);
    await new Promise<void>((res) => silent.listen(0, '127.0.0.1', res));
    const port = (silent.address() as net.AddressInfo).port;
    const r = run({ port }, store(), {}, [], { timeoutMs: 300 });
    await r.until(() => r.exited(), 3000);
    expect(r.last()).toEqual({ kind: 'failed', reason: 'Connection timed out' });
    silent.close();
  });

  it('reports a refused connection', async () => {
    const probe = net.createServer();
    await new Promise<void>((res) => probe.listen(0, '127.0.0.1', res));
    const port = (probe.address() as net.AddressInfo).port;
    await new Promise((res) => probe.close(res));
    const r = run({ port }, store(), {});
    await r.until(() => r.exited());
    expect(r.last()).toEqual({ kind: 'failed', reason: 'Connection refused' });
  });

  it('two sessions to the same server keep input and output apart', async () => {
    lab = await startServer(hostA.private);
    const trust = store();
    const a = run({}, trust, { hostkey: [true], password: [PASSWORD] });
    await a.until(() => a.last()?.kind === 'connected');
    const b = run({}, trust, { password: [PASSWORD] });
    await b.until(() => b.last()?.kind === 'connected');
    a.t.write('only-a');
    b.t.write('only-b');
    await a.until(() => a.output().includes('only-a'));
    await b.until(() => b.output().includes('only-b'));
    expect(a.output()).not.toContain('only-b');
    expect(b.output()).not.toContain('only-a');
    a.t.kill();
    b.t.kill();
  });
});
