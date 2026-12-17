import { useCallback, useEffect, useLayoutEffect, useRef, useState, type KeyboardEvent as ReactKeyboardEvent, type ReactNode } from 'react';
import type { ProfilesResult, ShellId, ShellInfo, TransferInfo } from '../shared/ipc';
import type { Profile } from '../shared/profile';
import logoUrl from '../../assets/brand/Simpul-Terminal.svg';
import { ConfirmDialog, type ConfirmProps } from './Dialogs';
import { ProfileForm } from './ProfileForm';
import { SftpPanel, type ConfirmRequest, type TransferView } from './SftpPanel';
import { Sidebar, hostLabel } from './Sidebar';
import { TerminalView, type TabStatus, type TabTarget } from './TerminalView';
import { appShortcut, hasControlChars, lineCount, showControls, type AppShortcut } from './terminalInput';

interface Tab {
  key: string;
  target: TabTarget;
  title: string;
  /** user@host for SSH, "Local" for shells. */
  detail: string;
  status: TabStatus;
  /** Bumped by Reconnect: a new mount and a new session, never a reused one. */
  attempt: number;
  /** Main-process session id of the current attempt. */
  sessionId?: string;
  /** Files (SFTP) panel shown. */
  files: boolean;
}

type Confirm = Omit<ConfirmProps, 'onDone'> & { onConfirm(): void | Promise<void>; onCancel?(): void };

function statusText(t: Tab): string {
  const s = t.status;
  const ssh = t.target.kind === 'ssh';
  switch (s.kind) {
    case 'starting':
      return s.attention ? 'Needs input' : ssh ? 'Connecting' : 'Starting';
    case 'running':
      return ssh ? 'Connected' : 'Running';
    case 'exited':
      return `Exited (${s.code})`;
    case 'disconnected':
      return 'Disconnected';
    case 'failed':
      return 'Failed';
  }
}

/** The session is over: Reconnect (SSH) or Restart (local) starts a new one. */
const hasEnded = (t: Tab) => t.status.kind === 'failed' || t.status.kind === 'disconnected' || t.status.kind === 'exited';

