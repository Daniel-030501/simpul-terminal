// IPC contract shared by main, preload and renderer. Main re-validates every payload.
import { cleanProfileInput, profileErrors, type Profile, type ProfileInput } from './profile';

export const IPC = {
  shellsList: 'shells:list',
  ptyOpen: 'pty:open',
  ptyWrite: 'pty:write',
  ptyResize: 'pty:resize',
  ptyAck: 'pty:ack',
  ptyClose: 'pty:close',
  ptyData: 'pty:data',
  ptyExit: 'pty:exit',
  sessionStatus: 'session:status',
  sshOpen: 'ssh:open',
  sshPrompt: 'ssh:prompt',
  sshPromptDone: 'ssh:prompt-done',
  sshAnswer: 'ssh:answer',
  profilesList: 'profiles:list',
  profilesSave: 'profiles:save',
  profilesDelete: 'profiles:delete',
  profilesReset: 'profiles:reset',
  keyPick: 'key:pick',
  trustGet: 'trust:get',
  trustForget: 'trust:forget',
  trustReset: 'trust:reset',
  sftpList: 'sftp:list',
  sftpUpload: 'sftp:upload',
  sftpDownload: 'sftp:download',
  sftpResolve: 'sftp:resolve',
  sftpCancel: 'sftp:cancel',
  sftpProgress: 'sftp:progress',
  sftpDone: 'sftp:done',
  clipboardRead: 'clipboard:read',
  clipboardWrite: 'clipboard:write',
} as const;

export const SHELL_IDS = ['powershell', 'pwsh'] as const;
export type ShellId = (typeof SHELL_IDS)[number];

export interface ShellInfo {
  id: ShellId;
  label: string;
}

export interface OpenPtyRequest {
  shell: ShellId;
  cols: number;
  rows: number;
}

export interface OpenSshRequest {
  profileId: string;
  cols: number;
  rows: number;
}

export interface HostKeyMismatch {
  host: string;
  port: number;
  keyType: string;
  expected: string;
  actual: string;
}

/** Transport state reported by main; local shells only report the end (exit). */
export type SessionStatus =
  | { kind: 'connecting' }
  | { kind: 'connected' }
  | { kind: 'disconnected'; reason: string }
  | { kind: 'failed'; reason: string; hostKey?: HostKeyMismatch; trustStoreBroken?: boolean };

export type SshPrompt =
  | { kind: 'hostkey'; host: string; port: number; keyType: string; fingerprint: string }
  | { kind: 'password'; user: string; host: string; retry: boolean }
  | { kind: 'passphrase'; keyPath: string; retry: boolean };

export interface TrustInfo {
  host: string;
  port: number;
  keyType: string;
  fingerprint: string;
  addedAt: string;
}

export type StoreProblem = { kind: 'corrupt' | 'newer' | 'io'; path: string };
export type ProfilesResult = { ok: true; profiles: Profile[] } | { ok: false; problem: StoreProblem };

export interface RemoteEntry {
  name: string;
  kind: 'dir' | 'file' | 'other';
  /** A symbolic link; `kind` describes its target (`other` when the target is missing). */
  link: boolean;
  size: number;
  /** Milliseconds since the epoch. */
  mtime: number;
}

export type RemoteListing = { ok: true; path: string; entries: RemoteEntry[]; truncated: boolean } | { ok: false; reason: string };

export interface TransferInfo {
  id: string;
  sessionId: string;
  direction: 'upload' | 'download';
  name: string;
  from: string;
  to: string;
  total: number;
}

export type TransferResult =
  | { ok: true }
  | { ok: false; cancelled: boolean; reason: string; leftover?: { where: 'remote' | 'local'; path: string } };

export interface FileFacts {
  size: number;
  mtime: number;
}

export type TransferStart =
  | { kind: 'cancelled' }
  | { kind: 'error'; reason: string }
  | { kind: 'conflict'; planId: string; name: string; where: 'remote' | 'local'; existing: FileFacts; incoming: FileFacts }
  | { kind: 'started'; transfer: TransferInfo };

