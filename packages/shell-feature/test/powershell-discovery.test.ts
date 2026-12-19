import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { exists, exec } = vi.hoisted(() => ({ exists: vi.fn(), exec: vi.fn() }));
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>(), existsSync: exists }));
vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>(), execSync: exec }));

const standardPwsh = String.raw`C:\Program Files\PowerShell\7\pwsh.exe`;
const pathDir = String.raw`D:\Tools\PowerShell`;
const pathPwsh = `${pathDir}\\pwsh.exe`;
const sysPs = String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`;

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.stubEnv('AGENTDEV_POWERSHELL_PATH', undefined);
  vi.stubEnv('PATH', String.raw`C:\Windows\System32;D:\Tools\PowerShell`);
  exists.mockReset().mockReturnValue(false);
  exec.mockReset().mockReturnValue('');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('PowerShell discovery', () => {
  it('uses a valid configured path without scanning or spawning', async () => {
    const { findPowerShellPath } = await import('../src/powershell.js');
    exists.mockReturnValue(true);
    expect(findPowerShellPath('configured.exe')).toBe('configured.exe');
    expect(exec).not.toHaveBeenCalled();
  });

  it('finds pwsh by scanning PATH without spawning where', async () => {
    const { findPowerShellPath } = await import('../src/powershell.js');
    exists.mockImplementation(p => p === pathPwsh || p === standardPwsh);
    expect(findPowerShellPath()).toBe(pathPwsh);
    expect(exec).not.toHaveBeenCalled();
  });

  it('falls back to the standard pwsh install location when PATH has no pwsh', async () => {
    const { findPowerShellPath } = await import('../src/powershell.js');
    vi.stubEnv('PATH', String.raw`C:\Windows\System32`);
    exists.mockImplementation(p => p === standardPwsh);
    expect(findPowerShellPath()).toBe(standardPwsh);
    expect(exec).not.toHaveBeenCalled();
  });

  it('uses Windows PowerShell 5.1 system path when no pwsh exists, without spawning', async () => {
    const { findPowerShellPath } = await import('../src/powershell.js');
    vi.stubEnv('PATH', String.raw`C:\Windows\System32`);
    exists.mockImplementation(p => p === sysPs);
    expect(findPowerShellPath()).toBe(sysPs);
    expect(exec).not.toHaveBeenCalled();
  });

  it('only spawns where as a last resort', async () => {
    const { findPowerShellPath } = await import('../src/powershell.js');
    vi.stubEnv('PATH', String.raw`C:\Windows\System32`);
    const otherPwsh = String.raw`E:\Portable\PowerShell\pwsh.exe`;
    exec.mockReturnValue(`${otherPwsh}\r\n`);
    exists.mockImplementation(p => p === otherPwsh);
    expect(findPowerShellPath()).toBe(otherPwsh);
    expect(exec.mock.calls.map(([command]) => command)).toEqual(['where pwsh']);
  });
});
