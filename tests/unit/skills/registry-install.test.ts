import { execFileSync } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  copySkillDir,
  fetchRegistrySkill,
  locateSkillDir,
  parseRegistrySkillId,
  probeRemoteRepo,
  REGISTRY_LIMITS,
  RegistryInstallError,
} from '../../../src/skills/registry-install';

describe('parseRegistrySkillId', () => {
  it.each([
    ['vercel-labs/agent-skills', 'vercel-labs/agent-skills'],
    ['  owner/repo  ', 'owner/repo'],
    ['owner/repo/my-skill', 'owner/repo/my-skill'],
    ['owner/repo.git', 'owner/repo'],
    ['Owner_1/re.po-2/skills/x', 'Owner_1/re.po-2/skills/x'],
    ['https://skills.sh/owner/repo', 'owner/repo'],
    ['https://www.skills.sh/owner/repo/my-skill', 'owner/repo/my-skill'],
    ['https://skills.sh/owner/repo/my-skill?tab=readme', 'owner/repo/my-skill'],
    ['https://github.com/owner/repo', 'owner/repo'],
    ['https://github.com/owner/repo.git', 'owner/repo'],
    ['https://github.com/owner/repo/tree/main/skills/my-skill', 'owner/repo/skills/my-skill'],
    ['https://github.com/owner/repo/blob/main/skills/my-skill/SKILL.md', 'owner/repo/skills/my-skill'],
    ['https://github.com/owner/repo/tree/main', 'owner/repo'],
  ])('accepts %s -> %s', (input, canonical) => {
    expect(parseRegistrySkillId(input)?.canonical).toBe(canonical);
  });

  it.each([
    [''],
    ['owner'],
    ['owner/'],
    ['/repo'],
    ['owner//repo'],
    ['../repo'],
    ['owner/..'],
    ['owner/repo/../../etc'],
    ['owner/repo/./x'],
    ['own er/repo'],
    ['owner/repo;rm -rf /'],
    ['owner/$(id)'],
    ['owner/repo\\x'],
    ['--upload-pack=x/repo'],
    ['owner/re%2e%2e'],
    ['http://github.com/owner/repo'],
    ['https://gitlab.com/owner/repo'],
    ['https://user:pw@github.com/owner/repo'],
    ['https://github.com:8443/owner/repo'],
    ['https://github.com/owner/repo/pulls'],
    ['https://skills.sh/owner'],
    ['ssh://git@github.com/owner/repo'],
    ['file:///etc/passwd'],
    [`owner/${'a'.repeat(400)}`],
  ])('rejects %j', (input) => {
    expect(parseRegistrySkillId(input)).toBeNull();
  });

  it('rejects non-strings', () => {
    expect(parseRegistrySkillId(undefined)).toBeNull();
    expect(parseRegistrySkillId(42)).toBeNull();
  });
});

const SKILL_MD = (name: string) => `---\nname: ${name}\ndescription: ${name} skill\n---\n\nBody of ${name}\n`;

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