export interface SimpulApi {
  shells: { list(): Promise<ShellInfo[]> };
  pty: {
    open(req: OpenPtyRequest): Promise<string>;
    write(id: string, data: string): void;
    resize(id: string, cols: number, rows: number): void;
    ack(id: string, chars: number): void;
    close(id: string): void;
    onData(cb: (id: string, data: string) => void): () => void;
    onExit(cb: (id: string, exitCode: number) => void): () => void;
    onStatus(cb: (id: string, status: SessionStatus) => void): () => void;
  };
  ssh: {
    open(req: OpenSshRequest): Promise<string>;
    onPrompt(cb: (sessionId: string, promptId: string, prompt: SshPrompt) => void): () => void;
    onPromptDone(cb: (promptId: string) => void): () => void;
    answer(promptId: string, value: boolean | string | null): void;
  };
  profiles: {
    list(): Promise<ProfilesResult>;
    save(input: ProfileInput, id?: string): Promise<Profile>;
    remove(id: string): Promise<void>;
    reset(): Promise<void>;
    pickKey(): Promise<string | null>;
  };
  trust: {
    get(profileId: string): Promise<TrustInfo | null>;
    forget(profileId: string): Promise<void>;
    reset(): Promise<void>;
  };
  sftp: {
    list(sessionId: string, path: string): Promise<RemoteListing>;
    /** Asks for a local file in a native dialog, then uploads it into `remoteDir`. */
    upload(sessionId: string, remoteDir: string): Promise<TransferStart>;
    /** Asks for a local folder in a native dialog, then downloads `remotePath` into it. */
    download(sessionId: string, remotePath: string): Promise<TransferStart>;
    /** Answers a conflict: replace the existing file, or drop the plan. */
    resolve(planId: string, overwrite: boolean): Promise<TransferStart>;
    cancel(transferId: string): void;
    onProgress(cb: (transferId: string, bytes: number) => void): () => void;
    onDone(cb: (transferId: string, bytes: number, result: TransferResult) => void): () => void;
  };
  clipboard: {
    readText(): Promise<string>;
    writeText(text: string): void;
  };
}

export const LIMITS = {
  writeChars: 64 * 1024,
  clipboardChars: 4 * 1024 * 1024,
  ackChars: 64 * 1024 * 1024,
  secretChars: 1024,
  remotePathChars: 4096,
  cols: [2, 500],
  rows: [1, 300],
} as const;

export class PayloadError extends Error {}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

export function expectId(v: unknown): string {
  if (typeof v !== 'string' || !UUID.test(v)) throw new PayloadError('invalid id');
  return v;
}

export function expectString(v: unknown, maxChars: number): string {
  if (typeof v !== 'string' || v.length > maxChars) throw new PayloadError('invalid string');
  return v;
}

export function expectInt(v: unknown, [min, max]: readonly [number, number]): number {
  if (typeof v !== 'number' || !Number.isInteger(v) || v < min || v > max) {
    throw new PayloadError('invalid integer');
  }
  return v;
}

function expectObject(v: unknown): Record<string, unknown> {
  if (typeof v !== 'object' || v === null || Array.isArray(v)) throw new PayloadError('invalid object');
  return v as Record<string, unknown>;
}

export function expectOpenRequest(v: unknown): OpenPtyRequest {
  const r = expectObject(v);
  if (!SHELL_IDS.includes(r.shell as ShellId)) throw new PayloadError('invalid shell');
  return {
    shell: r.shell as ShellId,
    cols: expectInt(r.cols, LIMITS.cols),
    rows: expectInt(r.rows, LIMITS.rows),
  };
}

export function expectSshRequest(v: unknown): OpenSshRequest {
  const r = expectObject(v);
  return {
    profileId: expectId(r.profileId),
    cols: expectInt(r.cols, LIMITS.cols),
    rows: expectInt(r.rows, LIMITS.rows),
  };
}

export function expectProfileInput(v: unknown): ProfileInput {
  const r = expectObject(v);
  if (Object.keys(profileErrors(r)).length) throw new PayloadError('invalid profile');
  return cleanProfileInput(r as unknown as ProfileInput);
}

/** Host key prompts take a boolean; password and passphrase prompts a string; null cancels. */
export function expectAnswer(v: unknown): boolean | string | null {
  if (v === null || typeof v === 'boolean') return v;
  return expectString(v, LIMITS.secretChars);
}

/** Remote paths are POSIX-style strings chosen in the Files panel; NUL can never be part of one. */
export function expectRemotePath(v: unknown): string {
  const p = expectString(v, LIMITS.remotePathChars);
  if (!p || p.includes('\0')) throw new PayloadError('invalid remote path');
  return p;
}

export function expectBoolean(v: unknown): boolean {
  if (typeof v !== 'boolean') throw new PayloadError('invalid boolean');
  return v;
}
