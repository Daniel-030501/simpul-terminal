import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { FLOW, OwnershipError, SessionRegistry, type Transport, type SessionSink } from '../src/main/sessions';

class FakePty implements Transport {
  dataCb?: (d: string) => void;
  exitCb?: (e: { exitCode: number }) => void;
  written: string[] = [];
  killed = 0;
  paused = false;
  size: [number, number] = [80, 24];
  onData(cb: (d: string) => void) {
    this.dataCb = cb;
    return { dispose: () => (this.dataCb = undefined) };
  }
  onExit(cb: (e: { exitCode: number }) => void) {
    this.exitCb = cb;
    return { dispose: () => (this.exitCb = undefined) };
  }
  write(d: string) {
    this.written.push(d);
  }
  resize(c: number, r: number) {
    this.size = [c, r];
  }
  kill() {
    this.killed++;
  }
  pause() {
    this.paused = true;
  }
  resume() {
    this.paused = false;
  }
}

function sink() {
  const events: Array<[string, string, string | number]> = [];
  const s: SessionSink = {
    data: (id, d) => events.push(['data', id, d]),
    status: (id, st) => events.push(['status', id, st.kind]),
    exit: (id, c) => events.push(['exit', id, c]),
  };
  return { s, events };
}

describe('SessionRegistry', () => {
  beforeEach(() => vi.useFakeTimers());
  afterEach(() => vi.useRealTimers());

  it('routes input only to the owning webContents', () => {
    const reg = new SessionRegistry();
    const a = new FakePty();
    const id = reg.open(1, a, sink().s);
    reg.write(1, id, 'Get-Location\r');
    expect(a.written).toEqual(['Get-Location\r']);
    expect(() => reg.write(2, id, 'x')).toThrow(OwnershipError);
    expect(() => reg.resize(2, id, 10, 10)).toThrow(OwnershipError);
    expect(() => reg.close(2, id)).toThrow(OwnershipError);
    expect(a.killed).toBe(0);
  });

  it('keeps two sessions isolated', () => {
    const reg = new SessionRegistry();
    const a = new FakePty();
    const b = new FakePty();
    const { s, events } = sink();
    const ida = reg.open(1, a, s);
    const idb = reg.open(1, b, s);
    reg.write(1, ida, 'a');
    reg.write(1, idb, 'b');
    a.dataCb!('out-a');
    b.dataCb!('out-b');
    vi.advanceTimersByTime(FLOW.flushMs);
    expect(a.written).toEqual(['a']);
    expect(b.written).toEqual(['b']);
    expect(events).toEqual([
      ['data', ida, 'out-a'],
      ['data', idb, 'out-b'],
    ]);
  });

  it('batches output and flushes on the timer', () => {
    const reg = new SessionRegistry();
    const p = new FakePty();
    const { s, events } = sink();
    const id = reg.open(1, p, s);
    p.dataCb!('a');
    p.dataCb!('b');
    expect(events).toHaveLength(0);
    vi.advanceTimersByTime(FLOW.flushMs);
    expect(events).toEqual([['data', id, 'ab']]);
  });

  it('pauses the pty when the renderer falls behind and resumes after ack', () => {
    const reg = new SessionRegistry();
    const p = new FakePty();
    const id = reg.open(1, p, sink().s);
    const big = 'x'.repeat(FLOW.maxBatchChars);
    for (let sent = 0; sent <= FLOW.pauseAboveChars; sent += big.length) p.dataCb!(big);
    expect(p.paused).toBe(true);
    reg.ack(1, id, FLOW.pauseAboveChars);
    expect(p.paused).toBe(false);
  });

  it('close kills once, drops listeners and forgets the session', () => {
    const reg = new SessionRegistry();
    const p = new FakePty();
    const { s, events } = sink();
    const id = reg.open(1, p, s);
    p.dataCb!('pending');
    reg.close(1, id);
    reg.close(1, id);
    expect(p.killed).toBe(1);
    expect(p.dataCb).toBeUndefined();
    expect(p.exitCb).toBeUndefined();
    expect(reg.size).toBe(0);
    vi.advanceTimersByTime(FLOW.flushMs * 2);
    expect(events).toHaveLength(0);
    // Input racing the close is ignored, not an error.
    expect(() => reg.write(1, id, 'x')).not.toThrow();
  });

  it('process exit flushes output, reports the code and cleans up', () => {
    const reg = new SessionRegistry();
    const p = new FakePty();
    const { s, events } = sink();
    const id = reg.open(1, p, s);
    p.dataCb!('bye');
    p.exitCb!({ exitCode: 3 });
    expect(events).toEqual([
      ['data', id, 'bye'],
      ['exit', id, 3],
    ]);
    expect(reg.size).toBe(0);
    expect(p.dataCb).toBeUndefined();
  });

  it('closeOwner kills only that owner and closeAll kills everything', () => {
    const reg = new SessionRegistry();
    const a = new FakePty();
    const b = new FakePty();
    const c = new FakePty();
    reg.open(1, a, sink().s);
    reg.open(1, b, sink().s);
    reg.open(2, c, sink().s);
    reg.closeOwner(1);
    expect([a.killed, b.killed, c.killed]).toEqual([1, 1, 0]);
    reg.closeAll();
    expect(c.killed).toBe(1);
    expect(reg.size).toBe(0);
  });
});
