import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';
import { JsonFile, StoreError } from '../src/main/jsonStore';
import { ProfileStore } from '../src/main/profiles';
import { expectProfileInput, PayloadError } from '../src/shared/ipc';
import type { ProfileInput } from '../src/shared/profile';

let dir: string;
beforeEach(async () => {
  dir = await fs.mkdtemp(path.join(os.tmpdir(), 'simpul-store-'));
});
afterEach(async () => {
  // Windows: antivirus may still hold a just-written file.
  await fs.rm(dir, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 });
});

interface Counter {
  version: 1;
  n: number;
}
const counter = (file: string) =>
  new JsonFile<Counter>(file, {
    version: 1,
    empty: () => ({ version: 1, n: 0 }),
    validate: (d) => {
      if (typeof (d as Counter).n !== 'number') throw new Error('n');
      return d as Counter;
    },
  });

describe('JsonFile', () => {
  it('starts empty when the file does not exist and does not create it on read', async () => {
    const f = counter(path.join(dir, 'c.json'));
    expect(await f.read()).toEqual({ version: 1, n: 0 });
    await expect(fs.access(path.join(dir, 'c.json'))).rejects.toThrow();
  });

  it('serializes concurrent updates without losing any and leaves no temp files', async () => {
    const file = path.join(dir, 'c.json');
    const f = counter(file);
    await Promise.all(Array.from({ length: 25 }, () => f.update((c) => ({ ...c, n: c.n + 1 }))));
    expect(JSON.parse(await fs.readFile(file, 'utf8')).n).toBe(25);
    expect(await fs.readdir(dir)).toEqual(['c.json']);
    // A second instance (app restart) sees the same value.
    expect((await counter(file).read()).n).toBe(25);
  });

  it('a failing update leaves the file and cache unchanged', async () => {
    const file = path.join(dir, 'c.json');
    const f = counter(file);
    await f.update((c) => ({ ...c, n: 1 }));
    await expect(
      f.update(() => {
        throw new Error('boom');
      }),
    ).rejects.toThrow('boom');
    expect((await f.read()).n).toBe(1);
    // The queue keeps working after a failure.
    await f.update((c) => ({ ...c, n: c.n + 1 }));
    expect(JSON.parse(await fs.readFile(file, 'utf8')).n).toBe(2);
  });

  it.each([
    ['not JSON', '{ "version": 1, "n": ', 'corrupt'],
    ['wrong shape', '{ "version": 1, "n": "x" }', 'corrupt'],
    ['no version', '{ "n": 1 }', 'corrupt'],
    ['newer version', '{ "version": 2, "n": 1, "extra": true }', 'newer'],
  ])('refuses to read or overwrite a file with %s', async (_label, content, kind) => {
    const file = path.join(dir, 'c.json');
    await fs.writeFile(file, content);
    const f = counter(file);
    await expect(f.read()).rejects.toMatchObject({ kind, path: file });
    await expect(f.update((c) => ({ ...c, n: 99 }))).rejects.toBeInstanceOf(StoreError);
    expect(await fs.readFile(file, 'utf8')).toBe(content);
  });

  it('moveAside keeps the damaged file under a new name and starts empty', async () => {
    const file = path.join(dir, 'c.json');
    await fs.writeFile(file, 'garbage');
    const f = counter(file);
    await expect(f.read()).rejects.toBeInstanceOf(StoreError);
    const moved = await f.moveAside();
    expect(moved).toMatch(/c\.corrupt-.*\.json$/);
    expect(await fs.readFile(moved!, 'utf8')).toBe('garbage');
    expect((await f.read()).n).toBe(0);
    await f.update((c) => ({ ...c, n: 5 }));
    expect(JSON.parse(await fs.readFile(file, 'utf8')).n).toBe(5);
  });
});

describe('JsonFile.moveAside guard', () => {
  it('refuses to move aside a readable or missing file, leaving it as is', async () => {
    const file = path.join(dir, 'c.json');
    const f = counter(file);
    await expect(f.moveAside()).rejects.toThrow(/readable/);
    await f.update((c) => ({ ...c, n: 3 }));
    await expect(f.moveAside()).rejects.toThrow(/readable/);
    expect(await fs.readdir(dir)).toEqual(['c.json']);
    expect((await f.read()).n).toBe(3);
  });

  it('moves aside a newer-version file', async () => {
    const file = path.join(dir, 'c.json');
    await fs.writeFile(file, '{ "version": 9 }');
    expect(await counter(file).moveAside()).toMatch(/c\.corrupt-.*\.json$/);
  });
});

const input = (over: Partial<ProfileInput> = {}): ProfileInput => ({
  name: 'Lab',
  host: 'lab.local',
  port: 22,
  username: 'admin',
  auth: 'password',
  group: 'Lab',
  ...over,
});

describe('ProfileStore', () => {
  it('creates, edits, deletes and survives a restart', async () => {
    const file = path.join(dir, 'profiles.json');
    const store = new ProfileStore(file);
    const a = await store.save(input());
    const b = await store.save(input({ name: 'Web', host: '10.0.0.5', auth: 'key', keyPath: 'C:\\keys\\id_ed25519', group: 'Linux' }));
    await store.save(input({ name: 'Lab renamed' }), a.id);
    await store.remove(b.id);
    const reopened = new ProfileStore(file);
    expect(await reopened.list()).toEqual([{ ...input({ name: 'Lab renamed' }), id: a.id }]);
  });

  it('refuses to edit a profile that does not exist', async () => {
    const store = new ProfileStore(path.join(dir, 'profiles.json'));
    await expect(store.save(input(), '0b4f6a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b')).rejects.toThrow();
  });

  it('never persists secrets: unknown fields from the renderer are dropped', async () => {
    const file = path.join(dir, 'profiles.json');
    const tainted = { ...input(), password: 'hunter2', passphrase: 'pp', privateKey: '-----BEGIN OPENSSH PRIVATE KEY-----' };
    await new ProfileStore(file).save(expectProfileInput(tainted));
    const text = await fs.readFile(file, 'utf8');
    expect(text).not.toMatch(/hunter2|passphrase|PRIVATE KEY|"pp"/);
  });

  it('rejects invalid profile input at the IPC boundary', () => {
    for (const bad of [input({ host: 'bad host' }), input({ port: 0 }), input({ username: 'a b' }), input({ auth: 'key' }), input({ name: ' ' })]) {
      expect(() => expectProfileInput(bad)).toThrow(PayloadError);
    }
  });

  it('treats a file with a duplicate id or invalid profile as damaged', async () => {
    const file = path.join(dir, 'profiles.json');
    const p = { ...input(), id: '0b4f6a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b' };
    await fs.writeFile(file, JSON.stringify({ version: 1, profiles: [p, p] }));
    await expect(new ProfileStore(file).list()).rejects.toMatchObject({ kind: 'corrupt' });
  });
});
