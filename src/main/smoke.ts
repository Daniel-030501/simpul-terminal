// `--smoke-pty`: proves node-pty loads and runs inside the packaged/installed app, without UI.
// The command is fixed; the flag cannot run arbitrary input.
import { shellPath, spawnShell } from './shells';

// Built at runtime so the marker never appears in the command line or console title.
const SCRIPT = "Write-Output ('SIMPUL_' + 'PTY_OK ' + [char]0x00E9 + [char]0x2713)";
const MARKER = 'SIMPUL_PTY_OK é✓';

export function runSmoke(log: (line: string) => void): Promise<number> {
  const file = shellPath('powershell');
  if (!file) {
    log('powershell.exe not found');
    return Promise.resolve(1);
  }
  return new Promise((resolve) => {
    let out = '';
    let done = false;
    const p = spawnShell(file, ['-NoLogo', '-NoProfile', '-NonInteractive', '-Command', SCRIPT], 80, 24);
    const finish = (code: number, why: string) => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      log(`${why} (exit ${code})`);
      try {
        p.kill();
      } catch {
        // Already exited.
      }
      // Give ConPTY time to tear down before the process exits.
      setTimeout(() => resolve(code), 500);
    };
    const timer = setTimeout(() => finish(1, `timeout; output: ${JSON.stringify(out.slice(-300))}`), 15000);
    p.onData((d) => {
      out += d;
      if (out.includes(MARKER)) finish(0, 'marker received');
    });
    p.onExit(({ exitCode }) => {
      setTimeout(() => finish(1, `shell exited ${exitCode} without marker; output: ${JSON.stringify(out.slice(-300))}`), 200);
    });
  });
}
