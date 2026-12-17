// Session registry: owns every live terminal transport (local PTY or SSH), enforces
// per-webContents ownership, batches output and applies flow control. No Electron imports so it
// can be unit tested.
import { randomUUID } from 'node:crypto';
import type { SessionStatus } from '../shared/ipc';

export interface Disposable {
  dispose(): void;
}

/** node-pty's IPty satisfies this; the SSH transport and test fakes implement it too. */
export interface Transport {
  onData(cb: (data: string) => void): Disposable;
  onExit(cb: (e: { exitCode: number }) => void): Disposable;
  /** Only transports with a connection phase (SSH) report status. */
  onStatus?(cb: (status: SessionStatus) => void): Disposable;
  write(data: string): void;
  resize(cols: number, rows: number): void;
  kill(): void;
  pause(): void;
  resume(): void;
}

export interface SessionSink {
  data(id: string, data: string): void;
  status(id: string, status: SessionStatus): void;
  exit(id: string, exitCode: number): void;
}

export class OwnershipError extends Error {}

export const FLOW = {
  flushMs: 16,
  maxBatchChars: 64 * 1024,
  pauseAboveChars: 1024 * 1024,
  resumeBelowChars: 256 * 1024,
} as const;

class Session {
  private buffer = '';
  private timer: ReturnType<typeof setTimeout> | undefined;
  private unacked = 0;
  private paused = false;
  private readonly listeners: Disposable[];

  constructor(
    readonly id: string,
    readonly owner: number,
    readonly pty: Transport,
    private readonly sink: SessionSink,
    private readonly onEnded: (id: string) => void,
  ) {
    this.listeners = [
      pty.onData((d) => this.push(d)),
      pty.onExit(({ exitCode }) => {
        this.flush();
        this.sink.exit(this.id, exitCode);
        this.dispose();
      }),
    ];
    const status = pty.onStatus?.((s) => {
      this.flush();
      this.sink.status(this.id, s);
    });
    if (status) this.listeners.push(status);
  }

  write(data: string) {
    this.pty.write(data);
  }

  resize(cols: number, rows: number) {
    this.pty.resize(cols, rows);
  }

  ack(chars: number) {
    this.unacked = Math.max(0, this.unacked - chars);
    if (this.paused && this.unacked < FLOW.resumeBelowChars) {
      this.paused = false;
      this.pty.resume();
    }
  }

  /** User closed the tab or the owner went away: stop listening, then kill the process. */
  close() {
    this.dispose();
    try {
      this.pty.kill();
    } catch {
      // Process already gone.
    }
  }

  private push(data: string) {
    this.buffer += data;
    if (this.buffer.length >= FLOW.maxBatchChars) this.flush();
    else this.timer ??= setTimeout(() => this.flush(), FLOW.flushMs);
  }

  private flush() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    if (!this.buffer) return;
    const chunk = this.buffer;
    this.buffer = '';
    this.unacked += chunk.length;
    this.sink.data(this.id, chunk);
    if (!this.paused && this.unacked > FLOW.pauseAboveChars) {
      this.paused = true;
      this.pty.pause();
    }
  }

  private dispose() {
    if (this.timer) clearTimeout(this.timer);
    this.timer = undefined;
    this.buffer = '';
    for (const l of this.listeners.splice(0)) l.dispose();
    this.onEnded(this.id);
  }
}

export class SessionRegistry {
  private readonly sessions = new Map<string, Session>();

  /** `make` receives the new id so a transport can tag its own requests (e.g. prompts) with it. */
  open(owner: number, make: Transport | ((id: string) => Transport), sink: SessionSink): string {
    const id = randomUUID();
    const transport = typeof make === 'function' ? make(id) : make;
    this.sessions.set(id, new Session(id, owner, transport, sink, (sid) => this.sessions.delete(sid)));
    return id;
  }

  write(owner: number, id: string, data: string) {
    this.get(owner, id)?.write(data);
  }

  resize(owner: number, id: string, cols: number, rows: number) {
    this.get(owner, id)?.resize(cols, rows);
  }

  ack(owner: number, id: string, chars: number) {
    this.get(owner, id)?.ack(chars);
  }

  close(owner: number, id: string) {
    this.get(owner, id)?.close();
  }

  /** The live transport of an owned session (e.g. to open SFTP on an SSH connection). */
  transport(owner: number, id: string): Transport | undefined {
    return this.get(owner, id)?.pty;
  }

  closeOwner(owner: number) {
    for (const s of this.sessions.values()) if (s.owner === owner) s.close();
  }

  closeAll() {
    for (const s of this.sessions.values()) s.close();
  }

  get size() {
    return this.sessions.size;
  }

  /**
   * An id that already ended is ignored (input can race the exit event); a live session that
   * belongs to another webContents is refused.
   */
  private get(owner: number, id: string): Session | undefined {
    const s = this.sessions.get(id);
    if (s && s.owner !== owner) throw new OwnershipError('session not owned by sender');
    return s;
  }
}
