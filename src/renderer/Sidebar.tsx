import type { KeyboardEvent, RefObject } from 'react';
import type { ProfilesResult, ShellId, ShellInfo } from '../shared/ipc';
import type { Profile } from '../shared/profile';
import logoUrl from '../../assets/brand/Simpul-Terminal.svg';

interface Props {
  shells: ShellInfo[];
  profiles: ProfilesResult | null;
  query: string;
  onQuery(q: string): void;
  selectedId: string | null;
  onSelect(id: string): void;
  onOpenShell(shell: ShellId): void;
  onConnect(p: Profile): void;
  onNew(): void;
  onEdit(p: Profile): void;
  onDelete(p: Profile): void;
  onForgetKey(p: Profile): void;
  onResetStore(): void;
  searchRef: RefObject<HTMLInputElement | null>;
  /** Escape in an empty search returns to the terminal. */
  onLeave(): void;
}

export const hostLabel = (p: Profile) => `${p.username}@${p.host}${p.port === 22 ? '' : `:${p.port}`}`;

function matches(p: Profile, q: string) {
  const needle = q.trim().toLowerCase();
  return !needle || [p.name, p.host, p.username, p.group].some((v) => v.toLowerCase().includes(needle));
}

// Up/Down move between the search box and the shells and hosts below it.
function moveFocus(e: KeyboardEvent<HTMLElement>) {
  if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
  const items = [...e.currentTarget.querySelectorAll<HTMLElement>('input.search, button.host')];
  const i = items.indexOf(e.target as HTMLElement);
  const next = i < 0 ? undefined : items[e.key === 'ArrowDown' ? i + 1 : i - 1];
  if (!next) return;
  e.preventDefault();
  next.focus();
}

export function Sidebar(props: Props) {
  const { shells, profiles, query, selectedId } = props;
  const list = profiles?.ok ? profiles.profiles.filter((p) => matches(p, query)) : [];
  const groups = [...new Set(list.map((p) => p.group))].toSorted((a, b) => (a === '' ? 1 : b === '' ? -1 : a.localeCompare(b)));

  return (
    <aside className="sidebar" aria-label="Hosts" onKeyDown={moveFocus}>
      <div className="brand">
        <img src={logoUrl} alt="" width={24} height={24} />
        <span>Simpul Terminal</span>
      </div>
      <input
        ref={props.searchRef}
        className="search"
        type="search"
        placeholder="Search hosts"
        aria-label="Search hosts"
        aria-keyshortcuts="Control+Shift+F"
        title="Search hosts (Ctrl+Shift+F)"
        value={query}
        onChange={(e) => props.onQuery(e.target.value)}
        onKeyDown={(e) => {
          // A non-empty box is cleared by Escape itself.
          if (e.key === 'Escape' && !query) props.onLeave();
        }}
        disabled={!profiles?.ok}
      />

      <div className="sidebar-scroll">
        <section aria-labelledby="local-heading">
          <h2 id="local-heading">Local</h2>
          <ul className="host-list">
            {shells.map((s) => (
              <li key={s.id}>
                <button type="button" className="host" onClick={() => props.onOpenShell(s.id)}>
                  <span className="host-name">{s.label}</span>
                  <span className="host-meta">This PC</span>
                </button>
              </li>
            ))}
          </ul>
        </section>

        <div className="section-head">
          <h2>Hosts</h2>
          <button type="button" className="link-button" onClick={props.onNew} disabled={!profiles?.ok}>
            + New Host
          </button>
        </div>

        {profiles && !profiles.ok && (
          <div className="notice" role="alert">
            <p>
              {profiles.problem.kind === 'newer'
                ? 'The profiles file was written by a newer version of Simpul Terminal.'
                : profiles.problem.kind === 'io'
                  ? 'The profiles file cannot be read.'
                  : 'The profiles file is damaged.'}{' '}
              It was not changed.
            </p>
            <p className="path">{profiles.problem.path}</p>
            {profiles.problem.kind !== 'io' && (
              <button type="button" onClick={props.onResetStore}>
                Move aside and start fresh…
              </button>
            )}
          </div>
        )}

        {profiles?.ok && profiles.profiles.length === 0 && <p className="muted">No hosts yet.</p>}
        {profiles?.ok && profiles.profiles.length > 0 && list.length === 0 && <p className="muted">No hosts match “{query}”.</p>}

        {groups.map((g) => (
          <section key={g || '(none)'} aria-label={g || 'Ungrouped'}>
            {(g || groups.length > 1) && <h3 className="group-heading">{g || 'Ungrouped'}</h3>}
            <ul className="host-list">
              {list
                .filter((p) => p.group === g)
                .toSorted((a, b) => a.name.localeCompare(b.name))
                .map((p) => (
                  <li key={p.id}>
                    <button
                      type="button"
                      className={`host${p.id === selectedId ? ' selected' : ''}`}
                      aria-pressed={p.id === selectedId}
                      onClick={() => props.onSelect(p.id)}
                      onDoubleClick={() => props.onConnect(p)}
                      onKeyDown={(e) => {
                        if (e.key === 'Enter') {
                          e.preventDefault();
                          props.onSelect(p.id);
                          props.onConnect(p);
                        }
                      }}
                    >
                      <span className="host-name">{p.name}</span>
                      <span className="host-meta">{hostLabel(p)}</span>
                    </button>
                    {p.id === selectedId && (
                      <div className="host-actions">
                        <button type="button" className="primary" onClick={() => props.onConnect(p)}>
                          Connect
                        </button>
                        <button type="button" onClick={() => props.onEdit(p)}>
                          Edit
                        </button>
                        <button type="button" onClick={() => props.onDelete(p)}>
                          Delete
                        </button>
                        <button type="button" onClick={() => props.onForgetKey(p)}>
                          Forget host key…
                        </button>
                      </div>
                    )}
                  </li>
                ))}
            </ul>
          </section>
        ))}
      </div>
    </aside>
  );
}
