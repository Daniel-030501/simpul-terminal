// Local shell detection and spawning through node-pty (ConPTY).
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import * as pty from 'node-pty';
import type { ShellId, ShellInfo } from '../shared/ipc';

const LABELS: Record<ShellId, string> = {
  powershell: 'Windows PowerShell',
  pwsh: 'PowerShell 7',
};

// Absolute paths only: a shell is never resolved through PATH or chosen by the renderer.
function candidates(id: ShellId): string[] {
  const env = process.env;
  if (id === 'powershell') {
    return [path.join(env.SystemRoot ?? 'C:\\Windows', 'System32', 'WindowsPowerShell', 'v1.0', 'powershell.exe')];
  }
  return [
    path.join(env.ProgramFiles ?? 'C:\\Program Files', 'PowerShell', '7', 'pwsh.exe'),
    ...(env.LOCALAPPDATA ? [path.join(env.LOCALAPPDATA, 'Microsoft', 'WindowsApps', 'pwsh.exe')] : []),
  ];
}

// lstat, not exists/stat: Store app execution aliases are reparse points that stat() refuses.
function present(file: string): boolean {
  try {
    fs.lstatSync(file);
    return true;
  } catch {
    return false;
  }
}

export function shellPath(id: ShellId): string | undefined {
  return candidates(id).find(present);
}

export function listShells(): ShellInfo[] {
  return (Object.keys(LABELS) as ShellId[])
    .filter((id) => shellPath(id))
    .map((id) => ({ id, label: LABELS[id] }));
}

/** PowerShell 7 module folders (`\PowerShell\…`, Store `\Microsoft.PowerShell_…\`), not `\WindowsPowerShell\`. */
const PS7_MODULES = /\\(powershell|microsoft\.powershell_[^\\]*)\\/i;

export function childEnv(source: NodeJS.ProcessEnv = process.env): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(source)) {
    // ELECTRON_* (e.g. ELECTRON_RUN_AS_NODE) would break Electron apps started from the shell.
    if (v === undefined || k.startsWith('ELECTRON_')) continue;
    // Started from pwsh 7, this app inherits its module folders. Windows PowerShell 5.1 would then
    // load pwsh's PSReadLine, which fails (and under a Restricted policy leaves no line editing).
    // pwsh adds its own folders back at startup.
    env[k] = /^psmodulepath$/i.test(k) ? v.split(';').filter((p) => !PS7_MODULES.test(p)).join(';') : v;
  }
  return env;
}

export function spawnShell(file: string, args: string[], cols: number, rows: number): pty.IPty {
  return pty.spawn(file, args, {
    name: 'xterm-256color',
    cols,
    rows,
    cwd: os.homedir(),
    env: childEnv(),
    useConpty: true,
    // The bundled conpty.dll path kills without child_process.fork(); fork would relaunch this
    // app because the RunAsNode fuse is off.
    useConptyDll: true,
  });
}
