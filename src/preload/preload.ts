// Sandboxed preload: exposes only specific operations, never ipcRenderer itself.
import { contextBridge, ipcRenderer, type IpcRendererEvent } from 'electron';
import { IPC, type SimpulApi } from '../shared/ipc';

function subscribe<A extends unknown[]>(channel: string, cb: (...args: A) => void): () => void {
  const listener = (_e: IpcRendererEvent, ...args: unknown[]) => cb(...(args as A));
  ipcRenderer.on(channel, listener);
  return () => {
    ipcRenderer.removeListener(channel, listener);
  };
}

const api: SimpulApi = {
  shells: { list: () => ipcRenderer.invoke(IPC.shellsList) },
  pty: {
    open: (req) => ipcRenderer.invoke(IPC.ptyOpen, req),
    write: (id, data) => ipcRenderer.send(IPC.ptyWrite, id, data),
    resize: (id, cols, rows) => ipcRenderer.send(IPC.ptyResize, id, cols, rows),
    ack: (id, chars) => ipcRenderer.send(IPC.ptyAck, id, chars),
    close: (id) => ipcRenderer.send(IPC.ptyClose, id),
    onData: (cb) => subscribe(IPC.ptyData, cb),
    onExit: (cb) => subscribe(IPC.ptyExit, cb),
    onStatus: (cb) => subscribe(IPC.sessionStatus, cb),
  },
  ssh: {
    open: (req) => ipcRenderer.invoke(IPC.sshOpen, req),
    onPrompt: (cb) => subscribe(IPC.sshPrompt, cb),
    onPromptDone: (cb) => subscribe(IPC.sshPromptDone, cb),
    answer: (promptId, value) => ipcRenderer.send(IPC.sshAnswer, promptId, value),
  },
  profiles: {
    list: () => ipcRenderer.invoke(IPC.profilesList),
    save: (input, id) => ipcRenderer.invoke(IPC.profilesSave, input, id ?? null),
    remove: (id) => ipcRenderer.invoke(IPC.profilesDelete, id),
    reset: () => ipcRenderer.invoke(IPC.profilesReset),
    pickKey: () => ipcRenderer.invoke(IPC.keyPick),
  },
  trust: {
    get: (profileId) => ipcRenderer.invoke(IPC.trustGet, profileId),
    forget: (profileId) => ipcRenderer.invoke(IPC.trustForget, profileId),
    reset: () => ipcRenderer.invoke(IPC.trustReset),
  },
  sftp: {
    list: (sessionId, path) => ipcRenderer.invoke(IPC.sftpList, sessionId, path),
    upload: (sessionId, remoteDir) => ipcRenderer.invoke(IPC.sftpUpload, sessionId, remoteDir),
    download: (sessionId, remotePath) => ipcRenderer.invoke(IPC.sftpDownload, sessionId, remotePath),
    resolve: (planId, overwrite) => ipcRenderer.invoke(IPC.sftpResolve, planId, overwrite),
    cancel: (transferId) => ipcRenderer.send(IPC.sftpCancel, transferId),
    onProgress: (cb) => subscribe(IPC.sftpProgress, cb),
    onDone: (cb) => subscribe(IPC.sftpDone, cb),
  },
  clipboard: {
    readText: () => ipcRenderer.invoke(IPC.clipboardRead),
    writeText: (text) => ipcRenderer.send(IPC.clipboardWrite, text),
  },
};

contextBridge.exposeInMainWorld('simpul', api);
