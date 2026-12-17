import { useEffect, useLayoutEffect, useRef, useState, type FormEvent } from 'react';
import { Terminal } from '@xterm/xterm';
import { FitAddon } from '@xterm/addon-fit';
import '@xterm/xterm/css/xterm.css';
import { LIMITS, type HostKeyMismatch, type ShellId, type SshPrompt } from '../shared/ipc';
import { chunkText, keyAction, needsPasteConfirm } from './terminalInput';

export type TabTarget = { kind: 'local'; shell: ShellId } | { kind: 'ssh'; profileId: string };

export type TabStatus =
  | { kind: 'starting'; attention?: boolean }
  | { kind: 'running' }
  | { kind: 'exited'; code: number }
  | { kind: 'disconnected'; reason: string }
  | { kind: 'failed'; reason: string; hostKey?: HostKeyMismatch; trustStoreBroken?: boolean };

interface Props {
  target: TabTarget;
  active: boolean;
  onStatus(status: TabStatus): void;
  /** The main-process session id, once the session exists (SFTP uses it). */
  onSession?(id: string): void;
  confirmPaste(text: string): Promise<boolean>;
}

const THEME = {
  background: '#111615',
  foreground: '#EAF0EC',
  cursor: '#9DE0C0',
  cursorAccent: '#111615',
  selectionBackground: '#9DE0C04D',
};

interface OpenPrompt {
  promptId: string;
  prompt: SshPrompt;
}

export function TerminalView({ target, active, onStatus, onSession, confirmPaste }: Props) {
  const host = useRef<HTMLDivElement>(null);
  const termRef = useRef<{ term: Terminal; fit: () => void } | null>(null);
  const [prompt, setPrompt] = useState<OpenPrompt | null>(null);
  // Callbacks change every render; the terminal and its session are created once per mount.
  const props = useRef({ onStatus, onSession, confirmPaste });
  useLayoutEffect(() => {
    props.current = { onStatus, onSession, confirmPaste };
  });

  useEffect(() => {
    const el = host.current!;
    const api = window.simpul;
    const term = new Terminal({
      fontFamily: getComputedStyle(document.documentElement).getPropertyValue('--mono'), // styles.css
      fontSize: 14,
      scrollback: 5000,
      cursorBlink: true,
      theme: THEME,
      // Remote OSC 8 links would otherwise show xterm's own confirm() and try window.open (denied
      // in main). Remote output never opens anything.
      linkHandler: { activate: () => undefined },
    });
    const fitAddon = new FitAddon();
    term.loadAddon(fitAddon);
    term.open(el);
    const fit = () => {
      if (el.clientWidth > 0 && el.clientHeight > 0) fitAddon.fit();
    };
    fit();
    termRef.current = { term, fit };

    let id: string | undefined;
    let disposed = false;
    const note = (text: string, color = 90) => term.write(`\r\n\x1b[${color}m[${text}]\x1b[0m\r\n`);

    const paste = async (text: string) => {
      if (!text || !id) return;
      if (needsPasteConfirm(text)) {
        const ok = await props.current.confirmPaste(text);
        // Refocus after React has removed the dialog, which otherwise leaves focus on <body>.
        requestAnimationFrame(() => term.focus());
        if (!ok || !id) return;
      }
      term.paste(text);
    };

    const subs = [
      api.pty.onData((sid, data) => {
        if (sid === id) term.write(data, () => api.pty.ack(sid, data.length));
      }),
      api.pty.onStatus((sid, s) => {
        if (sid !== id) return;
        if (s.kind === 'connecting') props.current.onStatus({ kind: 'starting' });
        else if (s.kind === 'connected') {
          props.current.onStatus({ kind: 'running' });
          term.focus();
        } else {
          setPrompt(null);
          note(s.reason, s.kind === 'failed' ? 31 : 90);
          props.current.onStatus(s);
        }
      }),
      api.pty.onExit((sid, code) => {
        if (sid !== id) return;
        id = undefined;
        // SSH reports its end through status; only local shells report an exit code.
        if (target.kind === 'local') {
          note(`Process exited with code ${code}`);
          props.current.onStatus({ kind: 'exited', code });
        }
      }),
      api.ssh.onPrompt((sid, promptId, p) => {
        if (sid !== id) return;
        setPrompt({ promptId, prompt: p });
        props.current.onStatus({ kind: 'starting', attention: true });
      }),
      api.ssh.onPromptDone((promptId) => setPrompt((cur) => (cur?.promptId === promptId ? null : cur))),
    ];
    const input = term.onData((data) => {
      if (id) for (const part of chunkText(data, LIMITS.writeChars)) api.pty.write(id, part);
    });
    const resize = term.onResize(({ cols, rows }) => {
      if (id) api.pty.resize(id, cols, rows);
    });

    term.attachCustomKeyEventHandler((e) => {
      const action = keyAction(e, term.hasSelection());
      if (action === 'pass') return true;
      if (e.type === 'keydown') {
        e.preventDefault();
        if (action === 'copy') {
          if (term.hasSelection()) api.clipboard.writeText(term.getSelection());
          term.clearSelection();
        } else {
          void api.clipboard.readText().then(paste);
        }
      }
      return false;
    });

    // Every other paste route (context or Edit menu) arrives as a DOM paste event: take it
    // before xterm does so multiline confirmation cannot be bypassed.
    const onPaste = (e: ClipboardEvent) => {
      e.preventDefault();
      e.stopImmediatePropagation();
      void paste(e.clipboardData?.getData('text/plain') ?? '');
    };
    el.addEventListener('paste', onPaste, true);

    let resizeTimer: ReturnType<typeof setTimeout> | undefined;
    const observer = new ResizeObserver(() => {
      clearTimeout(resizeTimer);
      resizeTimer = setTimeout(fit, 50);
    });
    observer.observe(el);

    // The open reply always arrives before this session's first event (same IPC pipe; main emits
    // output from a timer and SSH status from setImmediate), so nothing is missed before `id = sid`.
    const size = { cols: term.cols, rows: term.rows };
    const opened = target.kind === 'local' ? api.pty.open({ shell: target.shell, ...size }) : api.ssh.open({ profileId: target.profileId, ...size });
    opened.then(
      (sid) => {
        if (disposed) return api.pty.close(sid);
        id = sid;
        props.current.onSession?.(sid);
        if (target.kind === 'local') props.current.onStatus({ kind: 'running' });
      },
      () => {
        if (disposed) return;
        const reason = target.kind === 'local' ? 'Could not start the shell' : 'Could not start the connection. The profile may have been deleted.';
        note(reason, 31);
        props.current.onStatus({ kind: 'failed', reason });
      },
    );

    return () => {
      disposed = true;
      if (id) api.pty.close(id);
      id = undefined;
      clearTimeout(resizeTimer);
      observer.disconnect();
      el.removeEventListener('paste', onPaste, true);
      for (const off of subs) off();
      input.dispose();
      resize.dispose();
      term.dispose();
      termRef.current = null;
    };
    // `target` is the tab's own object and never changes; Reconnect remounts with a new key.
  }, [target]);

  useEffect(() => {
    if (!active) return;
    const frame = requestAnimationFrame(() => {
      termRef.current?.fit();
      if (!prompt) termRef.current?.term.focus();
    });
    return () => cancelAnimationFrame(frame);
  }, [active, prompt]);

  const answer = (value: boolean | string | null) => {
    if (!prompt) return;
    window.simpul.ssh.answer(prompt.promptId, value);
    setPrompt(null);
    requestAnimationFrame(() => termRef.current?.term.focus());
  };

  return (
    <div className="terminal-wrap">
      <div className="terminal-host" ref={host} />
      {prompt && <PromptCard key={prompt.promptId} prompt={prompt.prompt} autoFocus={active} onAnswer={answer} />}
    </div>
  );
}

