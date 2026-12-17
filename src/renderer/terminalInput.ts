// Pure keyboard/paste rules for the terminal; no DOM so they can be unit tested.

export type KeyAction = 'pass' | 'copy' | 'paste';

interface KeyLike {
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
  repeat?: boolean;
}

/** Ctrl+C copies only when text is selected; otherwise it reaches the shell as an interrupt. */
export function keyAction(e: KeyLike, hasSelection: boolean): KeyAction {
  if (e.altKey || e.metaKey) return 'pass';
  if (e.ctrlKey && e.code === 'KeyC') return e.shiftKey || hasSelection ? 'copy' : 'pass';
  if (e.ctrlKey && e.code === 'KeyV') return 'paste';
  if (e.shiftKey && !e.ctrlKey && e.code === 'Insert') return 'paste';
  return 'pass';
}

/** `held`: an auto-repeat of a shortcut that opens, closes or restarts a session; it is dropped. */
export type AppShortcut = 'next-tab' | 'prev-tab' | 'new-tab' | 'close-tab' | 'search' | 'restart' | 'held';

/**
 * Window-level shortcuts, taken before the terminal sees the key. Only Ctrl+Tab and Ctrl+Shift
 * combinations: a shell gets nothing distinct from those, so terminal input is not lost.
 */
export function appShortcut(e: KeyLike): AppShortcut | null {
  if (!e.ctrlKey || e.altKey || e.metaKey) return null;
  if (e.code === 'Tab') return e.shiftKey ? 'prev-tab' : 'next-tab';
  if (!e.shiftKey) return null;
  const action = ({ KeyT: 'new-tab', KeyW: 'close-tab', KeyF: 'search', KeyR: 'restart' } as Record<string, AppShortcut>)[e.code];
  // A held key would open dozens of shells or close every tab, and its repeats must not reach the shell either.
  return action && e.repeat ? 'held' : (action ?? null);
}

export function isMultiline(text: string): boolean {
  return /[\r\n]/.test(text);
}

// C0/C1 controls and DEL except tab and line breaks. xterm pastes them unchanged, so one "line" can
// still end bracketed paste (ESC [201~) and run a command (Ctrl+O, Ctrl+M) without a line break.
// oxlint-disable-next-line no-control-regex -- matching control characters is the point
const CONTROL = /[\0-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f]/g;

export function hasControlChars(text: string): boolean {
  return text.search(CONTROL) >= 0;
}

/** Makes control characters visible in a preview (ESC as ␛, DEL as ␡, C1 as �). */
export function showControls(text: string): string {
  return text.replace(CONTROL, (c) => {
    const code = c.charCodeAt(0);
    return code < 0x20 ? String.fromCharCode(0x2400 + code) : code === 0x7f ? '\u2421' : '\ufffd';
  });
}

/** Multiline text and text with control characters are shown to the user before they are sent. */
export function needsPasteConfirm(text: string): boolean {
  return isMultiline(text) || hasControlChars(text);
}

export function lineCount(text: string): number {
  return text.replace(/(\r\n|\r|\n)$/, '').split(/\r\n|\r|\n/).length;
}

/** Splits text for IPC size limits without cutting a UTF-16 surrogate pair. */
export function chunkText(text: string, max: number): string[] {
  const out: string[] = [];
  let i = 0;
  while (i < text.length) {
    let end = Math.min(i + max, text.length);
    const last = text.charCodeAt(end - 1);
    if (end < text.length && end - i > 1 && last >= 0xd800 && last <= 0xdbff) end -= 1;
    out.push(text.slice(i, end));
    i = end;
  }
  return out;
}
