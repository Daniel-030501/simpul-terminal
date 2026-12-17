// Interactive SSH transport on ssh2. Order of trust: the host key is verified (or explicitly
// accepted by the user) during key exchange; only then does the auth handler ask for a password
// or passphrase. Secrets live in memory only until the connection is ready or fails.
import { Client, utils, type ClientChannel, type ParsedKey, type SFTPWrapper } from 'ssh2';
import type { SessionStatus, SshPrompt } from '../shared/ipc';
import type { PromptAnswer } from './prompts';
import type { Disposable, Transport } from './sessions';
import { StoreError } from './jsonStore';
import { canonicalEndpoint, fingerprint, keyType, type TrustEntry, type TrustStore } from './trust';
import { normalizeHost } from '../shared/profile';

export interface SshTarget {
  host: string;
  port: number;
  username: string;
  auth: 'password' | 'key';
  keyPath?: string;
}

export interface SshDeps {
  trust: TrustStore;
  ask<P extends SshPrompt>(prompt: P, signal: AbortSignal): Promise<PromptAnswer<P> | null>;
  readKey(path: string): Promise<Buffer>;
  /** Network connect + handshake budget; time spent waiting for the user is not counted. */
  timeoutMs?: number;
}

const MAX_PASSWORD_TRIES = 3;
const MAX_PASSPHRASE_TRIES = 3;

const MAX_REASON_CHARS = 300;

/**
 * Removes typed secrets and any PEM block from text that may reach the UI or a log. The text can
 * come from the server (a DISCONNECT description, possibly before its host key is checked) and is
 * written into the terminal, so control characters are dropped and the length is capped.
 */
export function redact(text: string, secrets: readonly string[]): string {
  let out = text.replace(/-----BEGIN [^-]+-----[\s\S]*?-----END [^-]+-----/g, '[redacted key]');
  for (const s of secrets) if (s) out = out.split(s).join('***');
  const chars = [...out.replace(/\p{Cc}+/gu, ' ').trim()];
  return chars.length > MAX_REASON_CHARS ? `${chars.slice(0, MAX_REASON_CHARS).join('')}…` : chars.join('');
}

type Listener<T> = (value: T) => void;

class Emitter<T> {
  private listeners = new Set<Listener<T>>();
  on(cb: Listener<T>): Disposable {
    this.listeners.add(cb);
    return { dispose: () => this.listeners.delete(cb) };
  }
  emit(value: T) {
    for (const cb of this.listeners) cb(value);
  }
  clear() {
    this.listeners.clear();
  }
}

export class SshTransport implements Transport {
  private readonly client = new Client();
  private readonly abort = new AbortController();
  private readonly data = new Emitter<string>();
  private readonly exit = new Emitter<{ exitCode: number }>();
  private readonly status = new Emitter<SessionStatus>();
  private stream: ClientChannel | undefined;
  private connected = false;
  private ended = false;
  private timer: ReturnType<typeof setTimeout> | undefined;
  private secrets: string[] = [];
  private authTries = 0;
  private authFailReason: string | undefined;
  private exitCode: number | undefined;
  private verifiedKey: Buffer | undefined;
  private sftpChannel: Promise<SFTPWrapper> | undefined;

  constructor(
    private readonly target: SshTarget,
    private cols: number,
    private rows: number,
    private readonly deps: SshDeps,
  ) {
    // Start after the ssh:open reply has been sent (it is sent from a microtask), so the renderer
    // knows the session id before the first status event; a microtask here would race it.
    setImmediate(() => this.start());
  }

  onData(cb: Listener<string>) {
    return this.data.on(cb);
  }
  onExit(cb: Listener<{ exitCode: number }>) {
    return this.exit.on(cb);
  }
  onStatus(cb: Listener<SessionStatus>) {
    return this.status.on(cb);
  }

  write(data: string) {
    if (this.connected) this.stream?.write(data);
  }

  resize(cols: number, rows: number) {
    this.cols = cols;
    this.rows = rows;
    this.stream?.setWindow(rows, cols, 0, 0);
  }

  pause() {
    this.stream?.pause();
  }

  resume() {
    this.stream?.resume();
  }

  /** One SFTP channel per connection, opened on first use over the already verified connection. */
  sftp(): Promise<SFTPWrapper> {
    if (!this.connected) return Promise.reject(new Error('not connected'));
    this.sftpChannel ??= new Promise<SFTPWrapper>((resolve, reject) => {
      this.client.sftp((err, sftp) => {
        if (err) {
          this.sftpChannel = undefined;
          return reject(err);
        }
        sftp.on('error', () => undefined);
        sftp.on('close', () => {
          this.sftpChannel = undefined;
        });
        resolve(sftp);
      });
    });
    return this.sftpChannel;
  }

  get isConnected() {
    return this.connected;
  }

