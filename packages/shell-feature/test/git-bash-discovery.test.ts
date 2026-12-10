import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { exists, exec } = vi.hoisted(() => ({ exists: vi.fn(), exec: vi.fn() }));
vi.mock('fs', async (importOriginal) => ({ ...await importOriginal<typeof import('fs')>(), existsSync: exists }));
vi.mock('child_process', async (importOriginal) => ({ ...await importOriginal<typeof import('child_process')>(), execSync: exec }));

const standardBash = String.raw`C:\Program Files\Git\bin\bash.exe`;
const pathBash = String.raw`D:\PortableGit\bin\bash.exe`;

beforeEach(() => {
  vi.resetModules();
  vi.spyOn(process, 'platform', 'get').mockReturnValue('win32');
  vi.stubEnv('AGENTDEV_GIT_BASH_PATH', undefined);
  exists.mockReset().mockReturnValue(false);
  exec.mockReset().mockReturnValue('');
});

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

describe('Git Bash discovery', () => {
  it('uses a valid manifest path before the environment and standard installs', async () => {
    const { findGitBashPath } = await import('../src/tools.js');
    vi.stubEnv('AGENTDEV_GIT_BASH_PATH', pathBash);
    exists.mockReturnValue(true);
    expect(findGitBashPath('configured.exe')).toBe('configured.exe');
    expect(exec).not.toHaveBeenCalled();
  });

  it.each([standardBash, pathBash])('does not spawn a lookup when %s is already installed', async (candidate) => {
    const { findGitBashPath } = await import('../src/tools.js');
    if (candidate === pathBash) vi.stubEnv('AGENTDEV_GIT_BASH_PATH', pathBash);
    exists.mockImplementation(p => p === candidate);
    expect(findGitBashPath()).toBe(candidate);
    expect(exec).not.toHaveBeenCalled();
  });

  it('ignores non-Git bash results and stops before where git on a PATH hit', async () => {
    const { findGitBashPath } = await import('../src/tools.js');
    const wslBash = 'C:/Windows/System32/bash.exe';
    exec.mockReturnValue(`${wslBash}\r\n${pathBash}\r\n`);
    exists.mockImplementation(p => p === wslBash || p === pathBash);
    expect(findGitBashPath()).toBe(pathBash);
    expect(exec.mock.calls.map(([command]) => command)).toEqual(['where bash']);
  });

  it('still tries to derive Bash from the first Git executable when where bash fails', async () => {
    const { findGitBashPath } = await import('../src/tools.js');
    exec.mockImplementation(command => {
      if (command === 'where bash') throw new Error('not found');
      return 'D:/PortableGit/cmd/git.exe\r\n';
    });
    exists.mockImplementation((p: string) => p.replaceAll('\\', '/') === 'D:/PortableGit/bin/bash.exe');
    expect(findGitBashPath()?.replaceAll('\\', '/')).toBe('D:/PortableGit/bin/bash.exe');
    expect(exec.mock.calls.map(([command]) => command)).toEqual(['where bash', 'where git']);
  });
});
