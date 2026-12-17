// Trusted SSH host keys, keyed by canonical endpoint (host + port), never by profile name.
import { createHash } from 'node:crypto';
import { normalizeHost } from '../shared/profile';
import { JsonFile } from './jsonStore';

export interface TrustEntry {
  keyType: string;
  /** Full host key blob, base64; compared byte for byte. */
  key: string;
  fingerprint: string;
  addedAt: string;
}

export interface TrustFile {
  version: 1;
  hosts: Record<string, TrustEntry>;
}

export type TrustCheck = { kind: 'match' } | { kind: 'unknown' } | { kind: 'mismatch'; entry: TrustEntry };

/** `[host]:port`, the OpenSSH known_hosts form. Throws on an invalid host or port. */
export function canonicalEndpoint(host: string, port: number): string {
  const h = normalizeHost(host);
  if (!h || !Number.isInteger(port) || port < 1 || port > 65535) throw new Error('invalid endpoint');
  return `[${h}]:${port}`;
}

/** Same text as `ssh-keygen -lf`: SHA256 of the key blob, unpadded base64. */
export function fingerprint(keyBlob: Buffer): string {
  return 'SHA256:' + createHash('sha256').update(keyBlob).digest('base64').replace(/=+$/, '');
}

/** The SSH wire format starts with a uint32 length and the key type name. */
export function keyType(keyBlob: Buffer): string {
  if (keyBlob.length < 4) return 'unknown';
  const len = keyBlob.readUInt32BE(0);
  return len > 0 && len < 64 && 4 + len <= keyBlob.length ? keyBlob.toString('latin1', 4, 4 + len) : 'unknown';
}

function validateTrustFile(data: unknown): TrustFile {
  const d = data as TrustFile;
  if (typeof d.hosts !== 'object' || d.hosts === null || Array.isArray(d.hosts)) throw new Error('hosts');
  for (const [endpoint, e] of Object.entries(d.hosts)) {
    if (!/^\[.+\]:\d+$/.test(endpoint)) throw new Error('endpoint');
    if (typeof e?.key !== 'string' || typeof e.keyType !== 'string' || typeof e.addedAt !== 'string') throw new Error('entry');
    // A hand-edited or damaged entry must not silently become a different trusted key.
    if (fingerprint(Buffer.from(e.key, 'base64')) !== e.fingerprint) throw new Error('fingerprint');
  }
  return { version: 1, hosts: d.hosts };
}

export function trustFile(filePath: string): JsonFile<TrustFile> {
  return new JsonFile<TrustFile>(filePath, { version: 1, empty: () => ({ version: 1, hosts: {} }), validate: validateTrustFile });
}

export class TrustStore {
  constructor(readonly file: JsonFile<TrustFile>) {}

  async check(endpoint: string, keyBlob: Buffer): Promise<TrustCheck> {
    const entry = (await this.file.read()).hosts[endpoint];
    if (!entry) return { kind: 'unknown' };
    return Buffer.from(entry.key, 'base64').equals(keyBlob) ? { kind: 'match' } : { kind: 'mismatch', entry };
  }

  async get(endpoint: string): Promise<TrustEntry | undefined> {
    return (await this.file.read()).hosts[endpoint];
  }

  /**
   * Saves a key the user accepted on first use. A different key saved meanwhile (another tab to the
   * same endpoint was trusted while this prompt was open) is never replaced: that takes an explicit
   * forget. Returns `mismatch` with the saved entry in that case.
   */
  async add(endpoint: string, keyBlob: Buffer): Promise<TrustCheck> {
    const entry: TrustEntry = {
      keyType: keyType(keyBlob),
      key: keyBlob.toString('base64'),
      fingerprint: fingerprint(keyBlob),
      addedAt: new Date().toISOString(),
    };
    let result: TrustCheck = { kind: 'match' };
    await this.file.update((f) => {
      const saved = f.hosts[endpoint];
      if (!saved) return { ...f, hosts: { ...f.hosts, [endpoint]: entry } };
      if (saved.key !== entry.key) result = { kind: 'mismatch', entry: saved };
      return f;
    });
    return result;
  }

  async forget(endpoint: string): Promise<void> {
    await this.file.update((f) => {
      const hosts = { ...f.hosts };
      delete hosts[endpoint];
      return { ...f, hosts };
    });
  }
}