  /** User closed the tab or cancelled: tear down silently (the registry already stopped listening). */
  kill() {
    if (this.ended) return;
    this.ended = true;
    this.cleanup();
  }

  private start() {
    if (this.ended) return;
    const { host, port, username } = this.target;
    let endpoint: string;
    try {
      endpoint = canonicalEndpoint(host, port);
    } catch {
      return this.end({ kind: 'failed', reason: 'Invalid host or port' });
    }
    // Connect to the canonical host: "[::1]" is valid input but not a resolvable name.
    const connectHost = normalizeHost(host)!;
    this.status.emit({ kind: 'connecting' });
    this.client.on('ready', () => this.onReady());
    // Once signed in, losing the connection (e.g. a TCP reset) is a disconnect, not a failed connect.
    this.client.on('error', (err) => this.end({ kind: this.connected ? 'disconnected' : 'failed', reason: this.describe(err) }));
    this.client.on('close', () =>
      this.end(this.connected ? { kind: 'disconnected', reason: 'Connection closed' } : { kind: 'failed', reason: 'Connection closed' }),
    );
    this.arm();
    this.client.connect({
      host: connectHost,
      port,
      username,
      readyTimeout: 0, // replaced by arm()/disarm(), which pause while the user is answering
      keepaliveInterval: 15_000,
      keepaliveCountMax: 3,
      hostVerifier: (blob: Buffer, verify: (ok: boolean) => void) => {
        // ssh2 calls this on every key exchange. On a re-key the server must keep the key verified at
        // connect (as OpenSSH requires); the trust file and the user are not asked again.
        if (this.verifiedKey) {
          const same = this.verifiedKey.equals(blob);
          if (!same) this.end({ kind: 'failed', reason: 'Host key changed during the session' });
          return verify(same);
        }
        this.verifyHost(endpoint, blob).then(
          (ok) => {
            if (ok) this.verifiedKey = Buffer.from(blob);
            verify(ok);
          },
          () => verify(false),
        );
      },
      authHandler: (methodsLeft, _partial, next) => {
        // @types/ssh2 omits `false` ("stop trying"), which ssh2 1.17 accepts (client.js nextAuth === false).
        const done = next as (attempt: false | AuthAttempt) => void;
        this.nextAuth(methodsLeft).then(done, () => done(false));
      },
    });
  }

  private async verifyHost(endpoint: string, blob: Buffer): Promise<boolean> {
    const { host, port } = this.target;
    const fp = fingerprint(blob);
    const type = keyType(blob);
    let check;
    try {
      check = await this.deps.trust.check(endpoint, blob);
    } catch (err) {
      // Fail closed: an unreadable trust file must not make every host look new.
      const path = err instanceof StoreError ? err.path : 'trusted host keys file';
      this.end({ kind: 'failed', reason: `Trusted host keys cannot be read (${path}). SSH is blocked until the file is reset.`, trustStoreBroken: true });
      return false;
    }
    const changed = (saved: TrustEntry) => {
      this.end({ kind: 'failed', reason: 'Host key changed', hostKey: { host, port, keyType: type, expected: saved.fingerprint, actual: fp } });
      return false;
    };
    if (check.kind === 'match') return !this.ended;
    if (check.kind === 'mismatch') return changed(check.entry);
    const accepted = await this.prompt({ kind: 'hostkey', host, port, keyType: type, fingerprint: fp });
    if (this.ended) return false;
    if (accepted !== true) {
      this.end({ kind: 'failed', reason: 'Host key not trusted' });
      return false;
    }
    let saved;
    try {
      saved = await this.deps.trust.add(endpoint, blob);
    } catch {
      this.end({ kind: 'failed', reason: 'Could not save the trusted host key' });
      return false;
    }
    // Another tab to this endpoint trusted a different key while this prompt was open.
    if (saved.kind === 'mismatch') return changed(saved.entry);
    return !this.ended;
  }

  private async nextAuth(methodsLeft: string[] | null): Promise<false | AuthAttempt> {
    const { auth, username, host } = this.target;
    const method = auth === 'password' ? 'password' : 'publickey';
    if (this.ended) return false;
    if (methodsLeft && !methodsLeft.includes(method)) {
      this.authFailReason ??= `The server does not accept ${auth === 'password' ? 'password' : 'private key'} sign-in`;
      return false;
    }
    if (auth === 'password') {
      if (this.authTries >= MAX_PASSWORD_TRIES) return false;
      const password = await this.prompt({ kind: 'password', user: username, host, retry: this.authTries > 0 });
      this.authTries++;
      if (password === null || this.ended) {
        this.authFailReason = 'Sign-in cancelled';
        return false;
      }
      this.secrets.push(password);
      return { type: 'password', username, password };
    }
    // A rejected key will be rejected again: offer it once.
    if (this.authTries++ > 0) return false;
    const key = await this.loadKey();
    if (!key || this.ended) return false;
    return { type: 'publickey', username, key };
  }

