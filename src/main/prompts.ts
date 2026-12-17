// Questions main asks the owning renderer during SSH setup (host key, password, passphrase).
// Answers are accepted only from the webContents that owns the session, once, and with the
// expected type. Abort (session closed) or timeout resolves to null.
import { randomUUID } from 'node:crypto';
import { PayloadError, type SshPrompt } from '../shared/ipc';
import { OwnershipError } from './sessions';

export type PromptAnswer<P extends SshPrompt> = P['kind'] extends 'hostkey' ? boolean : string;

interface Pending {
  owner: number;
  kind: SshPrompt['kind'];
  settle(value: boolean | string | null): void;
}

export interface PromptChannel {
  show(owner: number, sessionId: string, promptId: string, prompt: SshPrompt): void;
  dismiss(owner: number, promptId: string): void;
}

export class Prompter {
  private readonly pending = new Map<string, Pending>();

  constructor(
    private readonly channel: PromptChannel,
    private readonly timeoutMs = 120_000,
  ) {}

  ask<P extends SshPrompt>(owner: number, sessionId: string, prompt: P, signal: AbortSignal): Promise<PromptAnswer<P> | null> {
    if (signal.aborted) return Promise.resolve(null);
    const promptId = randomUUID();
    return new Promise((resolve) => {
      const done = (value: boolean | string | null, dismiss: boolean) => {
        if (!this.pending.delete(promptId)) return;
        clearTimeout(timer);
        signal.removeEventListener('abort', onAbort);
        if (dismiss) this.channel.dismiss(owner, promptId);
        resolve(value as PromptAnswer<P> | null);
      };
      const onAbort = () => done(null, true);
      const timer = setTimeout(() => done(null, true), this.timeoutMs);
      signal.addEventListener('abort', onAbort, { once: true });
      this.pending.set(promptId, { owner, kind: prompt.kind, settle: (v) => done(v, false) });
      this.channel.show(owner, sessionId, promptId, prompt);
    });
  }

  answer(owner: number, promptId: string, value: boolean | string | null) {
    const p = this.pending.get(promptId);
    if (!p) return; // already answered, timed out or cancelled
    if (p.owner !== owner) throw new OwnershipError('prompt not owned by sender');
    const ok = value === null || (p.kind === 'hostkey' ? typeof value === 'boolean' : typeof value === 'string');
    if (!ok) throw new PayloadError('answer type does not match prompt');
    p.settle(value);
  }

  get size() {
    return this.pending.size;
  }
}
