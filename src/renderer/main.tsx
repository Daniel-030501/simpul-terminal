import '@fontsource-variable/jetbrains-mono/index.css';
import { createRoot } from 'react-dom/client';
import type { SimpulApi } from '../shared/ipc';
import { App } from './App';
import './styles.css';

declare global {
  interface Window {
    simpul: SimpulApi;
  }
}

// xterm measures the cell size once, when a terminal opens: load the bundled font first,
// or columns are measured with the fallback font. A failed load still renders (Cascadia Mono).
void document.fonts
  .load('14px "JetBrains Mono Variable"')
  .catch(() => undefined)
  .then(() => createRoot(document.getElementById('root')!).render(<App />));