// Secret inputs stop at LIMITS.secretChars: main drops a longer answer as an invalid payload, which
// would leave the prompt waiting until it times out. OpenSSH refuses passwords over 1024 anyway.
function PromptCard({ prompt, autoFocus, onAnswer }: { prompt: SshPrompt; autoFocus: boolean; onAnswer(v: boolean | string | null): void }) {
  const [secret, setSecret] = useState('');
  const submit = (e: FormEvent) => {
    e.preventDefault();
    onAnswer(prompt.kind === 'hostkey' ? true : secret);
    setSecret('');
  };
  return (
    <form className="prompt-card" role="dialog" aria-labelledby="prompt-title" onSubmit={submit}>
      {prompt.kind === 'hostkey' && (
        <>
          <h2 id="prompt-title">Trust this host?</h2>
          <p>
            First connection to <strong>{`${prompt.host}:${prompt.port}`}</strong>. Compare this {prompt.keyType} fingerprint with the one shown on the
            server console (<code>ssh-keygen -lf /etc/ssh/ssh_host_*_key.pub</code>) before you trust it.
          </p>
          <code className="fingerprint">{prompt.fingerprint}</code>
        </>
      )}
      {prompt.kind === 'password' && (
        <>
          <h2 id="prompt-title">Password for {`${prompt.user}@${prompt.host}`}</h2>
          {prompt.retry && <p className="warning-text">The password was not accepted. Try again.</p>}
          <label>
            Password
            <input type="password" autoComplete="off" autoFocus={autoFocus} maxLength={LIMITS.secretChars} value={secret} onChange={(e) => setSecret(e.target.value)} />
          </label>
        </>
      )}
      {prompt.kind === 'passphrase' && (
        <>
          <h2 id="prompt-title">Passphrase for private key</h2>
          <p className="path">{prompt.keyPath}</p>
          {prompt.retry && <p className="warning-text">The passphrase is wrong. Try again.</p>}
          <label>
            Passphrase
            <input type="password" autoComplete="off" autoFocus={autoFocus} maxLength={LIMITS.secretChars} value={secret} onChange={(e) => setSecret(e.target.value)} />
          </label>
        </>
      )}
      <div className="dialog-actions">
        <button type="button" autoFocus={autoFocus && prompt.kind === 'hostkey'} onClick={() => onAnswer(prompt.kind === 'hostkey' ? false : null)}>
          Cancel
        </button>
        <button type="submit" className="primary">
          {prompt.kind === 'hostkey' ? 'Trust and connect' : 'Sign in'}
        </button>
      </div>
    </form>
  );
}
