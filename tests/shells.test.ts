import { describe, expect, it } from 'vitest';
import { childEnv } from '../src/main/shells';

describe('shell environment', () => {
  it("drops pwsh 7 module folders and ELECTRON_* but keeps Windows PowerShell's", () => {
    const env = childEnv({
      PSModulePath: [
        'C:\\Users\\lab\\Documents\\PowerShell\\Modules',
        'C:\\Program Files\\PowerShell\\Modules',
        'c:\\program files\\windowsapps\\microsoft.powershell_7.7.1.0_x64__8wekyb3d8bbwe\\Modules',
        'C:\\Program Files\\PowerShell\\7\\Modules',
        'C:\\Users\\lab\\Documents\\WindowsPowerShell\\Modules',
        'C:\\Program Files\\WindowsPowerShell\\Modules',
        'C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules',
        'D:\\Tools\\Modules',
      ].join(';'),
      ELECTRON_RUN_AS_NODE: '1',
      Path: 'C:\\WINDOWS',
    });
    expect((env.PSModulePath ?? '').split(';')).toEqual([
      'C:\\Users\\lab\\Documents\\WindowsPowerShell\\Modules',
      'C:\\Program Files\\WindowsPowerShell\\Modules',
      'C:\\WINDOWS\\system32\\WindowsPowerShell\\v1.0\\Modules',
      'D:\\Tools\\Modules',
    ]);
    expect(env).not.toHaveProperty('ELECTRON_RUN_AS_NODE');
    expect(env.Path).toBe('C:\\WINDOWS');
  });
});
