import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { canonicalEndpoint, fingerprint, keyType, trustFile, TrustStore } from '../src/main/trust';
import { redact } from '../src/main/ssh';
import { normalizeHost } from '../src/shared/profile';

const fixture = async (name: string) => {
  const line = await fs.readFile(path.join(__dirname, 'fixtures', name), 'utf8');
  return Buffer.from(line.split(' ')[1]!, 'base64');
};

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'simpul-trust-'));
});
afterEach(async () => {
  // Windows: antivirus may still hold a just-written file.
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

describe('fingerprint', () => {
  // Expected values were printed by Windows OpenSSH `ssh-keygen -lf` for the committed .pub files.
  it('matches ssh-keygen for ed25519 and rsa', async () => {
    expect(fingerprint(await fixture('hostkey_ed25519.pub'))).toBe('SHA256:31uthODABIMz6mAH5m0CFZHijWl2N3Rv2uoKcu8o3l8');
    expect(fingerprint(await fixture('hostkey_rsa.pub'))).toBe('SHA256:/kfWPQItFASV/6menwOO7TjjuWnTX7mFVg2e+ei8UqI');
  });

  it('reads the key type from the blob', async () => {
    expect(keyType(await fixture('hostkey_ed25519.pub'))).toBe('ssh-ed25519');
    expect(keyType(await fixture('hostkey_rsa.pub'))).toBe('ssh-rsa');
    expect(keyType(Buffer.from([0, 0]))).toBe('unknown');
  });
});

describe('canonical endpoint', () => {
  it('normalizes case, trailing dot and IPv6 brackets; port is part of identity', () => {
    expect(canonicalEndpoint(' Lab.Example.COM. ', 22)).toBe('[lab.example.com]:22');
    expect(canonicalEndpoint('[FE80::1]', 2222)).toBe('[fe80::1]:2222');
    expect(canonicalEndpoint('10.0.0.5', 22)).not.toBe(canonicalEndpoint('10.0.0.5', 2222));
  });

  it.each(['', 'bad host', 'a..b', '-lead.example', 'x'.repeat(254), 'host:22', 'fe80::1%eth0'])('rejects %j', (h) => {
    expect(normalizeHost(h)).toBeNull();
    expect(() => canonicalEndpoint(h, 22)).toThrow();
  });

  it('rejects bad ports', () => {
    expect(() => canonicalEndpoint('lab', 0)).toThrow();
    expect(() => canonicalEndpoint('lab', 65536)).toThrow();
  });
});

describe('TrustStore', () => {
  it('unknown → trusted → match after restart; a different key is a mismatch', async () => {
    const file = path.join(dir, 'host-trust.json');
    const ed = await fixture('hostkey_ed25519.pub');
    const rsa = await fixture('hostkey_rsa.pub');
    const ep = canonicalEndpoint('lab.local', 22);

    const store = new TrustStore(trustFile(file));
    expect(await store.check(ep, ed)).toEqual({ kind: 'unknown' });
    await store.add(ep, ed);

    const restarted = new TrustStore(trustFile(file));
    expect(await restarted.check(ep, ed)).toEqual({ kind: 'match' });
    const changed = await restarted.check(ep, rsa);
    expect(changed.kind).toBe('mismatch');
    expect(changed.kind === 'mismatch' && changed.entry.fingerprint).toBe(fingerprint(ed));
    // Same host, other port: a separate endpoint.
    expect(await restarted.check(canonicalEndpoint('lab.local', 2222), ed)).toEqual({ kind: 'unknown' });
  });

  it('accepting a key never replaces a different saved key (only forget does)', async () => {
    const file = path.join(dir, 'host-trust.json');
    const ed = await fixture('hostkey_ed25519.pub');
    const rsa = await fixture('hostkey_rsa.pub');
    const store = new TrustStore(trustFile(file));
    expect(await store.add('[a]:22', ed)).toEqual({ kind: 'match' });
    const second = await store.add('[a]:22', rsa);
    expect(second.kind === 'mismatch' && second.entry.fingerprint).toBe(fingerprint(ed));
    expect(await new TrustStore(trustFile(file)).check('[a]:22', ed)).toEqual({ kind: 'match' });
    expect(await store.add('[a]:22', ed)).toEqual({ kind: 'match' });
  });

  it('forget is explicit and only removes that endpoint', async () => {
    const file = path.join(dir, 'host-trust.json');
    const ed = await fixture('hostkey_ed25519.pub');
    const store = new TrustStore(trustFile(file));
    await store.add('[a]:22', ed);
    await store.add('[b]:22', ed);
    await store.forget('[a]:22');
    expect(await store.check('[a]:22', ed)).toEqual({ kind: 'unknown' });
    expect(await store.check('[b]:22', ed)).toEqual({ kind: 'match' });
  });

  it('fails closed on a damaged or tampered file and does not rewrite it', async () => {
    const file = path.join(dir, 'host-trust.json');
    const ed = await fixture('hostkey_ed25519.pub');
    const rsa = await fixture('hostkey_rsa.pub');
    // Key swapped by hand but fingerprint left: must not become trusted silently.
    const tampered = JSON.stringify({
      version: 1,
      hosts: { '[lab]:22': { keyType: 'ssh-rsa', key: rsa.toString('base64'), fingerprint: fingerprint(ed), addedAt: 'x' } },
    });
    await fs.writeFile(file, tampered);
    const store = new TrustStore(trustFile(file));
    await expect(store.check('[lab]:22', rsa)).rejects.toMatchObject({ kind: 'corrupt' });
    await expect(store.add('[other]:22', ed)).rejects.toMatchObject({ kind: 'corrupt' });
    expect(await fs.readFile(file, 'utf8')).toBe(tampered);
  });
});

describe('redact', () => {
  it('removes typed secrets and PEM blocks', () => {
    const msg = 'failed: password hunter2 rejected\n-----BEGIN OPENSSH PRIVATE KEY-----\nabc\n-----END OPENSSH PRIVATE KEY-----';
    const out = redact(msg, ['hunter2', '']);
    expect(out).not.toContain('hunter2');
    expect(out).not.toContain('abc');
    expect(out).toContain('***');
  });

  it('keeps server text from driving the terminal: no control characters, bounded length', () => {
    // A DISCONNECT description can arrive before the host key is checked and is written into xterm.
    const out = redact('bye\x1b[2J\x1b]8;;https://evil.example\x07click\x1b]8;;\x07\r\nfake prompt$ ' + 'x'.repeat(1000), []);
    expect(out).not.toMatch(/\p{Cc}/u);
    expect(out.startsWith('bye [2J ]8;;https://evil.example click ]8;; fake prompt$')).toBe(true);
    expect([...out].length).toBe(301); // 300 characters and an ellipsis
  });
});
