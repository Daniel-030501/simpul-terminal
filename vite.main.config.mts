import { defineConfig } from 'vite';

// node-pty is a native module: keep it out of the bundle and load it from node_modules.
// ssh2 is bundled. Its optional natives (cpu-features, sshcrypto.node) are required inside
// try/catch; leaving them external and unshipped makes ssh2 use its pure-JS crypto.
export default defineConfig({
  build: { rollupOptions: { external: ['node-pty', 'cpu-features', /\.node$/] } },
});
