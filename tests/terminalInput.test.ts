import { describe, expect, it } from 'vitest';
import { chunkText, isMultiline, keyAction, lineCount } from '../src/renderer/terminalInput';

const key = (code: string, mods: Partial<{ ctrlKey: boolean; shiftKey: boolean; altKey: boolean; metaKey: boolean }> = {}) => ({
  code,
  ctrlKey: false,
  shiftKey: false,
  altKey: false,
  metaKey: false,
  ...mods,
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
