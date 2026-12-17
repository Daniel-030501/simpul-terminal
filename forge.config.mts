import type { ForgeConfig } from '@electron-forge/shared-types';
import { MakerSquirrel } from '@electron-forge/maker-squirrel';
import { VitePlugin } from '@electron-forge/plugin-vite';
import { FusesPlugin } from '@electron-forge/plugin-fuses';
import { FuseV1Options, FuseVersion } from '@electron/fuses';

// The Vite plugin normally ships only `/.vite`. node-pty is external (native), so it is
// shipped too, minus debug symbols, tests, sources and non-Windows prebuilds.
const NODE_PTY = '/node_modules/node-pty';
const keepNodePty = (file: string): boolean => {
  if (file === '/node_modules' || file === NODE_PTY) return true;
  if (!file.startsWith(`${NODE_PTY}/`)) return false;
  const rel = file.slice(NODE_PTY.length + 1);
  if (rel.endsWith('.pdb') || rel.endsWith('.map') || rel.endsWith('.test.js')) return false;
  return (
    rel === 'package.json' ||
    rel === 'LICENSE' ||
    rel === 'lib' ||
    rel.startsWith('lib/') ||
    rel === 'prebuilds' ||
    rel === 'prebuilds/win32-x64' ||
    rel.startsWith('prebuilds/win32-x64/')
  );
};

const config: ForgeConfig = {
  packagerConfig: {
    name: 'Simpul Terminal',
    executableName: 'SimpulTerminal',
    icon: 'assets/brand/Simpul-Terminal',
    appCopyright: 'Simpul Terminal',
    win32metadata: { CompanyName: 'Simpul Terminal', ProductName: 'Simpul Terminal' },
    // node-pty loads .node files, conpty.dll, OpenConsole.exe and a worker script from disk.
    asar: { unpack: '**/node_modules/node-pty/**' },
    // The bundled JetBrains Mono (OFL-1.1) must ship with its license: lands in resources/.
    extraResource: ['assets/fonts/JetBrainsMono-OFL.txt'],
    ignore: (file: string) => !(file === '' || file.startsWith('/.vite') || keepNodePty(file)),
  },
  // node-pty 1.1.0 ships N-API prebuilds (ABI-stable across Electron versions). Rebuilding needs
  // VS Build Tools + Python, which this project deliberately does not require.
  rebuildConfig: { onlyModules: [] },
  makers: [
    new MakerSquirrel({
      name: 'SimpulTerminal',
      // Squirrel writes this into Setup.exe as its product name and description (default: package.json description).
      description: 'Simpul Terminal',
      setupExe: 'SimpulTerminal-Setup.exe',
      setupIcon: 'assets/brand/Simpul-Terminal.ico',
      noMsi: true,
    }),
  ],
  plugins: [
    new VitePlugin({
      build: [
        { entry: 'src/main/main.ts', config: 'vite.main.config.mts', target: 'main' },
        { entry: 'src/preload/preload.ts', config: 'vite.preload.config.mts', target: 'preload' },
      ],
      renderer: [{ name: 'main_window', config: 'vite.renderer.config.mts' }],
    }),
    new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    }),
  ],
};

export default config;
