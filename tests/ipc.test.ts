import { describe, expect, it } from 'vitest';
import { LIMITS, PayloadError, expectBoolean, expectInt, expectOpenRequest, expectId, expectRemotePath, expectString } from '../src/shared/ipc';
import { isAppUrl } from '../src/main/guard';

describe('IPC payload validation', () => {
  it('accepts remote paths up to the limit and refuses empty, NUL, oversized or non-string ones', () => {
    expect(expectRemotePath('/home/ü ✓/a b')).toBe('/home/ü ✓/a b');
    expect(expectRemotePath('/'.padEnd(LIMITS.remotePathChars, 'a'))).toHaveLength(LIMITS.remotePathChars);
    for (const bad of ['', '/etc/passwd\0.txt', '/'.padEnd(LIMITS.remotePathChars + 1, 'a'), 42, null]) {
      expect(() => expectRemotePath(bad)).toThrow(PayloadError);
    }
    expect(expectBoolean(false)).toBe(false);
    expect(() => expectBoolean('true')).toThrow(PayloadError);
  });

  it('accepts a well-formed open request', () => {
    expect(expectOpenRequest({ shell: 'powershell', cols: 80, rows: 24 })).toEqual({ shell: 'powershell', cols: 80, rows: 24 });
  });

  it.each([
    null,
    'powershell',
    { shell: 'cmd', cols: 80, rows: 24 },
    { shell: 'C:\\Windows\\System32\\cmd.exe', cols: 80, rows: 24 },
    { shell: 'powershell', cols: 0, rows: 24 },
    { shell: 'powershell', cols: 80, rows: 301 },
    { shell: 'powershell', cols: 80.5, rows: 24 },
    { shell: 'powershell', cols: '80', rows: 24 },
  ])('rejects open request %j', (req) => {
    expect(() => expectOpenRequest(req)).toThrow(PayloadError);
  });

  it('validates session ids as UUIDs', () => {
    expect(expectId('0b4f6a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5b')).toBeTypeOf('string');
    for (const bad of ['', '1', 42, null, '../x', '0b4f6a8e-1c2d-4e5f-8a9b-0c1d2e3f4a5bX']) {
      expect(() => expectId(bad)).toThrow(PayloadError);
    }
  });

  it('caps string size and type', () => {
    expect(expectString('a'.repeat(LIMITS.writeChars), LIMITS.writeChars)).toHaveLength(LIMITS.writeChars);
    expect(() => expectString('a'.repeat(LIMITS.writeChars + 1), LIMITS.writeChars)).toThrow(PayloadError);
    expect(() => expectString(Buffer.from('x'), 10)).toThrow(PayloadError);
  });

  it('checks integer ranges', () => {
    expect(expectInt(2, LIMITS.cols)).toBe(2);
    expect(() => expectInt(1, LIMITS.cols)).toThrow(PayloadError);
    expect(() => expectInt(Number.NaN, LIMITS.cols)).toThrow(PayloadError);
  });
});

describe('isAppUrl (sender and navigation guard)', () => {
  const file = 'file:///C:/Users/x/AppData/Local/SimpulTerminal/app-0.1.0/resources/app.asar/.vite/renderer/main_window/index.html';

  it('accepts only the bundled index.html in packaged mode', () => {
    expect(isAppUrl(file, file)).toBe(true);
    expect(isAppUrl(`${file}#tab`, file)).toBe(true);
    expect(isAppUrl('file:///C:/Users/x/Downloads/evil.html', file)).toBe(false);
    expect(isAppUrl('https://example.com/', file)).toBe(false);
  });

  it('accepts only the dev server origin in dev mode', () => {
    const dev = 'http://localhost:5173';
    expect(isAppUrl('http://localhost:5173/', dev)).toBe(true);
    expect(isAppUrl('http://localhost:5174/', dev)).toBe(false);
    expect(isAppUrl('http://evil.localhost:5173/', dev)).toBe(false);
    expect(isAppUrl('not a url', dev)).toBe(false);
  });
});
