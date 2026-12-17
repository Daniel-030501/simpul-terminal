import { app, BrowserWindow, clipboard, dialog, ipcMain, Menu, session, type IpcMainEvent, type IpcMainInvokeEvent, type WebContents } from 'electron';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import started from 'electron-squirrel-startup';
import {
  IPC,
  LIMITS,
  expectAnswer,
  expectBoolean,
  expectInt,
  expectOpenRequest,
  expectId,
  expectProfileInput,
  expectRemotePath,
  expectSshRequest,
  expectString,
  type ProfilesResult,
  type SessionStatus,
  type TransferStart,
  type TrustInfo,
} from '../shared/ipc';
import { isAppUrl } from './guard';
import { StoreError } from './jsonStore';
import { ProfileStore } from './profiles';
import { Prompter } from './prompts';
import { SessionRegistry, type SessionSink } from './sessions';
import { listShells, shellPath, spawnShell } from './shells';
import { runSmoke } from './smoke';
import { describeError, listDir, planDownload, planUpload, Transfers, type TransferPlan } from './sftp';
import { SshTransport } from './ssh';
import { canonicalEndpoint, trustFile, TrustStore } from './trust';

// Squirrel install/uninstall events: create/remove shortcuts, then quit.
if (started) app.quit();

const sessions = new SessionRegistry();
let mainWindow: BrowserWindow | null = null;

// Created after `ready` (userData is final then).
let profiles: ProfileStore;
let trust: TrustStore;
const MAX_KEY_BYTES = 256 * 1024;
/** Key paths the user picked in the native dialog this run; the renderer cannot invent one. */
const pickedKeyPaths = new Set<string>();

function sendTo(owner: number, channel: string, ...args: unknown[]) {
  const wc = mainWindow?.webContents;
  if (wc && !wc.isDestroyed() && wc.id === owner) wc.send(channel, ...args);
}

const transfers = new Transfers({
  progress: (owner, id, bytes) => sendTo(owner, IPC.sftpProgress, id, bytes),
  done: (owner, id, bytes, result) => sendTo(owner, IPC.sftpDone, id, bytes, result),
});
/** Folders last used in the upload/download dialogs (this run only). */
const lastDir = { upload: os.homedir(), download: path.join(os.homedir(), 'Downloads') };

const prompter = new Prompter({
  show: (owner, sessionId, promptId, prompt) => sendTo(owner, IPC.sshPrompt, sessionId, promptId, prompt),
  dismiss: (owner, promptId) => sendTo(owner, IPC.sshPromptDone, promptId),
});

function sinkFor(wc: WebContents): SessionSink {
  const send = (channel: string, ...args: unknown[]) => {
    if (!wc.isDestroyed()) wc.send(channel, ...args);
  };
  return {
    data: (id, data) => send(IPC.ptyData, id, data),
    status: (id, status: SessionStatus) => {
      send(IPC.sessionStatus, id, status);
      if (status.kind === 'failed' || status.kind === 'disconnected') void transfers.closeSession(wc.id, id, 'Connection closed');
      if (status.kind === 'failed') console.warn(`[ssh] session failed: ${status.reason}`); // reason is already redacted
    },
    exit: (id, code) => send(IPC.ptyExit, id, code),
  };
}

function storeProblem(err: unknown): ProfilesResult {
  if (err instanceof StoreError) return { ok: false, problem: { kind: err.kind, path: err.path } };
  throw err;
}

async function readKey(file: string): Promise<Buffer> {
  const stat = await fs.stat(file);
  if (!stat.isFile() || stat.size > MAX_KEY_BYTES) throw Object.assign(new Error('not a key file'), { code: 'EINVAL' });
  return fs.readFile(file);
}

const NO_SFTP = 'The server did not start SFTP for this account';

/** The SSH transport behind an owned, connected session. */
function sshOf(owner: number, sessionId: string): SshTransport {
  const t = sessions.transport(owner, sessionId);
  if (!(t instanceof SshTransport) || !t.isConnected) throw new Error('not a connected ssh session');
  return t;
}

async function offerTransfer(owner: number, sessionId: string, ssh: SshTransport, plan: () => Promise<TransferPlan>): Promise<TransferStart> {
  try {
    return transfers.offer(owner, sessionId, await plan());
  } catch (err) {
    return { kind: 'error', reason: ssh.isConnected ? describeError(err) : 'Connection closed' };
  }
}