export function App() {
  const [shells, setShells] = useState<ShellInfo[]>([]);
  const [profiles, setProfiles] = useState<ProfilesResult | null>(null);
  const [query, setQuery] = useState('');
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [editing, setEditing] = useState<{ profile?: Profile } | null>(null);
  const [confirm, setConfirm] = useState<Confirm | null>(null);
  const [tabs, setTabs] = useState<Tab[]>([]);
  const [activeKey, setActiveKey] = useState<string | null>(null);
  const [pastePending, setPastePending] = useState<{ text: string; title: string; resolve(ok: boolean): void } | null>(null);
  const [announcement, setAnnouncement] = useState('');
  const [transfers, setTransfers] = useState<TransferView[]>([]);
  const tabsRef = useRef(tabs);
  const transfersRef = useRef(transfers);
  useLayoutEffect(() => {
    tabsRef.current = tabs;
    transfersRef.current = transfers;
  }, [tabs, transfers]);

  const reloadProfiles = useCallback(async () => setProfiles(await window.simpul.profiles.list()), []);

  useEffect(() => {
    void window.simpul.shells.list().then(setShells);
    void window.simpul.profiles.list().then(setProfiles);
  }, []);

  const addTab = (target: TabTarget, title: string, detail: string) => {
    const same = tabsRef.current.filter((t) => t.title === title || t.title.startsWith(`${title} `)).length;
    const tab: Tab = { key: crypto.randomUUID(), target, title: same ? `${title} ${same + 1}` : title, detail, status: { kind: 'starting' }, attempt: 0, files: false };
    setTabs((ts) => [...ts, tab]);
    setActiveKey(tab.key);
  };

  const openShell = (shell: ShellId) => addTab({ kind: 'local', shell }, shells.find((s) => s.id === shell)?.label ?? 'PowerShell', 'Local');
  const connect = (p: Profile) => addTab({ kind: 'ssh', profileId: p.id }, p.name, hostLabel(p));

  const reconnect = (key: string) =>
    setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, attempt: t.attempt + 1, status: { kind: 'starting' } } : t)));

  const removeTab = useCallback((key: string) => {
    const ts = tabsRef.current;
    const i = ts.findIndex((t) => t.key === key);
    if (i < 0) return;
    const rest = ts.filter((t) => t.key !== key);
    setTabs(rest);
    setActiveKey((cur) => (cur === key ? (rest[Math.min(i, rest.length - 1)]?.key ?? null) : cur));
    // Running transfers stay listed until main reports how they ended.
    setTransfers((all) => all.filter((x) => x.tabKey !== key || !x.result));
    setAnnouncement(`${ts[i]!.title} closed`);
  }, []);

  const setSession = useCallback((key: string, sessionId: string) => setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, sessionId } : t))), []);
  const toggleFiles = (key: string) => setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, files: !t.files } : t)));
  const addTransfer = (tabKey: string, info: TransferInfo) => setTransfers((all) => [...all, { info, tabKey, bytes: 0 }]);
  const clearFinished = (tabKey: string) => setTransfers((all) => all.filter((x) => x.tabKey !== tabKey || !x.result));

  const setStatus = useCallback((key: string, status: TabStatus) => {
    const tab = tabsRef.current.find((t) => t.key === key);
    if (tab && status.kind !== 'running') setAnnouncement(`${tab.title}: ${statusText({ ...tab, status })}`);
    setTabs((ts) => ts.map((t) => (t.key === key ? { ...t, status } : t)));
  }, []);

  const confirmPaste = useCallback((title: string, text: string) => new Promise<boolean>((resolve) => setPastePending({ text, title, resolve })), []);

  const confirmRef = useRef<Confirm | null>(null);
  // A dialog that replaces an open one cancels it, so whoever awaits that answer stops waiting.
  const ask = useCallback((c: Confirm | null) => {
    const prev = confirmRef.current;
    confirmRef.current = c;
    setConfirm(c);
    if (prev && c) prev.onCancel?.();
  }, []);
  const confirmAsync = useCallback(
    (c: ConfirmRequest) => new Promise<boolean>((resolve) => ask({ ...c, onConfirm: () => resolve(true), onCancel: () => resolve(false) })),
    [ask],
  );

  // Closing a tab cancels its transfers (main removes their temporary files first): ask before that.
  const closeTab = (key: string) => {
    const tab = tabsRef.current.find((t) => t.key === key);
    const running = transfersRef.current.filter((x) => x.tabKey === key && !x.result).length;
    if (!tab || running === 0) return removeTab(key);
    ask({
      title: `Close ${tab.title}?`,
      body: <p>{running === 1 ? 'A file transfer is' : `${running} file transfers are`} still running. Closing the tab cancels and cleans up the unfinished files.</p>,
      confirmLabel: 'Cancel transfers and close',
      danger: true,
      onConfirm: () => removeTab(key),
    });
  };

  useEffect(() => {
    const offProgress = window.simpul.sftp.onProgress((id, bytes) => setTransfers((all) => all.map((x) => (x.info.id === id ? { ...x, bytes } : x))));
    const offDone = window.simpul.sftp.onDone((id, bytes, result) => {
      // A tiny transfer can finish before React has rendered the row that `addTransfer` queued,
      // so the result is always applied through the queue and the ref is only used to describe it.
      const t = transfersRef.current.find((x) => x.info.id === id);
      const tabOpen = !t || tabsRef.current.some((tab) => tab.key === t.tabKey);
      setTransfers((all) => (tabOpen ? all.map((x) => (x.info.id === id ? { ...x, bytes, result } : x)) : all.filter((x) => x.info.id !== id)));
      if (!t) return;
      const verb = t.info.direction === 'upload' ? 'Upload' : 'Download';
      setAnnouncement(result.ok ? `${verb} of ${t.info.name} finished` : `${verb} of ${t.info.name}: ${result.reason}`);
      // The tab is gone, so its panel cannot show what was left behind.
      if (!tabOpen && !result.ok && result.leftover) {
        ask({
          title: 'Temporary file left behind',
          body: (
            <>
              <p>
                The {t.info.direction} of “{t.info.name}” stopped ({result.reason}) and its temporary file could not be removed{' '}
                {result.leftover.where === 'remote' ? 'from the server' : 'from this computer'}:
              </p>
              <code className="path">{result.leftover.path}</code>
            </>
          ),
          confirmLabel: 'OK',
          onConfirm: () => undefined,
        });
      }
    });
    return () => {
      offProgress();
      offDone();
    };
  }, [ask]);

  const deleteProfile = (p: Profile) => {
    const open = tabsRef.current.filter((t) => t.target.kind === 'ssh' && t.target.profileId === p.id).length;
    ask({
      title: `Delete “${p.name}”?`,
      body: <p>{open ? `${open} open session${open > 1 ? 's stay' : ' stays'} open until you close ${open > 1 ? 'them' : 'it'}. ` : ''}The saved host key is kept.</p>,
      confirmLabel: 'Delete',
      danger: true,
      onConfirm: async () => {
        await window.simpul.profiles.remove(p.id);
        if (selectedId === p.id) setSelectedId(null);
        await reloadProfiles();
        setAnnouncement(`${p.name} deleted`);
      },
    });
  };

  const forgetKey = async (profileId: string, name: string) => {
    const info = await window.simpul.trust.get(profileId).catch(() => undefined);
    if (info === undefined) {
      ask({ title: 'Host keys unavailable', body: <p>The trusted host keys file could not be read, so nothing was changed. Connect to {name} to see the problem and reset it.</p>, confirmLabel: 'OK', onConfirm: () => undefined });
      return;
    }
    if (!info) {
      ask({ title: 'No saved host key', body: <p>There is no trusted host key for {name} yet.</p>, confirmLabel: 'OK', onConfirm: () => undefined });
      return;
    }
    ask({
      title: `Forget the host key for ${info.host}:${info.port}?`,
      body: (
        <>
          <p>The next connection will show the server's key and ask you to trust it again. This does not connect.</p>
          <p className="muted small">Saved {info.keyType} key, trusted {new Date(info.addedAt).toLocaleString()}:</p>
          <code className="fingerprint">{info.fingerprint}</code>
        </>
      ),
      confirmLabel: 'Forget key',
      danger: true,
      onConfirm: async () => {
        await window.simpul.trust.forget(profileId);
        setAnnouncement(`Host key for ${info.host} forgotten`);
      },
    });
  };

  const resetTrustStore = () =>
    ask({
      title: 'Reset trusted host keys?',
      body: <p>The damaged file is kept next to the new one with “.corrupt” in its name. Every host will ask you to confirm its key again.</p>,
      confirmLabel: 'Reset',
      danger: true,
      onConfirm: async () => {
        await window.simpul.trust.reset();
        setAnnouncement('Trusted host keys reset');
      },
    });

  const resetProfiles = () =>
    ask({
      title: 'Start with an empty profiles file?',
      body: <p>The current file is renamed with “.corrupt” in its name and kept. Nothing is deleted.</p>,
      confirmLabel: 'Move aside',
      danger: true,
      onConfirm: async () => {
        await window.simpul.profiles.reset();
        await reloadProfiles();
      },
    });

  const active = tabs.find((t) => t.key === activeKey);
  const defaultShell: ShellId = 'powershell';
  const canOpenDefault = shells.some((s) => s.id === defaultShell);

  // Shortcuts work while the terminal has focus. The handler is registered once and reads the
  // latest state through this ref; it returns false to leave the key to the terminal.
  const searchRef = useRef<HTMLInputElement>(null);
  const shortcut = useRef<(a: AppShortcut) => boolean>(() => false);
  useLayoutEffect(() => {
    shortcut.current = (a) => {
      const ts = tabsRef.current;
      const i = ts.findIndex((t) => t.key === activeKey);
      const cur = ts[i];
      switch (a) {
        case 'next-tab':
        case 'prev-tab':
          if (ts.length < 2) return false;
          setActiveKey(ts[(i + (a === 'prev-tab' ? -1 : 1) + ts.length) % ts.length]!.key);
          return true;
        case 'new-tab':
          if (canOpenDefault) openShell(defaultShell);
          return canOpenDefault;
        case 'close-tab':
          if (cur) closeTab(cur.key);
          return !!cur;
        case 'search':
          searchRef.current?.focus();
          return true;
        case 'held':
          return true;
        case 'restart':
          // Only once the session has ended; otherwise the key goes to the shell.
          if (!cur || !hasEnded(cur)) return false;
          reconnect(cur.key);
          return true;
      }
    };
  });
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      const a = appShortcut(e);
      // An open dialog owns the keyboard.
      if (!a || document.querySelector('dialog[open]') || !shortcut.current(a)) return;
      e.preventDefault();
      e.stopPropagation();
    };
    window.addEventListener('keydown', onKey, true);
    return () => window.removeEventListener('keydown', onKey, true);
  }, []);

  // Many tabs scroll sideways: keep the active one in view (again when its status text changes
  // its width), and let the mouse wheel scroll them.
  const activeStatus = active ? statusText(active) : '';
  useEffect(() => {
    if (activeKey && activeStatus) document.getElementById(`tab-${activeKey}`)?.parentElement?.scrollIntoView({ block: 'nearest', inline: 'nearest' });
  }, [activeKey, activeStatus]);

  // Tab list keys (WAI-ARIA tabs, manual activation): arrows/Home/End move focus, Enter or Space
  // opens the tab, Delete closes it.
  const onTabKey = (e: ReactKeyboardEvent<HTMLButtonElement>, i: number) => {
    const n = tabs.length;
    const to = { ArrowRight: (i + 1) % n, ArrowLeft: (i - 1 + n) % n, Home: 0, End: n - 1 }[e.key];
    if (e.key === 'Delete') {
      if (!e.repeat) closeTab(tabs[i]!.key);
    }
    else if (to !== undefined) document.getElementById(`tab-${tabs[to]!.key}`)?.focus();
    else return;
    e.preventDefault();
  };
  const groups = profiles?.ok ? [...new Set(profiles.profiles.map((p) => p.group).filter(Boolean))].toSorted() : [];

  return (
    <div className="app">
      <Sidebar
        shells={shells}
        profiles={profiles}
        query={query}
        onQuery={setQuery}
        selectedId={selectedId}
        onSelect={setSelectedId}
        onOpenShell={openShell}
        onConnect={connect}
        onNew={() => setEditing({})}
        onEdit={(p) => setEditing({ profile: p })}
        onDelete={deleteProfile}
        onForgetKey={(p) => void forgetKey(p.id, p.name)}
        onResetStore={resetProfiles}
        searchRef={searchRef}
        onLeave={() => document.querySelector<HTMLElement>('[role=tabpanel]:not([hidden]) .xterm-helper-textarea')?.focus()}
      />

      <main className="workspace">
        <div className="tabbar">
          <div
            className="tabs"
            role="tablist"
            aria-label="Sessions"
            onWheel={(e) => {
              if (e.deltaY && !e.deltaX) e.currentTarget.scrollLeft += e.deltaY;
            }}
          >
            {tabs.map((t, i) => (
              <div key={t.key} className={`tab${t.key === activeKey ? ' active' : ''}`}>
                <button
                  type="button"
                  role="tab"
                  id={`tab-${t.key}`}
                  aria-selected={t.key === activeKey}
                  aria-controls={`panel-${t.key}`}
                  aria-keyshortcuts="Delete"
                  tabIndex={t.key === activeKey ? 0 : -1}
                  className="tab-label"
                  title={`${t.title} · ${t.detail}`}
                  onClick={() => setActiveKey(t.key)}
                  onKeyDown={(e) => onTabKey(e, i)}
                >
                  <span className={`dot ${t.status.kind}${t.status.kind === 'starting' && t.status.attention ? ' attention' : ''}`} aria-hidden="true" />
                  <span className="tab-title">{t.title}</span>
                  <span className="tab-status">{statusText(t)}</span>
                </button>
                {/* Keyboard users close with Delete on the tab or Ctrl+Shift+W, so the tab order stays short. */}
                <button type="button" className="tab-close" tabIndex={-1} aria-label={`Close ${t.title}`} title="Close (Ctrl+Shift+W)" onClick={() => closeTab(t.key)}>
                  ×
                </button>
              </div>
            ))}
          </div>
          {active?.target.kind === 'ssh' && (
            <button
              type="button"
              className="files-toggle"
              aria-pressed={active.files}
              title={active.files ? 'Hide files' : 'Show files (SFTP)'}
              disabled={!active.files && active.status.kind !== 'running'}
              onClick={() => toggleFiles(active.key)}
            >
              Files
            </button>
          )}
          <button
            type="button"
            className="icon-button"
            aria-label="Open PowerShell"
            aria-keyshortcuts="Control+Shift+T"
            title="Open PowerShell (Ctrl+Shift+T)"
            disabled={!canOpenDefault}
            onClick={() => openShell(defaultShell)}
          >
            +
          </button>
        </div>

        <div className="terminals">
          {tabs.length === 0 && (
            <div className="empty">
              <img src={logoUrl} alt="" width={56} height={56} />
              <p>No open sessions</p>
              <div className="empty-actions">
                <button type="button" onClick={() => setEditing({})} disabled={!profiles?.ok}>
                  New Host
                </button>
                <button type="button" className="primary" disabled={!canOpenDefault} onClick={() => openShell(defaultShell)}>
                  Open PowerShell
                </button>
              </div>
            </div>
          )}
          {tabs.map((t) => (
            <div key={t.key} id={`panel-${t.key}`} role="tabpanel" aria-labelledby={`tab-${t.key}`} className="panel" hidden={t.key !== activeKey}>
              <div className="panel-main">
                <TerminalView
                  key={t.attempt}
                  target={t.target}
                  active={t.key === activeKey}
                  onStatus={(s) => setStatus(t.key, s)}
                  onSession={(id) => setSession(t.key, id)}
                  confirmPaste={(text) => confirmPaste(t.title, text)}
                />
                {hasEnded(t) && (
                  <EndPanel
                    tab={t}
                    onReconnect={() => reconnect(t.key)}
                    onForgetKey={() => t.target.kind === 'ssh' && void forgetKey(t.target.profileId, t.title)}
                    onResetTrust={resetTrustStore}
                  />
                )}
              </div>
              {t.target.kind === 'ssh' && t.files && (
                <SftpPanel
                  sessionId={t.sessionId}
                  connected={t.status.kind === 'running'}
                  transfers={transfers.filter((x) => x.tabKey === t.key)}
                  onStarted={(info) => addTransfer(t.key, info)}
                  onClearFinished={() => clearFinished(t.key)}
                  onHide={() => toggleFiles(t.key)}
                  confirm={confirmAsync}
                  announce={setAnnouncement}
                />
              )}
            </div>
          ))}
        </div>

        <footer className="statusbar">
          {active ? (
            <span>
              {active.target.kind === 'ssh' ? `SSH · ${active.detail}` : `Local · ${active.title}`} · {statusText(active)}
            </span>
          ) : (
            <span>Ready</span>
          )}
        </footer>
      </main>

      <div className="sr-only" aria-live="polite">
        {announcement}
      </div>

      {editing && (
        <ProfileForm
          profile={editing.profile}
          groups={groups}
          onClose={() => setEditing(null)}
          onSaved={(p) => {
            setEditing(null);
            setSelectedId(p.id);
            setAnnouncement(`${p.name} saved`);
            void reloadProfiles();
          }}
        />
      )}

      {confirm && (
        <ConfirmDialog
          // A dialog replacing another is a new modal: focus and screen-reader announcement run again.
          key={confirm.title}
          {...confirm}
          onDone={(ok) => {
            ask(null);
            if (ok) void Promise.resolve(confirm.onConfirm()).catch(() => setAnnouncement('The change could not be saved'));
            else confirm.onCancel?.();
          }}
        />
      )}

      {pastePending && (
        <ConfirmDialog
          title={
            hasControlChars(pastePending.text)
              ? 'Paste text with control characters?'
              : lineCount(pastePending.text) === 1
                ? 'Paste text with a line break?'
                : `Paste ${lineCount(pastePending.text)} lines?`
          }
          confirmLabel="Paste"
          body={<PastePreview text={pastePending.text} title={pastePending.title} />}
          onDone={(ok) => {
            pastePending.resolve(ok);
            setPastePending(null);
          }}
        />
      )}
    </div>
  );
}

