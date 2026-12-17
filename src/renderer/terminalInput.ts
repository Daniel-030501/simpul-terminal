// Pure keyboard/paste rules for the terminal; no DOM so they can be unit tested.

export type KeyAction = 'pass' | 'copy' | 'paste';

interface KeyLike {
  code: string;
  ctrlKey: boolean;
  shiftKey: boolean;
  altKey: boolean;
  metaKey: boolean;
}

/** Ctrl+C copies only when text is selected; otherwise it reaches the shell as an interrupt. */
export function keyAction(e: KeyLike, hasSelection: boolean): KeyAction {
  if (e.altKey || e.metaKey) return 'pass';
  if (e.ctrlKey && e.code === 'KeyC') return e.shiftKey || hasSelection ? 'copy' : 'pass';
  if (e.ctrlKey && e.code === 'KeyV') return 'paste';
  if (e.shiftKey && !e.ctrlKey && e.code === 'Insert') return 'paste';
  return 'pass';
}

export function isMultiline(text: string): boolean {
  return /[\r\n]/.test(text);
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
