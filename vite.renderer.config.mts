import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';

// index.html carries the production CSP. The dev server needs inline scripts (React refresh
// preamble) and a websocket for HMR, so only `vite serve` relaxes it.
const DEV_CSP =
  "default-src 'self'; script-src 'self' 'unsafe-inline'; style-src 'self' 'unsafe-inline'; " +
  "img-src 'self' data:; font-src 'self'; connect-src 'self' ws://localhost:*; " +
  "object-src 'none'; base-uri 'none'; form-action 'none'";

const devCsp = (): Plugin => ({
  name: 'simpul-dev-csp',
  apply: 'serve',
  transformIndexHtml: (html) =>
    html.replace(/(http-equiv="Content-Security-Policy"\s+content=")[^"]*"/, `$1${DEV_CSP}"`),
});

export default defineConfig({
  plugins: [react(), devCsp()],
});
