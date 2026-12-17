import { useState, type FormEvent, type ReactNode } from 'react';
import { profileErrors, type AuthMethod, type Profile, type ProfileErrors, type ProfileInput } from '../shared/profile';
import { Modal } from './Dialogs';

interface Props {
  profile?: Profile;
  groups: string[];
  onSaved(p: Profile): void;
  onClose(): void;
}

export function ProfileForm({ profile, groups, onSaved, onClose }: Props) {
  const [name, setName] = useState(profile?.name ?? '');
  const [host, setHost] = useState(profile?.host ?? '');
  const [port, setPort] = useState(String(profile?.port ?? 22));
  const [username, setUsername] = useState(profile?.username ?? '');
  const [auth, setAuth] = useState<AuthMethod>(profile?.auth ?? 'password');
  const [keyPath, setKeyPath] = useState(profile?.keyPath ?? '');
  const [group, setGroup] = useState(profile?.group ?? '');
  const [errors, setErrors] = useState<ProfileErrors>({});
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);

  const submit = async (e: FormEvent) => {
    e.preventDefault();
    const input: ProfileInput = { name, host, port: /^\d+$/.test(port.trim()) ? Number(port) : Number.NaN, username, auth, group, ...(auth === 'key' ? { keyPath } : {}) };
    const found = profileErrors(input);
    setErrors(found);
    setSaveError('');
    if (Object.keys(found).length) {
      const first = Object.keys(found)[0];
      document.getElementById(`profile-${first}`)?.focus();
      return;
    }
    setSaving(true);
    try {
      onSaved(await window.simpul.profiles.save(input, profile?.id));
    } catch {
      setSaveError('The profile could not be saved. Check that the profiles file is not damaged or locked, then try again.');
    } finally {
      setSaving(false);
    }
  };

  const pickKey = async () => {
    const file = await window.simpul.profiles.pickKey();
    if (file) setKeyPath(file);
  };

  const field = (id: keyof ProfileInput, label: string, control: ReactNode) => (
    <div className="field">
      <label htmlFor={`profile-${id}`}>{label}</label>
      {control}
      {errors[id] && (
        <p className="field-error" id={`profile-${id}-error`}>
          {errors[id]}
        </p>
      )}
    </div>
  );
  const describedBy = (id: keyof ProfileInput) => (errors[id] ? `profile-${id}-error` : undefined);

  return (
    <Modal labelId="profile-title" onClose={onClose} className="dialog-form">
      <form onSubmit={submit} noValidate>
        <h2 id="profile-title">{profile ? 'Edit Host' : 'New Host'}</h2>
        {field('name', 'Name', <input id="profile-name" autoFocus value={name} onChange={(e) => setName(e.target.value)} aria-invalid={!!errors.name} aria-describedby={describedBy('name')} />)}
        <div className="field-row">
          {field('host', 'Host', <input id="profile-host" value={host} onChange={(e) => setHost(e.target.value)} placeholder="server.example.com" spellCheck={false} aria-invalid={!!errors.host} aria-describedby={describedBy('host')} />)}
          {field('port', 'Port', <input id="profile-port" className="port" inputMode="numeric" value={port} onChange={(e) => setPort(e.target.value)} aria-invalid={!!errors.port} aria-describedby={describedBy('port')} />)}
        </div>
        {field('username', 'Username', <input id="profile-username" value={username} onChange={(e) => setUsername(e.target.value)} spellCheck={false} aria-invalid={!!errors.username} aria-describedby={describedBy('username')} />)}
        {field(
          'auth',
          'Authentication',
          <select id="profile-auth" value={auth} onChange={(e) => setAuth(e.target.value as AuthMethod)}>
            <option value="password">Password (asked when connecting)</option>
            <option value="key">Private key</option>
          </select>,
        )}
        {auth === 'key' &&
          field(
            'keyPath',
            'Private key file',
            <div className="key-row">
              <input id="profile-keyPath" readOnly value={keyPath} placeholder="No file chosen" aria-invalid={!!errors.keyPath} aria-describedby={describedBy('keyPath')} />
              <button type="button" onClick={pickKey}>
                Browse…
              </button>
            </div>,
          )}
        {field(
          'group',
          'Group (optional)',
          <>
            <input id="profile-group" list="profile-groups" value={group} onChange={(e) => setGroup(e.target.value)} aria-invalid={!!errors.group} aria-describedby={describedBy('group')} />
            <datalist id="profile-groups">
              {groups.map((g) => (
                <option key={g} value={g} />
              ))}
            </datalist>
          </>,
        )}
        <p className="muted small">Passwords and passphrases are never saved. The key file stays where it is; only its path is saved.</p>
        {saveError && (
          <p className="field-error" role="alert">
            {saveError}
          </p>
        )}
        <div className="dialog-actions">
          <button type="button" onClick={onClose}>
            Cancel
          </button>
          <button type="submit" className="primary" disabled={saving}>
            Save
          </button>
        </div>
      </form>
    </Modal>
  );
}
