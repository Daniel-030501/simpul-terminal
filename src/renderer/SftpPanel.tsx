import { useCallback, useEffect, useRef, useState, type FormEvent, type ReactNode } from 'react';
import type { RemoteEntry, TransferInfo, TransferResult, TransferStart } from '../shared/ipc';

export interface TransferView {
  info: TransferInfo;
  tabKey: string;
  bytes: number;
  result?: TransferResult;
}

export interface ConfirmRequest {
  title: string;
  body: ReactNode;
  confirmLabel: string;
  danger?: boolean;
}

interface Props {
  sessionId: string | undefined;
  connected: boolean;
  transfers: TransferView[];
  onStarted(info: TransferInfo): void;
  onClearFinished(): void;
  onHide(): void;
  confirm(c: ConfirmRequest): Promise<boolean>;
  announce(text: string): void;
}

export function formatBytes(n: number): string {
  if (n < 1024) return `${n} B`;
  const units = ['KB', 'MB', 'GB', 'TB'];
  let v = n / 1024;
  let i = 0;
  while (v >= 1024 && i < units.length - 1) {
    v /= 1024;
    i++;
  }
  return `${v < 10 ? v.toFixed(1) : Math.round(v)} ${units[i]}`;
}

const failed = (reason: string): TransferStart => ({ kind: 'error', reason });

export function SftpPanel({ sessionId, connected, transfers, onStarted, onClearFinished, onHide, confirm, announce }: Props) {
  const [cwd, setCwd] = useState<string | null>(null);
  const [pathInput, setPathInput] = useState('');
  const [listing, setListing] = useState<{ entries: RemoteEntry[]; truncated: boolean } | null>(null);
  const [error, setError] = useState<string | null>(null);
  const [loading, setLoading] = useState(false);
  const [selected, setSelected] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);
  // Blocks a second click before React re-renders the disabled buttons.
  const busyRef = useRef(false);
  const cwdRef = useRef<string | null>(null);
  const seq = useRef(0);

  const open = useCallback(
    async (dir: string) => {
      if (!sessionId) return;
      const n = ++seq.current;
      setLoading(true);
      const r = await window.simpul.sftp.list(sessionId, dir).catch(() => ({ ok: false as const, reason: 'Could not reach the server' }));
      if (n !== seq.current) return; // a newer navigation won
      setLoading(false);
      if (!r.ok) {
        setError(r.reason);
        return;
      }
      cwdRef.current = r.path;
      setError(null);
      setCwd(r.path);
      setPathInput(r.path);
      setListing({ entries: r.entries, truncated: r.truncated });
      setSelected(null);
    },
    [sessionId],
  );

  // (Re)connected: show the last folder again, or the home folder.
  useEffect(() => {
    if (connected && sessionId) void open(cwdRef.current ?? '.');
  }, [connected, sessionId, open]);

  // A finished upload into this folder shows up without a manual refresh.
  const uploadedHere = transfers.filter((t) => t.info.direction === 'upload' && t.result?.ok && parentOf(t.info.to) === cwd).length;
  useEffect(() => {
    if (uploadedHere && cwdRef.current) void open(cwdRef.current);
  }, [uploadedHere, open]);

  const join = (name: string) => (cwd === '/' ? `/${name}` : `${cwd}/${name}`);

  const begin = async (request: () => Promise<TransferStart>) => {
    if (busyRef.current || !sessionId) return;
    busyRef.current = true;
    setBusy(true);
    setNotice(null);
    try {
      let r = await request().catch(() => failed('The request failed'));
      if (r.kind === 'conflict') {
        const c = r;
        const ok = await confirm({
          title: `Replace “${c.name}”?`,
          body: (
            <>
              <p>
                A file with this name already exists {c.where === 'remote' ? 'on the server' : 'in the chosen folder'}. It is replaced only after the new file has
                arrived completely.
              </p>
              <dl className="facts">
                <dt>Existing</dt>
                <dd>
                  {formatBytes(c.existing.size)}, modified {new Date(c.existing.mtime).toLocaleString()}
                </dd>
                <dt>New</dt>
                <dd>{formatBytes(c.incoming.size)}</dd>
              </dl>
            </>
          ),
          confirmLabel: 'Replace',
          danger: true,
        });
        r = await window.simpul.sftp.resolve(c.planId, ok).catch(() => failed('The request failed'));
      }
      if (r.kind === 'started') {
        onStarted(r.transfer);
        announce(`${r.transfer.direction === 'upload' ? 'Uploading' : 'Downloading'} ${r.transfer.name}`);
      } else if (r.kind === 'error') {
        setNotice(r.reason);
        announce(r.reason);
      }
    } finally {
      busyRef.current = false;
      setBusy(false);
    }
  };

  const upload = () => cwd && void begin(() => window.simpul.sftp.upload(sessionId!, cwd));
  const download = (name: string) => void begin(() => window.simpul.sftp.download(sessionId!, join(name)));

  const activate = (e: RemoteEntry) => {
    if (e.kind === 'dir') void open(join(e.name));
    else if (e.kind === 'file') download(e.name);
  };

  const go = (e: FormEvent) => {
    e.preventDefault();
    if (pathInput.trim()) void open(pathInput.trim());
  };

  const selectedEntry = listing?.entries.find((e) => e.name === selected);
  const finished = transfers.filter((t) => t.result).length;
  const usable = connected && !!sessionId;

  return (
    <aside className="files" aria-label="Files">
      <div className="files-head">
        <h2>Files</h2>
        <button type="button" className="tab-close" aria-label="Hide files" title="Hide files" onClick={onHide}>
          ×
        </button>
      </div>

      {!usable ? (
        <p className="files-state">{sessionId ? 'Not connected. Reconnect to browse files.' : 'Connecting…'}</p>
      ) : (
        <>
          <form className="files-path" onSubmit={go}>
            <input aria-label="Remote folder" value={pathInput} spellCheck={false} onChange={(e) => setPathInput(e.target.value)} />
          </form>
          <div className="files-toolbar">
            <button type="button" disabled={!cwd || cwd === '/' || loading} onClick={() => cwd && void open(`${cwd}/..`)} aria-label="Parent folder" title="Parent folder">
              Up
            </button>
            <button type="button" disabled={!cwd || loading} onClick={() => cwd && void open(cwd)}>
              Refresh
            </button>
            <button type="button" disabled={!cwd || busy} onClick={upload}>
              Upload…
            </button>
            <button type="button" className="primary" disabled={selectedEntry?.kind !== 'file' || busy} onClick={() => selected && download(selected)}>
              Download…
            </button>
          </div>
          {notice && (
            <p className="files-notice" role="alert">
              {notice}
            </p>
          )}
          <div className="files-list" aria-busy={loading}>
            {error ? (
              <div className="files-state">
                <p>Cannot open folder: {error}</p>
                <button type="button" onClick={() => void open(cwd ?? '.')}>
                  Retry
                </button>
              </div>
            ) : !listing ? (
              <p className="files-state">Loading…</p>
            ) : listing.entries.length === 0 ? (
              <p className="files-state">This folder is empty</p>
            ) : (
              <ul aria-label={`Contents of ${cwd}`}>
                {listing.entries.map((e) => (
                  <li key={e.name}>
                    <button
                      type="button"
                      className={`file-row${selected === e.name ? ' selected' : ''}`}
                      aria-pressed={selected === e.name}
                      title={e.kind === 'dir' ? 'Open folder (Enter)' : e.kind === 'file' ? 'Download (Enter)' : undefined}
                      onClick={() => setSelected(e.name)}
                      onDoubleClick={() => activate(e)}
                      onKeyDown={(ev) => {
                        if (ev.key !== 'Enter') return;
                        ev.preventDefault();
                        setSelected(e.name);
                        activate(e);
                      }}
                    >
                      <span className={`file-kind ${e.kind}`} aria-hidden="true" />
                      <span className="file-name">
                        {e.name}
                        {e.kind === 'dir' ? '/' : ''}
                      </span>
                      {e.link && <span className="file-meta">link</span>}
                      <span className="file-meta">{e.kind === 'file' ? formatBytes(e.size) : e.kind === 'other' ? 'other' : ''}</span>
                    </button>
                  </li>
                ))}
              </ul>
            )}
            {listing?.truncated && <p className="files-state small">Showing the first {listing.entries.length} items.</p>}
          </div>
        </>
      )}

      {transfers.length > 0 && (
        <section className="transfers" aria-label="Transfers">
          <div className="section-head">
            <h2>Transfers</h2>
            {finished > 0 && (
              <button type="button" className="link-button" onClick={onClearFinished}>
                Clear finished
              </button>
            )}
          </div>
          <ul>
            {/* Newest first: a failure and its leftover file must not scroll out of view. */}
            {transfers.toReversed().map((t) => (
              <TransferRow key={t.info.id} t={t} />
            ))}
          </ul>
        </section>
      )}
    </aside>
  );
}

