// Profile shape and validation, shared by main (trust boundary) and the renderer form.
// Profiles hold metadata only: never passwords, passphrases or key contents.

export type AuthMethod = 'password' | 'key';

export interface ProfileInput {
  name: string;
  host: string;
  port: number;
  username: string;
  auth: AuthMethod;
  keyPath?: string;
  group: string;
}

export interface Profile extends ProfileInput {
  id: string;
}

export type ProfileField = keyof ProfileInput;
export type ProfileErrors = Partial<Record<ProfileField, string>>;

const LABEL = /^[a-z0-9_]([a-z0-9_-]{0,61}[a-z0-9_])?$/;

/**
 * Canonical host for identity (trust store key): trimmed, lowercased, no trailing dot, no IPv6
 * brackets. No DNS resolution. Returns null when the text is not a host name or IP address.
 */
export function normalizeHost(input: string): string | null {
  let h = input.trim().toLowerCase();
  if (h.startsWith('[') && h.endsWith(']')) h = h.slice(1, -1);
  if (h.endsWith('.')) h = h.slice(0, -1);
  if (!h || h.length > 253) return null;
  if (h.includes(':')) return /^[0-9a-f:.]+$/.test(h) && (h.match(/:/g) ?? []).length >= 2 ? h : null;
  return h.split('.').every((label) => LABEL.test(label)) ? h : null;
}

const str = (v: unknown) => (typeof v === 'string' ? v.trim() : '');

export function profileErrors(p: Partial<Record<ProfileField, unknown>>): ProfileErrors {
  const e: ProfileErrors = {};
  const name = str(p.name);
  if (!name) e.name = 'Enter a name.';
  else if (name.length > 64) e.name = 'Use at most 64 characters.';
  if (typeof p.host !== 'string' || !normalizeHost(p.host)) e.host = 'Enter a host name or IP address, for example 192.168.1.10.';
  if (typeof p.port !== 'number' || !Number.isInteger(p.port) || p.port < 1 || p.port > 65535) e.port = 'Port must be a number from 1 to 65535.';
  const user = str(p.username);
  if (!user) e.username = 'Enter the account name on the server.';
  else if (user.length > 64 || /[\s\p{Cc}]/u.test(user)) e.username = 'Use at most 64 characters without spaces.';
  if (p.auth !== 'password' && p.auth !== 'key') e.auth = 'Choose password or private key.';
  if (p.auth === 'key' && (typeof p.keyPath !== 'string' || !p.keyPath || p.keyPath.length > 1024)) e.keyPath = 'Choose a private key file.';
  if (p.group !== undefined && (typeof p.group !== 'string' || p.group.trim().length > 40)) e.group = 'Use at most 40 characters.';
  return e;
}

/** Trims and keeps only known fields; call after profileErrors() returned no errors. */
export function cleanProfileInput(p: ProfileInput): ProfileInput {
  return {
    name: p.name.trim(),
    host: p.host.trim(),
    port: p.port,
    username: p.username.trim(),
    auth: p.auth,
    ...(p.auth === 'key' ? { keyPath: p.keyPath } : {}),
    group: (p.group ?? '').trim(),
  };
}