async function profileOrThrow(id: string) {
  const p = await profiles.get(id);
  if (!p) throw new Error('unknown profile');
  return p;
}

const appUrl = MAIN_WINDOW_VITE_DEV_SERVER_URL
  ? MAIN_WINDOW_VITE_DEV_SERVER_URL
  : pathToFileURL(path.join(__dirname, `../renderer/${MAIN_WINDOW_VITE_NAME}/index.html`)).href;

/** Only our own window's top frame, showing our own page, may call main. */
function assertSender(e: IpcMainEvent | IpcMainInvokeEvent): number {
  const frame = e.senderFrame;
  const win = mainWindow;
  if (!win || win.isDestroyed() || e.sender !== win.webContents || frame !== win.webContents.mainFrame) {
    throw new Error('untrusted sender');
  }
  if (!isAppUrl(frame.url, appUrl)) throw new Error('untrusted sender url');
  return e.sender.id;
}

function reject(channel: string, err: unknown) {
  // Never log payloads: they may contain typed secrets.
  console.warn(`[ipc] rejected ${channel}: ${err instanceof Error ? err.message : 'error'}`);
}

function handle(channel: string, fn: (owner: number, args: unknown[]) => unknown) {
  ipcMain.handle(channel, async (e, ...args) => {
    try {
      return await fn(assertSender(e), args);
    } catch (err) {
      reject(channel, err);
      // Only the message crosses IPC; the cause stays in main.
      throw new Error(`${channel} rejected`, { cause: err });
    }
  });
}

function on(channel: string, fn: (owner: number, args: unknown[]) => void) {
  ipcMain.on(channel, (e, ...args) => {
    try {
      fn(assertSender(e), args);
    } catch (err) {
      reject(channel, err);
    }
  });
}