  private async loadKey(): Promise<ParsedKey | undefined> {
    const keyPath = this.target.keyPath ?? '';
    let raw: Buffer;
    try {
      raw = await this.deps.readKey(keyPath);
    } catch (err) {
      this.authFailReason = `Cannot read the private key file (${(err as NodeJS.ErrnoException).code ?? 'error'})`;
      return undefined;
    }
    try {
      let parsed = utils.parseKey(raw);
      for (let tries = 0; parsed instanceof Error && /passphrase/i.test(parsed.message); tries++) {
        if (tries >= MAX_PASSPHRASE_TRIES) {
          this.authFailReason = 'Wrong passphrase for the private key';
          return undefined;
        }
        const passphrase = await this.prompt({ kind: 'passphrase', keyPath, retry: tries > 0 });
        if (passphrase === null || this.ended) {
          this.authFailReason = 'Sign-in cancelled';
          return undefined;
        }
        this.secrets.push(passphrase);
        parsed = utils.parseKey(raw, passphrase);
      }
      const key = Array.isArray(parsed) ? parsed[0] : parsed;
      if (!key || key instanceof Error || !key.isPrivateKey()) {
        this.authFailReason = 'The file is not a supported private key';
        return undefined;
      }
      return key;
    } finally {
      raw.fill(0);
    }
  }

  private onReady() {
    if (this.ended) return;
    this.disarm();
    this.dropSecrets();
    this.client.shell({ term: 'xterm-256color', cols: this.cols, rows: this.rows }, (err, stream) => {
      if (this.ended) {
        stream?.close();
        return;
      }
      if (err) return this.end({ kind: 'failed', reason: 'The server refused to open a shell' });
      this.stream = stream;
      this.connected = true;
      stream.setEncoding('utf8');
      stream.stderr.setEncoding('utf8');
      stream.on('data', (d: string) => this.data.emit(d));
      stream.stderr.on('data', (d: string) => this.data.emit(d));
      stream.on('exit', (code: number | null) => {
        if (typeof code === 'number') this.exitCode = code;
      });
      stream.on('close', () =>
        this.end({ kind: 'disconnected', reason: this.exitCode === undefined ? 'Session closed' : `Session ended (exit ${this.exitCode})` }),
      );
      this.status.emit({ kind: 'connected' });
    });
  }

  private async prompt<P extends SshPrompt>(p: P): Promise<PromptAnswer<P> | null> {
    this.disarm();
    try {
      return await this.deps.ask(p, this.abort.signal);
    } finally {
      if (!this.ended && !this.connected) this.arm();
    }
  }

  private arm() {
    this.disarm();
    this.timer = setTimeout(() => this.end({ kind: 'failed', reason: 'Connection timed out' }), this.deps.timeoutMs ?? 20_000);
  }

  private disarm() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
  }

  private describe(err: Error & { code?: string; level?: string }): string {
    switch (err.code) {
      case 'ECONNREFUSED':
        return 'Connection refused';
      case 'ENOTFOUND':
      case 'EAI_AGAIN':
        return 'Host not found';
      case 'ETIMEDOUT':
        return 'Connection timed out';
      case 'EHOSTUNREACH':
      case 'ENETUNREACH':
        return 'Host unreachable';
      case 'ECONNRESET':
      case 'ECONNABORTED': // Windows reports some dropped connections this way
      case 'EPIPE':
        return this.connected ? 'Connection lost' : 'Connection reset by the server';
    }
    if (err.level === 'client-authentication') return this.authFailReason ?? 'Authentication failed';
    if (err.level === 'client-timeout') return 'Connection lost (no response from the server)';
    return `Connection failed: ${err.message}`;
  }

  /** Single exit path for every failure and disconnect. Idempotent. */
  private end(status: Exclude<SessionStatus, { kind: 'connecting' | 'connected' }>) {
    if (this.ended) return;
    this.ended = true;
    const safe = { ...status, reason: redact(status.reason, this.secrets) };
    this.cleanup();
    this.status.emit(safe);
    this.exit.emit({ exitCode: this.exitCode ?? -1 });
    this.data.clear();
    this.exit.clear();
    this.status.clear();
  }

  private cleanup() {
    this.disarm();
    this.abort.abort();
    this.dropSecrets();
    this.connected = false;
    this.stream?.removeAllListeners('data');
    this.stream?.stderr.removeAllListeners('data');
    // ssh2 may still emit 'error' while closing; keep one no-op listener so it cannot crash main.
    this.client.removeAllListeners();
    this.client.on('error', () => undefined);
    this.client.destroy();
  }

  private dropSecrets() {
    this.secrets = [];
  }
}

type AuthAttempt = { type: 'password'; username: string; password: string } | { type: 'publickey'; username: string; key: ParsedKey };
