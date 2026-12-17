// Runs the packaged or installed app with --smoke-pty and checks that node-pty works there.
// Usage: node scripts/smoke.mjs [path\to\SimpulTerminal.exe]
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';

const exe = path.resolve(process.argv[2] ?? 'out/Simpul Terminal-win32-x64/SimpulTerminal.exe');
if (!existsSync(exe)) {
  console.error(`Not found: ${exe}. Run "npm run package" first.`);
  process.exit(1);
}

const running = () =>
  spawnSync('tasklist', ['/FI', 'IMAGENAME eq SimpulTerminal.exe', '/FO', 'CSV', '/NH'], { encoding: 'utf8' })
    .stdout.split('\n')
    .filter((l) => l.includes('SimpulTerminal.exe')).length;

if (running() > 0) {
  console.error('Close all Simpul Terminal windows before running the smoke test.');
  process.exit(1);
}

const t0 = Date.now();
const r = spawnSync(exe, ['--smoke-pty'], { encoding: 'utf8', timeout: 60_000 });
console.log(r.stdout.trim());
if (r.stderr.trim()) console.error(r.stderr.trim());
console.log(`exit ${r.status} in ${Date.now() - t0} ms`);

// A relaunched app instance (e.g. from child_process.fork with RunAsNode off) would linger here.
await new Promise((res) => setTimeout(res, 6000));
const left = running();
if (left > 0) console.error(`${left} SimpulTerminal.exe process(es) still running after smoke test`);
process.exit(r.status === 0 && left === 0 ? 0 : 1);
