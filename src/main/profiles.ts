// Profile metadata file. Secrets never reach this file: the schema has no field for them.
import { randomUUID } from 'node:crypto';
import { cleanProfileInput, profileErrors, type Profile, type ProfileInput } from '../shared/profile';
import { JsonFile } from './jsonStore';

export interface ProfilesFile {
  version: 1;
  profiles: Profile[];
}

const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;

function validateProfilesFile(data: unknown): ProfilesFile {
  const list = (data as ProfilesFile).profiles;
  if (!Array.isArray(list)) throw new Error('profiles');
  const ids = new Set<string>();
  const profiles = list.map((p: Profile) => {
    if (typeof p?.id !== 'string' || !UUID.test(p.id) || ids.has(p.id)) throw new Error('id');
    if (Object.keys(profileErrors(p)).length) throw new Error('profile');
    ids.add(p.id);
    return { id: p.id, ...cleanProfileInput(p) };
  });
  return { version: 1, profiles };
}

export class ProfileStore {
  readonly file: JsonFile<ProfilesFile>;

  constructor(filePath: string) {
    this.file = new JsonFile<ProfilesFile>(filePath, { version: 1, empty: () => ({ version: 1, profiles: [] }), validate: validateProfilesFile });
  }

  async list(): Promise<Profile[]> {
    return (await this.file.read()).profiles;
  }

  async get(id: string): Promise<Profile | undefined> {
    return (await this.list()).find((p) => p.id === id);
  }

  /** Creates when id is absent; replaces an existing profile otherwise. */
  async save(input: ProfileInput, id?: string): Promise<Profile> {
    const profile: Profile = { id: id ?? randomUUID(), ...input };
    await this.file.update((f) => {
      if (id && !f.profiles.some((p) => p.id === id)) throw new Error('unknown profile');
      return { ...f, profiles: id ? f.profiles.map((p) => (p.id === id ? profile : p)) : [...f.profiles, profile] };
    });
    return profile;
  }

  async remove(id: string): Promise<void> {
    await this.file.update((f) => ({ ...f, profiles: f.profiles.filter((p) => p.id !== id) }));
  }
}