describe('locateSkillDir', () => {
  let root: string;
  beforeEach(() => { root = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-locate-')); });
  afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });
  const id = (s: string) => parseRegistrySkillId(s)!;

  it('uses the repo root when it has SKILL.md', () => {
    write(path.join(root, 'SKILL.md'), SKILL_MD('root'));
    expect(locateSkillDir(root, id('o/r'))).toBe(root);
  });

  it('uses the only skill in the repo when no skill is named', () => {
    write(path.join(root, 'skills', 'one', 'SKILL.md'), SKILL_MD('one'));
    expect(locateSkillDir(root, id('o/r'))).toBe(path.join(root, 'skills', 'one'));
  });

  it('asks for a skill name when the repo ships several', () => {
    write(path.join(root, 'skills', 'one', 'SKILL.md'), SKILL_MD('one'));
    write(path.join(root, 'skills', 'two', 'SKILL.md'), SKILL_MD('two'));
    expect(() => locateSkillDir(root, id('o/r'))).toThrow(/contains 2 skills.*o\/r\/<skill>/);
  });

  it('finds skills/<name>/, an explicit path, and a nested dir by name or frontmatter name', () => {
    write(path.join(root, 'skills', 'one', 'SKILL.md'), SKILL_MD('one'));
    write(path.join(root, 'pkg', 'nested', 'two', 'SKILL.md'), SKILL_MD('two'));
    write(path.join(root, 'misc', 'dir-three', 'SKILL.md'), SKILL_MD('three'));
    expect(locateSkillDir(root, id('o/r/one'))).toBe(path.join(root, 'skills', 'one'));
    expect(locateSkillDir(root, id('o/r/skills/one'))).toBe(path.join(root, 'skills', 'one'));
    expect(locateSkillDir(root, id('o/r/two'))).toBe(path.join(root, 'pkg', 'nested', 'two'));
    expect(locateSkillDir(root, id('o/r/three'))).toBe(path.join(root, 'misc', 'dir-three'));
  });

  it('404s for a missing skill', () => {
    write(path.join(root, 'skills', 'one', 'SKILL.md'), SKILL_MD('one'));
    const fn = () => locateSkillDir(root, id('o/r/nope'));
    expect(fn).toThrow(RegistryInstallError);
    expect(fn).toThrow(/not found/);
  });

  it('does not follow a symlinked directory out of the repo', () => {
    const outside = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-outside-'));
    try {
      write(path.join(outside, 'SKILL.md'), SKILL_MD('evil'));
      fs.mkdirSync(path.join(root, 'skills'), { recursive: true });
      fs.symlinkSync(outside, path.join(root, 'skills', 'evil'));
      expect(() => locateSkillDir(root, id('o/r/evil'))).toThrow(/not found/);
    } finally {
      fs.rmSync(outside, { recursive: true, force: true });
    }
  });
});

describe('copySkillDir', () => {
  let src: string;
  let dest: string;
  beforeEach(() => {
    src = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-src-'));
    dest = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'reg-dest-')), 'skill');
  });
  afterEach(() => {
    fs.rmSync(src, { recursive: true, force: true });
    fs.rmSync(path.dirname(dest), { recursive: true, force: true });
  });

  it('copies the whole tree, keeps exec bits, skips .git, and copies in-tree symlinks as files', () => {
    write(path.join(src, 'SKILL.md'), SKILL_MD('x'));
    write(path.join(src, 'scripts', 'run.sh'), '#!/bin/sh\necho hi\n');
    fs.chmodSync(path.join(src, 'scripts', 'run.sh'), 0o755);
    write(path.join(src, 'references', 'doc.md'), 'ref');
    write(path.join(src, '.git', 'HEAD'), 'ref: x');
    fs.symlinkSync('references/doc.md', path.join(src, 'alias.md'));

    const stats = copySkillDir(src, dest);
    expect(stats.files).toBe(4);
    expect(fs.readFileSync(path.join(dest, 'scripts', 'run.sh'), 'utf-8')).toContain('echo hi');
    expect(fs.statSync(path.join(dest, 'scripts', 'run.sh')).mode & 0o111).not.toBe(0);
    expect(fs.readFileSync(path.join(dest, 'references', 'doc.md'), 'utf-8')).toBe('ref');
    expect(fs.lstatSync(path.join(dest, 'alias.md')).isSymbolicLink()).toBe(false);
    expect(fs.existsSync(path.join(dest, '.git'))).toBe(false);
  });

  it('rejects a symlink that escapes the skill dir', () => {
    write(path.join(src, 'SKILL.md'), SKILL_MD('x'));
    fs.symlinkSync('/etc/hostname', path.join(src, 'leak'));
    expect(() => copySkillDir(src, dest)).toThrow(/points outside the skill/);
  });

  it('enforces the file-count cap', () => {
    const prev = REGISTRY_LIMITS.maxFiles;
    REGISTRY_LIMITS.maxFiles = 3;
    try {
      for (let i = 0; i < 5; i++) write(path.join(src, `f${i}.txt`), 'x');
      expect(() => copySkillDir(src, dest)).toThrow(/more than 3 files/);
    } finally {
      REGISTRY_LIMITS.maxFiles = prev;
    }
  });

  it('enforces the total-size cap', () => {
    const prev = REGISTRY_LIMITS.maxTotalBytes;
    REGISTRY_LIMITS.maxTotalBytes = 10;
    try {
      write(path.join(src, 'big.txt'), 'x'.repeat(20));
      const fn = () => copySkillDir(src, dest);
      expect(fn).toThrow(/total size/);
    } finally {
      REGISTRY_LIMITS.maxTotalBytes = prev;
    }
  });
});