function registerIpc() {
  handle(IPC.shellsList, () => listShells());

  handle(IPC.ptyOpen, (owner, [req]) => {
    const { shell, cols, rows } = expectOpenRequest(req);
    const file = shellPath(shell);
    if (!file) throw new Error('shell not available');
    return sessions.open(owner, spawnShell(file, ['-NoLogo'], cols, rows), sinkFor(mainWindow!.webContents));
  });

  // SSH connects to a stored profile only: the renderer never supplies host, user or key path here.
  handle(IPC.sshOpen, async (owner, [req]) => {
    const { profileId, cols, rows } = expectSshRequest(req);
    const p = await profileOrThrow(profileId);
    return sessions.open(
      owner,
      (sessionId) =>
        new SshTransport({ host: p.host, port: p.port, username: p.username, auth: p.auth, keyPath: p.keyPath }, cols, rows, {
          trust,
          readKey,
          ask: (prompt, signal) => prompter.ask(owner, sessionId, prompt, signal),
        }),
      sinkFor(mainWindow!.webContents),
    );
  });
  on(IPC.sshAnswer, (owner, [promptId, value]) => prompter.answer(owner, expectId(promptId), expectAnswer(value)));

  handle(IPC.profilesList, async (): Promise<ProfilesResult> => {
    try {
      return { ok: true, profiles: await profiles.list() };
    } catch (err) {
      return storeProblem(err);
    }
  });
  handle(IPC.profilesSave, async (_owner, [input, id]) => {
    const clean = expectProfileInput(input);
    const existing = id == null ? undefined : await profileOrThrow(expectId(id));
    if (clean.keyPath && clean.keyPath !== existing?.keyPath && !pickedKeyPaths.has(clean.keyPath)) {
      throw new Error('key path was not chosen in the file dialog');
    }
    return profiles.save(clean, existing?.id);
  });
  // Deleting a profile never touches open sessions or saved host keys.
  handle(IPC.profilesDelete, (_owner, [id]) => profiles.remove(expectId(id)));
  // moveAside refuses a readable file, so neither reset can wipe healthy data.
  handle(IPC.profilesReset, () => profiles.file.moveAside());
  handle(IPC.keyPick, async () => {
    const sshDir = path.join(os.homedir(), '.ssh');
    const r = await dialog.showOpenDialog(mainWindow!, {
      title: 'Choose private key',
      defaultPath: sshDir,
      properties: ['openFile', 'dontAddToRecent', 'showHiddenFiles'],
    });
    const file = r.canceled ? undefined : r.filePaths[0];
    if (!file) return null;
    pickedKeyPaths.add(file);
    return file;
  });

  handle(IPC.trustGet, async (_owner, [id]): Promise<TrustInfo | null> => {
    const p = await profileOrThrow(expectId(id));
    const e = await trust.get(canonicalEndpoint(p.host, p.port));
    return e ? { host: p.host, port: p.port, keyType: e.keyType, fingerprint: e.fingerprint, addedAt: e.addedAt } : null;
  });
  // Explicit, separate from Connect: only removes the saved key; the next connection asks again.
  handle(IPC.trustForget, async (_owner, [id]) => {
    const p = await profileOrThrow(expectId(id));
    await trust.forget(canonicalEndpoint(p.host, p.port));
  });
  handle(IPC.trustReset, () => trust.file.moveAside());

  on(IPC.ptyWrite, (owner, [id, data]) =>
    sessions.write(owner, expectId(id), expectString(data, LIMITS.writeChars)),
  );
  on(IPC.ptyResize, (owner, [id, cols, rows]) =>
    sessions.resize(owner, expectId(id), expectInt(cols, LIMITS.cols), expectInt(rows, LIMITS.rows)),
  );
  on(IPC.ptyAck, (owner, [id, chars]) =>
    sessions.ack(owner, expectId(id), expectInt(chars, [0, LIMITS.ackChars])),
  );
  on(IPC.ptyClose, (owner, [id]) => {
    const sessionId = expectId(id);
    sessions.transport(owner, sessionId); // ownership check before anything async
    // Cancel transfers while the connection still works, so their temporary files can be removed.
    void transfers.closeSession(owner, sessionId, 'Cancelled because the tab was closed').finally(() => sessions.close(owner, sessionId));
  });

  // SFTP runs on the session's own connection, so its host key was verified at connect.
  handle(IPC.sftpList, async (owner, [id, dir]) => {
    const ssh = sshOf(owner, expectId(id));
    const where = expectRemotePath(dir);
    const sftp = await ssh.sftp().catch(() => undefined);
    if (!sftp) return { ok: false, reason: ssh.isConnected ? NO_SFTP : 'Connection closed' };
    try {
      return await listDir(sftp, where);
    } catch (err) {
      return { ok: false, reason: ssh.isConnected ? describeError(err) : 'Connection closed' };
    }
  });
  // Local paths come only from native dialogs shown here; the renderer names remote paths only.
  handle(IPC.sftpUpload, async (owner, [id, dir]): Promise<TransferStart> => {
    const sessionId = expectId(id);
    const remoteDir = expectRemotePath(dir);
    const ssh = sshOf(owner, sessionId);
    const sftp = await ssh.sftp().catch(() => undefined);
    if (!sftp) return { kind: 'error', reason: NO_SFTP };
    const r = await dialog.showOpenDialog(mainWindow!, { title: 'Upload file', defaultPath: lastDir.upload, properties: ['openFile', 'dontAddToRecent'] });
    const file = r.canceled ? undefined : r.filePaths[0];
    if (!file) return { kind: 'cancelled' };
    lastDir.upload = path.dirname(file);
    return offerTransfer(owner, sessionId, ssh, () => planUpload(sftp, file, remoteDir));
  });
  handle(IPC.sftpDownload, async (owner, [id, remote]): Promise<TransferStart> => {
    const sessionId = expectId(id);
    const remotePath = expectRemotePath(remote);
    const ssh = sshOf(owner, sessionId);
    const sftp = await ssh.sftp().catch(() => undefined);
    if (!sftp) return { kind: 'error', reason: NO_SFTP };
    const r = await dialog.showOpenDialog(mainWindow!, { title: 'Download to folder', defaultPath: lastDir.download, properties: ['openDirectory', 'createDirectory', 'dontAddToRecent'] });
    const folder = r.canceled ? undefined : r.filePaths[0];
    if (!folder) return { kind: 'cancelled' };
    lastDir.download = folder;
    return offerTransfer(owner, sessionId, ssh, () => planDownload(sftp, remotePath, folder));
  });
  handle(IPC.sftpResolve, (owner, [planId, overwrite]) => transfers.resolve(owner, expectId(planId), expectBoolean(overwrite)));
  on(IPC.sftpCancel, (owner, [id]) => transfers.cancel(owner, expectId(id)));

  handle(IPC.clipboardRead, () => clipboard.readText());
  on(IPC.clipboardWrite, (_owner, [text]) => clipboard.writeText(expectString(text, LIMITS.clipboardChars)));
}