function PastePreview({ text, title }: { text: string; title: string }): ReactNode {
  const lines = lineCount(text);
  const preview = showControls(text.split(/\r\n|\r|\n/).slice(0, 6).join('\n')) + (lines > 6 ? '\n…' : '');
  return (
    <>
      <p>
        The text will be sent to <strong>{title}</strong>. Each line may run as a command.
        {hasControlChars(text) && ' It contains control characters (shown as ␛ and similar), which can run a command without a line break.'}
      </p>
      <pre className="paste-preview">{preview}</pre>
    </>
  );
}

function EndPanel({ tab, onReconnect, onForgetKey, onResetTrust }: { tab: Tab; onReconnect(): void; onForgetKey(): void; onResetTrust(): void }) {
  const s = tab.status;
  if (s.kind !== 'failed' && s.kind !== 'disconnected' && s.kind !== 'exited') return null;
  const hostKey = s.kind === 'failed' ? s.hostKey : undefined;
  const again = tab.target.kind === 'ssh' ? 'Reconnect' : 'Restart';
  const restart = (
    <button type="button" className={hostKey ? undefined : 'primary'} aria-keyshortcuts="Control+Shift+R" title={`${again} (Ctrl+Shift+R)`} onClick={onReconnect}>
      {again}
    </button>
  );
  return (
    <div className={`end-panel${s.kind === 'failed' ? ' failed' : ''}`} role="status">
      {hostKey ? (
        <>
          <p>
            <strong>Host key changed for {`${hostKey.host}:${hostKey.port}`}. Connection blocked before sign-in.</strong> This can mean the server was
            reinstalled, or that someone is intercepting the connection. Check with the server's administrator.
          </p>
          <dl className="fingerprints">
            <dt>Trusted</dt>
            <dd>
              <code>{hostKey.expected}</code>
            </dd>
            <dt>Presented ({hostKey.keyType})</dt>
            <dd>
              <code>{hostKey.actual}</code>
            </dd>
          </dl>
          <div className="dialog-actions start">
            <button type="button" onClick={onForgetKey}>
              Forget trusted key…
            </button>
            {restart}
          </div>
        </>
      ) : (
        <>
          <p>
            <strong>{s.kind === 'exited' ? 'Process exited' : s.kind === 'disconnected' ? 'Disconnected' : tab.target.kind === 'ssh' ? 'Connection failed' : 'Failed'}:</strong>{' '}
            {s.kind === 'exited' ? `code ${s.code}` : s.reason}
          </p>
          <div className="dialog-actions start">
            {s.kind === 'failed' && s.trustStoreBroken && (
              <button type="button" onClick={onResetTrust}>
                Reset trusted keys…
              </button>
            )}
            {restart}
          </div>
        </>
      )}
    </div>
  );
}