function hasGit(): boolean {
  try {
    execFileSync('git', ['--version'], { stdio: 'ignore' });
    return true;
  } catch {
    return false;
  }
}

const gitIt = hasGit() ? it : it.skip;

describe('fetchRegistrySkill', () => {
  let fixtures: string;
  let tmpRoot: string;

  beforeAll(() => {
    fixtures = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-fixtures-'));
    if (!hasGit()) return;
    // A local bare repo standing in for github.com/acme/skills.
    const work = path.join(fixtures, 'work');
    write(path.join(work, 'skills', 'pdf-tools', 'SKILL.md'), SKILL_MD('pdf-tools'));
    write(path.join(work, 'skills', 'pdf-tools', 'scripts', 'extract.py'), 'print(1)\n');
    write(path.join(work, 'skills', 'pdf-tools', 'references', 'api.md'), '# api\n');
    write(path.join(work, 'skills', 'other', 'SKILL.md'), SKILL_MD('other'));
    write(path.join(work, 'README.md'), 'readme');
    const git = (cwd: string, ...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@example.com', ...args], { cwd, stdio: 'ignore' });
    git(work, 'init', '-q', '-b', 'main');
    git(work, 'add', '.');
    git(work, 'commit', '-q', '-m', 'init');
    fs.mkdirSync(path.join(fixtures, 'acme'));
    git(fixtures, 'clone', '-q', '--bare', work, path.join(fixtures, 'acme', 'skills.git'));
  });
  afterAll(() => { fs.rmSync(fixtures, { recursive: true, force: true }); });
  beforeEach(() => { tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-tmp-')); });
  afterEach(() => { fs.rmSync(tmpRoot, { recursive: true, force: true }); });

  gitIt('clones a local bare repo and locates a multi-file skill', async () => {
    const fetched = await fetchRegistrySkill(parseRegistrySkillId('acme/skills/pdf-tools')!, {
      gitBaseUrl: `file://${fixtures}`,
      tmpRoot,
    });
    try {
      expect(fetched.frontmatter['name']).toBe('pdf-tools');
      expect(fetched.sourceUrl).toBe('https://github.com/acme/skills/tree/HEAD/skills/pdf-tools');
      expect(fs.existsSync(path.join(fetched.skillDir, 'scripts', 'extract.py'))).toBe(true);
      expect(fs.existsSync(path.join(fetched.skillDir, 'references', 'api.md'))).toBe(true);
    } finally {
      fetched.cleanup();
    }
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  gitIt('maps a missing repo to 404 and removes the temp dir', async () => {
    await expect(
      fetchRegistrySkill(parseRegistrySkillId('acme/nope')!, { gitBaseUrl: `file://${fixtures}`, tmpRoot }),
    ).rejects.toMatchObject({ status: 404 });
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  gitIt('maps a missing skill inside an existing repo to 404 and removes the temp dir', async () => {
    await expect(
      fetchRegistrySkill(parseRegistrySkillId('acme/skills/missing')!, { gitBaseUrl: `file://${fixtures}`, tmpRoot }),
    ).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/missing.*not found/) });
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  it('runs git without a shell with a shallow clone, https-only transport and a timeout', async () => {
    const calls: Array<{ args: string[]; timeoutMs: number }> = [];
    await expect(
      fetchRegistrySkill(parseRegistrySkillId('owner/repo')!, {
        tmpRoot,
        timeoutMs: 1234,
        gitRunner: async (args, opts) => {
          calls.push({ args, timeoutMs: opts.timeoutMs });
          const dest = args[args.length - 1];
          write(path.join(dest, 'SKILL.md'), SKILL_MD('solo'));
        },
      }).then((f) => { f.cleanup(); return f.frontmatter['name']; }),
    ).resolves.toBe('solo');
    expect(calls).toHaveLength(1);
    const { args, timeoutMs } = calls[0];
    expect(timeoutMs).toBe(1234);
    expect(args).toEqual(expect.arrayContaining(['clone', '--depth', '1', 'protocol.allow=never', 'protocol.https.allow=always']));
    const dashDash = args.indexOf('--');
    expect(args[dashDash + 1]).toBe('https://github.com/owner/repo.git');
  });

  it('maps a killed clone to 504 (timeout)', async () => {
    const err = Object.assign(new Error('killed'), { killed: true, signal: 'SIGKILL' });
    await expect(
      fetchRegistrySkill(parseRegistrySkillId('owner/repo')!, { tmpRoot, gitRunner: async () => { throw err; } }),
    ).rejects.toMatchObject({ status: 504, message: expect.stringMatching(/Timed out/) });
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });

  it('maps a clone failure to 404 when the remote probe says the repo does not exist', async () => {
    const probed: string[] = [];
    await expect(
      fetchRegistrySkill(parseRegistrySkillId('owner/private')!, {
        tmpRoot,
        gitRunner: async () => { throw Object.assign(new Error('exit 128'), { code: 128 }); },
        probeRemote: async (remote) => { probed.push(remote); return false; },
      }),
    ).rejects.toMatchObject({ status: 404, message: expect.stringMatching(/not found/) });
    expect(probed).toEqual(['https://github.com/owner/private.git']);
  });

  it.each([[true], [null]])('maps other git failures to 502 (probe says %p)', async (exists) => {
    await expect(
      fetchRegistrySkill(parseRegistrySkillId('owner/repo')!, {
        tmpRoot,
        gitRunner: async () => { throw Object.assign(new Error('exit 128'), { code: 128 }); },
        probeRemote: async () => exists,
      }),
    ).rejects.toMatchObject({ status: 502 });
  });

  it('rejects a SKILL.md without frontmatter', async () => {
    await expect(
      fetchRegistrySkill(parseRegistrySkillId('owner/repo')!, {
        tmpRoot,
        gitRunner: async (args) => { write(path.join(args[args.length - 1], 'SKILL.md'), 'no frontmatter'); },
      }),
    ).rejects.toMatchObject({ status: 400, message: expect.stringMatching(/frontmatter/) });
    expect(fs.readdirSync(tmpRoot)).toEqual([]);
  });
});

describe('probeRemoteRepo', () => {
  const realFetch = global.fetch;
  afterEach(() => { global.fetch = realFetch; });

  it.each([[200, true], [401, false], [404, false], [500, null]])('maps HTTP %i to %p', async (status, expected) => {
    const calls: string[] = [];
    global.fetch = (async (u: string) => { calls.push(u); return new Response('', { status }); }) as typeof fetch;
    await expect(probeRemoteRepo('https://github.com/o/r.git')).resolves.toBe(expected);
    expect(calls).toEqual(['https://github.com/o/r.git/info/refs?service=git-upload-pack']);
  });

  it('returns null on a network error and for non-https remotes', async () => {
    global.fetch = (async () => { throw new Error('offline'); }) as typeof fetch;
    await expect(probeRemoteRepo('https://github.com/o/r.git')).resolves.toBeNull();
    await expect(probeRemoteRepo('ssh://github.com/o/r.git')).resolves.toBeNull();
  });

  it('checks file:// remotes on disk', async () => {
    await expect(probeRemoteRepo(`file://${os.tmpdir()}`)).resolves.toBe(true);
    await expect(probeRemoteRepo('file:///definitely/not/here.git')).resolves.toBe(false);
  });
});