function hardenSession() {
  session.defaultSession.setPermissionRequestHandler((_wc, _perm, cb) => cb(false));
  session.defaultSession.setPermissionCheckHandler(() => false);
}

app.on('web-contents-created', (_e, contents) => {
  contents.setWindowOpenHandler(() => ({ action: 'deny' }));
  contents.on('will-navigate', (e) => {
    if (!isAppUrl(e.url, appUrl)) e.preventDefault();
  });
  contents.on('will-redirect', (e) => e.preventDefault());
  contents.on('will-attach-webview', (e) => e.preventDefault());
});

function createWindow() {
  const win = new BrowserWindow({
    width: 1280,
    height: 800,
    minWidth: 720,
    minHeight: 480,
    title: 'Simpul Terminal',
    backgroundColor: '#171D1C',
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      sandbox: true,
      nodeIntegration: false,
      webSecurity: true,
      spellcheck: false,
    },
  });
  mainWindow = win;
  const ownerId = win.webContents.id;

  // Any teardown or reload of the page orphans its terminals: kill them.
  win.webContents.on('did-start-navigation', (details) => {
    if (details.isMainFrame && !details.isSameDocument) sessions.closeOwner(ownerId);
  });
  const closeOwner = () => {
    void transfers.closeOwner(ownerId, 'Cancelled because the window closed');
    sessions.closeOwner(ownerId);
  };
  win.webContents.on('render-process-gone', closeOwner);
  win.webContents.once('destroyed', closeOwner);
  // Running transfers: ask, then cancel them while connections still work, then close.
  let transfersSettled = false;
  win.on('close', (e) => {
    const n = transfers.count(ownerId);
    if (transfersSettled || n === 0) return;
    e.preventDefault();
    void dialog
      .showMessageBox(win, {
        type: 'warning',
        title: 'Simpul Terminal',
        message: `${n} file transfer${n > 1 ? 's are' : ' is'} still running.`,
        detail: 'Closing cancels them and removes their temporary files.',
        buttons: ['Keep open', 'Cancel transfers and close'],
        defaultId: 0,
        cancelId: 0,
        noLink: true,
      })
      .then(async ({ response }) => {
        if (response !== 1 || win.isDestroyed()) return;
        await transfers.closeOwner(ownerId, 'Cancelled because the window closed');
        transfersSettled = true;
        win.close();
      });
  });
  win.on('closed', () => {
    if (mainWindow === win) mainWindow = null;
  });
  win.once('ready-to-show', () => win.show());

  void win.loadURL(appUrl);
}

if (!started && process.argv.includes('--smoke-pty')) {
  void runSmoke((line) => console.log(`[smoke-pty] ${line}`)).then((code) => app.exit(code));
} else if (!started && !app.requestSingleInstanceLock()) {
  // One instance per userData: each instance caches profiles.json and host-trust.json, so a second
  // one would overwrite the first one's saves. Hand over to the running window instead.
  app.quit();
} else if (!started) {
  app.on('second-instance', () => {
    if (!mainWindow) return;
    if (mainWindow.isMinimized()) mainWindow.restore();
    mainWindow.focus();
  });
  app.enableSandbox();
  // Packaged builds get no default menu (no reload/devtools); terminal shortcuts are handled in the renderer.
  if (app.isPackaged) Menu.setApplicationMenu(null);

  void app.whenReady().then(() => {
    const data = app.getPath('userData');
    profiles = new ProfileStore(path.join(data, 'profiles.json'));
    trust = new TrustStore(trustFile(path.join(data, 'host-trust.json')));
    hardenSession();
    registerIpc();
    createWindow();
  });

  app.on('window-all-closed', () => app.quit());
  // will-quit, not before-quit: a quit first closes the window, whose close handler asks about
  // running transfers and cancels them while their connections still work.
  app.on('will-quit', () => sessions.closeAll());
}
