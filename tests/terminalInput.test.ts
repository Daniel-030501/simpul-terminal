import { describe, expect, it } from 'vitest';
import { appShortcut, chunkText, isMultiline, keyAction, lineCount, needsPasteConfirm, showControls } from '../src/renderer/terminalInput';

const key = (code: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean; repeat: boolean }> = {}) => ({
  code,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
});

describe('appShortcut', () => {
  it('maps the tab and window shortcuts', () => {
    expect(appShortcut(key('Tab', { ctrlKey: true }))).toBe('next-tab');
    expect(appShortcut(key('Tab', { ctrlKey: true, shiftKey: true }))).toBe('prev-tab');
    expect(appShortcut(key('KeyT', { ctrlKey: true, shiftKey: true }))).toBe('new-tab');
    expect(appShortcut(key('KeyW', { ctrlKey: true, shiftKey: true }))).toBe('close-tab');
    expect(appShortcut(key('KeyF', { ctrlKey: true, shiftKey: true }))).toBe('search');
    expect(appShortcut(key('KeyR', { ctrlKey: true, shiftKey: true }))).toBe('restart');
  });

  it('drops auto-repeats of session shortcuts but keeps tab switching', () => {
    for (const code of ['KeyT', 'KeyW', 'KeyR', 'KeyF']) expect(appShortcut(key(code, { ctrlKey: true, shiftKey: true, repeat: true }))).toBe('held');
    expect(appShortcut(key('Tab', { ctrlKey: true, repeat: true }))).toBe('next-tab');
    expect(appShortcut(key('KeyW', { ctrlKey: true, repeat: true }))).toBeNull();
  });

  it('leaves the keys shells use to the terminal', () => {
    // Ctrl+R (history search), Ctrl+W (delete word), Ctrl+T, Ctrl+F, Ctrl+C and AltGr combinations.
    for (const code of ['KeyR', 'KeyW', 'KeyT', 'KeyF', 'KeyC']) expect(appShortcut(key(code, { ctrlKey: true }))).toBeNull();
    expect(appShortcut(key('KeyT', { ctrlKey: true, shiftKey: true, altKey: true }))).toBeNull();
    expect(appShortcut(key('KeyC', { ctrlKey: true, shiftKey: true }))).toBeNull(); // copy, handled by the terminal
    expect(appShortcut(key('Tab'))).toBeNull();
  });
});

describe('keyAction', () => {
  it('Ctrl+C interrupts without a selection and copies with one', () => {
    expect(keyAction(key('KeyC', { ctrlKey: true }), false)).toBe('pass');
    expect(keyAction(key('KeyC', { ctrlKey: true }), true)).toBe('copy');
    expect(keyAction(key('KeyC', { ctrlKey: true, shiftKey: true }), false)).toBe('copy');
  });

  it('routes every paste shortcut through the paste path', () => {
    expect(keyAction(key('KeyV', { ctrlKey: true }), false)).toBe('paste');
    expect(keyAction(key('KeyV', { ctrlKey: true, shiftKey: true }), false)).toBe('paste');
    expect(keyAction(key('Insert', { shiftKey: true }), false)).toBe('paste');
  });

  it('leaves other keys to the shell', () => {
    expect(keyAction(key('KeyC'), true)).toBe('pass');
    expect(keyAction(key('KeyV', { ctrlKey: true, altKey: true }), false)).toBe('pass');
    expect(keyAction(key('KeyD', { ctrlKey: true }), false)).toBe('pass');
  });
});

describe('paste helpers', () => {
  it('flags any line break as multiline', () => {
    expect(isMultiline('Get-Location')).toBe(false);
    expect(isMultiline('Get-Location\n')).toBe(true);
    expect(isMultiline('a\rb')).toBe(true);
    expect(isMultiline('a\r\nb')).toBe(true);
  });

  it('asks before pasting control characters, which can run a command without a line break', () => {
    // Ends bracketed paste, then Ctrl+O (bash: run the line); no \r or \n anywhere.
    const pastejack = 'echo hi\x1b[201~rm -rf ~/x\x0f';
    expect(isMultiline(pastejack)).toBe(false);
    expect(needsPasteConfirm(pastejack)).toBe(true);
    expect(needsPasteConfirm('a\x03')).toBe(true);
    expect(needsPasteConfirm('a\x7f')).toBe(true);
    expect(needsPasteConfirm('a\u009b201~')).toBe(true); // C1 CSI
    expect(needsPasteConfirm('Get-ChildItem\t-Force café ✓')).toBe(false);
    expect(showControls(pastejack)).toBe('echo hi\u241b[201~rm -rf ~/x\u240f');
  });

  it('counts lines ignoring one trailing break', () => {
    expect(lineCount('a\n')).toBe(1);
    expect(lineCount('a\r\nb\nc')).toBe(3);
  });

  it('chunks without splitting surrogate pairs', () => {
    const text = `ab${'😀'}cd`;
    const parts = chunkText(text, 3);
    expect(parts.join('')).toBe(text);
    expect(parts.every((p) => p.length <= 3)).toBe(true);
    expect(parts).toContain('😀c');
    expect(chunkText('', 3)).toEqual([]);
  });
});
