import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { Prompter } from '../src/main/prompts';
import { OwnershipError } from '../src/main/sessions';
import { PayloadError, type SshPrompt } from '../src/shared/ipc';

const hostkey: SshPrompt = { kind: 'hostkey', host: 'lab', port: 22, keyType: 'ssh-ed25519', fingerprint: 'SHA256:x' };
const password: SshPrompt = { kind: 'password', user: 'u', host: 'lab', retry: false };

function setup(timeoutMs = 1000) {
  const shown: Array<{ owner: number; sessionId: string; promptId: string }> = [];
  const dismissed: string[] = [];
  const p = new Prompter(
    {
      show: (owner, sessionId, promptId) => shown.push({ owner, sessionId, promptId }),
      dismiss: (_owner, promptId) => dismissed.push(promptId),
    },
    timeoutMs,
  );
  return { p, shown, dismissed };
}

describe('Prompter', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('delivers the answer from the owner once', async () => {
    const { p, shown } = setup();
    const ac = new AbortController();
    const answer = p.ask(1, 's1', password, ac.signal);
    expect(shown[0]).toMatchObject({ owner: 1, sessionId: 's1' });
    p.answer(1, shown[0]!.promptId, 'secret');
    p.answer(1, shown[0]!.promptId, 'again'); // ignored
    await expect(answer).resolves.toBe('secret');
    expect(p.size).toBe(0);
  });

  it('refuses answers from another webContents or of the wrong type', async () => {
    const { p, shown } = setup();
    const answer = p.ask(1, 's1', hostkey, new AbortController().signal);
    const id = shown[0]!.promptId;
    expect(() => p.answer(2, id, true)).toThrow(OwnershipError);
    expect(() => p.answer(1, id, 'yes')).toThrow(PayloadError);
    p.answer(1, id, false);
    await expect(answer).resolves.toBe(false);
  });

  it('resolves null and dismisses on timeout', async () => {
    const { p, shown, dismissed } = setup(500);
    const answer = p.ask(1, 's1', hostkey, new AbortController().signal);
    vi.advanceTimersByTime(500);
    await expect(answer).resolves.toBeNull();
    expect(dismissed).toEqual([shown[0]!.promptId]);
    p.answer(1, shown[0]!.promptId, true); // late answer is ignored
    expect(p.size).toBe(0);
  });

  it('resolves null and dismisses when the session is closed', async () => {
    const { p, shown, dismissed } = setup();
    const ac = new AbortController();
    const answer = p.ask(1, 's1', password, ac.signal);
    ac.abort();
    await expect(answer).resolves.toBeNull();
    expect(dismissed).toEqual([shown[0]!.promptId]);
    // Asking on an already-closed session shows nothing.
    await expect(p.ask(1, 's1', password, ac.signal)).resolves.toBeNull();
    expect(shown).toHaveLength(1);
  });
});