function parentOf(p: string) {
  const i = p.lastIndexOf('/');
  return i <= 0 ? '/' : p.slice(0, i);
}

function TransferRow({ t }: { t: TransferView }) {
  const { info, bytes, result } = t;
  const verb = info.direction === 'upload' ? 'Upload' : 'Download';
  let state: string;
  if (!result) state = `${formatBytes(bytes)} of ${formatBytes(info.total)}`;
  else if (result.ok) state = 'Done';
  else if (result.cancelled) state = 'Cancelled';
  else state = `Failed: ${result.reason}`;
  return (
    <li className={`transfer${result && !result.ok && !result.cancelled ? ' failed' : ''}`}>
      <div className="transfer-line">
        <span className="file-meta">{verb}</span>
        <span className="file-name" title={`${info.from} → ${info.to}`}>
          {info.name}
        </span>
        {!result && (
          <button type="button" className="link-button" aria-label={`Cancel ${verb.toLowerCase()} of ${info.name}`} onClick={() => window.simpul.sftp.cancel(info.id)}>
            Cancel
          </button>
        )}
      </div>
      {!result && <progress max={info.total || 1} value={info.total ? bytes : 0} aria-label={`${verb} progress for ${info.name}`} />}
      <p className="transfer-state">{state}</p>
      {result && !result.ok && result.leftover && (
        <p className="warning-text small">
          Temporary file left {result.leftover.where === 'remote' ? 'on the server' : 'on this computer'}: <code className="path">{result.leftover.path}</code>
        </p>
      )}
    </li>
  );
}
