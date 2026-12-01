/**
 * Install a skill from the skills.sh registry by id (Crown-Labs/getpod#2480, v1).
 *
 * skills.sh lists skills that live in public GitHub repos, so an id is
 * `owner/repo[/skill-path]`. Installing needs no registry API or token: the repo is
 * shallow-cloned anonymously, the requested skill directory is located, and that whole
 * directory (SKILL.md plus scripts/, references/, ...) is copied into the scope's skills
 * dir. The caller (skills-router) owns auth, scope and the final rename into place.
 */
import { execFile } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { extractFrontmatter } from './parser';

/** One owner/repo/path segment: letters, digits, `_`, `.`, `-` (never `.` or `..`). */
const SEGMENT_RE = /^[A-Za-z0-9_.-]+$/;
const MAX_ID_LENGTH = 300;
const MAX_SKILL_PATH_SEGMENTS = 8;

export const REGISTRY_LIMITS = {
  /** Wall-clock budget for the shallow clone. */
  cloneTimeoutMs: 60_000,
  /** Files copied for one skill (SKILL.md included). */
  maxFiles: 200,
  /** Total bytes copied for one skill. */
  maxTotalBytes: 5 * 1024 * 1024,
  /** SKILL.md itself, same cap as the URL install. */
  maxSkillMdBytes: 100 * 1024,
  /** Directory depth searched when the skill is not at a well-known path. */
  maxSearchDepth: 5,
};

export class RegistryInstallError extends Error {
  constructor(public readonly status: number, message: string) {
    super(message);
    this.name = 'RegistryInstallError';
  }
}

export interface RegistrySkillId {
  owner: string;
  repo: string;
  /** Path segments after owner/repo (a skill name or a path inside the repo). */
  skillPath: string[];
  /** `owner/repo[/skill-path]`. */
  canonical: string;
}

function validSegment(s: string): boolean {
  return SEGMENT_RE.test(s) && s !== '.' && s !== '..';
}

function build(owner: string, repo: string, rest: string[]): RegistrySkillId | null {
  const cleanRepo = repo.endsWith('.git') ? repo.slice(0, -4) : repo;
  const skillPath = rest.filter((s) => s !== '');
  // A trailing SKILL.md (blob URL) names the directory that holds it.
  if (skillPath.length > 0 && skillPath[skillPath.length - 1] === 'SKILL.md') skillPath.pop();
  if (!validSegment(owner) || !validSegment(cleanRepo)) return null;
  if (skillPath.length > MAX_SKILL_PATH_SEGMENTS || !skillPath.every(validSegment)) return null;
  return {
    owner,
    repo: cleanRepo,
    skillPath,
    canonical: [owner, cleanRepo, ...skillPath].join('/'),
  };
}

/**
 * Resolve a user-supplied id to a canonical skills.sh id. Accepts:
 *  - `owner/repo` or `owner/repo/skill` (or a deeper path inside the repo)
 *  - `https://skills.sh/owner/repo[/skill]` (also `www.skills.sh`)
 *  - `https://github.com/owner/repo[.git]`, `.../tree/<ref>/<path>`, `.../blob/<ref>/<path>/SKILL.md`
 * The git ref of a tree/blob URL is dropped: v1 always installs from the default branch.
 * Returns null for anything else.
 */
export function parseRegistrySkillId(input: unknown): RegistrySkillId | null {
  if (typeof input !== 'string') return null;
  const raw = input.trim();
  if (!raw || raw.length > MAX_ID_LENGTH || /[\s\\]/.test(raw)) return null;

  if (/^[a-z][a-z0-9+.-]*:/i.test(raw)) {
    let url: URL;
    try {
      url = new URL(raw);
    } catch {
      return null;
    }
    if (url.protocol !== 'https:' || url.username || url.password || url.port) return null;
    const host = url.hostname.toLowerCase();
    const parts = url.pathname.split('/').filter((s) => s !== '');
    if (host === 'skills.sh' || host === 'www.skills.sh') {
      if (parts.length < 2) return null;
      return build(parts[0], parts[1], parts.slice(2));
    }
    if (host === 'github.com' || host === 'www.github.com') {
      if (parts.length < 2) return null;
      const [owner, repo, kind, , ...rest] = parts;
      if (parts.length === 2) return build(owner, repo, []);
      if ((kind === 'tree' || kind === 'blob') && parts.length >= 4) return build(owner, repo, rest);
      return null;
    }
    return null;
  }

  const parts = raw.split('/');
  if (parts.length < 2 || parts.some((s) => s === '')) return null;
  return build(parts[0], parts[1], parts.slice(2));
}

type GitRunner = (args: string[], opts: { timeoutMs: number }) => Promise<void>;

/** Run git without a shell, with no prompts, credential helpers or hooks. */
const defaultGitRunner: GitRunner = (args, { timeoutMs }) =>
  new Promise((resolve, reject) => {
    execFile(
      'git',
      [
        '-c', 'credential.helper=',
        '-c', 'core.hooksPath=/dev/null',
        '-c', 'core.symlinks=true',
        ...args,
      ],
      {
        timeout: timeoutMs,
        killSignal: 'SIGKILL',
        maxBuffer: 1024 * 1024,
        env: {
          PATH: process.env.PATH ?? '/usr/bin:/bin',
          HOME: os.tmpdir(),
          GIT_TERMINAL_PROMPT: '0',
          GIT_ASKPASS: '/bin/false',
          SSH_ASKPASS: '/bin/false',
          GIT_LFS_SKIP_SMUDGE: '1',
          GIT_CONFIG_NOSYSTEM: '1',
          GIT_CONFIG_GLOBAL: '/dev/null',
        },
      },
      (err) => {
        if (!err) return resolve();
        reject(err);
      },
    );
  });

/**
 * Whether the remote repo exists and is readable anonymously, from real state rather than
 * git's stderr text: the smart-HTTP discovery endpoint answers 200 for a public repo and
 * 401/403/404 for a missing or private one; a file:// remote is checked on disk.
 * null = could not tell (network error, unexpected status).
 */
export async function probeRemoteRepo(remote: string, timeoutMs = 10_000): Promise<boolean | null> {
  let url: URL;
  try {
    url = new URL(remote);
  } catch {
    return null;
  }
  if (url.protocol === 'file:') return fs.existsSync(url.pathname);
  if (url.protocol !== 'https:') return null;
  try {
    const res = await fetch(`${remote}/info/refs?service=git-upload-pack`, {
      redirect: 'follow',
      signal: AbortSignal.timeout(timeoutMs),
    });
    if (res.ok) return true;
    if (res.status === 401 || res.status === 403 || res.status === 404) return false;
    return null;
  } catch {
    return null;
  }
}

type RemoteProbe = (remote: string) => Promise<boolean | null>;

async function mapCloneError(
  err: unknown,
  id: RegistrySkillId,
  remote: string,
  probe: RemoteProbe,
): Promise<RegistryInstallError> {
  const e = err as NodeJS.ErrnoException & { killed?: boolean; signal?: string };
  if (e.code === 'ENOENT') {
    return new RegistryInstallError(500, 'git is not available on this gateway');
  }
  if (e.killed || e.signal === 'SIGKILL' || e.signal === 'SIGTERM') {
    return new RegistryInstallError(504, `Timed out fetching ${id.owner}/${id.repo} from GitHub`);
  }
  if ((await probe(remote)) === false) {
    return new RegistryInstallError(404, `Repository ${id.owner}/${id.repo} not found (or not public) on GitHub`);
  }
  return new RegistryInstallError(502, `Failed to fetch ${id.owner}/${id.repo} from GitHub`);
}

function hasSkillMd(dir: string): boolean {
  try {
    return fs.lstatSync(path.join(dir, 'SKILL.md')).isFile();
  } catch {
    return false;
  }
}

function frontmatterName(dir: string): string | null {
  try {
    const fm = extractFrontmatter(fs.readFileSync(path.join(dir, 'SKILL.md'), 'utf-8'))?.frontmatter;
    return fm && typeof fm['name'] === 'string' ? fm['name'] : null;
  } catch {
    return null;
  }
}

/** Every directory under root (bounded depth, no .git/node_modules) that holds a SKILL.md. */
function findSkillDirs(root: string): string[] {
  const found: string[] = [];
  const walk = (dir: string, depth: number) => {
    if (hasSkillMd(dir)) found.push(dir);
    if (depth >= REGISTRY_LIMITS.maxSearchDepth) return;
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      if (!ent.isDirectory() || ent.name === '.git' || ent.name === 'node_modules') continue;
      walk(path.join(dir, ent.name), depth + 1);
    }
  };
  walk(root, 0);
  return found;
}

/**
 * Locate the skill directory inside a cloned repo.
 *  - no skill path: the repo root if it has SKILL.md, else the single skill in the repo
 *    (ambiguous when the repo ships several — the error lists them)
 *  - a skill path: `<path>/`, then `skills/<path>/`, then a directory named (or a
 *    SKILL.md `name:`) matching the last segment anywhere in the repo
 */
export function locateSkillDir(repoRoot: string, id: RegistrySkillId): string {
  const inside = (p: string) => {
    const rel = path.relative(repoRoot, p);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const usable = (p: string) => inside(p) && !isSymlinkOnPath(repoRoot, p) && hasSkillMd(p);

  if (id.skillPath.length === 0) {
    if (usable(repoRoot)) return repoRoot;
    const all = findSkillDirs(repoRoot).filter(usable);
    if (all.length === 1) return all[0];
    if (all.length === 0) {
      throw new RegistryInstallError(404, `No SKILL.md found in ${id.owner}/${id.repo}`);
    }
    const names = all.slice(0, 20).map((d) => path.basename(d));
    throw new RegistryInstallError(
      400,
      `${id.owner}/${id.repo} contains ${all.length} skills; install one as ${id.owner}/${id.repo}/<skill> ` +
        `(e.g. ${names.slice(0, 5).join(', ')})`,
    );
  }

  const direct = path.join(repoRoot, ...id.skillPath);
  if (usable(direct)) return direct;
  const underSkills = path.join(repoRoot, 'skills', ...id.skillPath);
  if (usable(underSkills)) return underSkills;

  const wanted = id.skillPath[id.skillPath.length - 1];
  const all = findSkillDirs(repoRoot).filter(usable);
  const match =
    all.find((d) => path.basename(d) === wanted) ??
    all.find((d) => frontmatterName(d) === wanted);
  if (match) return match;
  throw new RegistryInstallError(
    404,
    `Skill "${id.skillPath.join('/')}" not found in ${id.owner}/${id.repo}`,
  );
}

/** True if any component between root (exclusive) and p (inclusive) is a symlink. */
function isSymlinkOnPath(root: string, p: string): boolean {
  const rel = path.relative(root, p);
  if (!rel) return false;
  let cur = root;
  for (const seg of rel.split(path.sep)) {
    cur = path.join(cur, seg);
    try {
      if (fs.lstatSync(cur).isSymbolicLink()) return true;
    } catch {
      return false;
    }
  }
  return false;
}

interface CopyStats {
  files: number;
  bytes: number;
}

/**
 * Copy a skill directory tree with caps. Symlinks are resolved: a link whose target stays
 * inside the skill dir is copied as the file it points to; a link that escapes it (or
 * points at a directory) fails the install. `.git` is skipped.
 */
export function copySkillDir(srcRoot: string, destRoot: string): CopyStats {
  const realRoot = fs.realpathSync(srcRoot);
  const stats: CopyStats = { files: 0, bytes: 0 };

  const addFile = (size: number) => {
    stats.files += 1;
    stats.bytes += size;
    if (stats.files > REGISTRY_LIMITS.maxFiles) {
      throw new RegistryInstallError(413, `Skill has more than ${REGISTRY_LIMITS.maxFiles} files`);
    }
    if (stats.bytes > REGISTRY_LIMITS.maxTotalBytes) {
      throw new RegistryInstallError(
        413,
        `Skill exceeds ${REGISTRY_LIMITS.maxTotalBytes / (1024 * 1024)}MB total size`,
      );
    }
  };

  const walk = (src: string, dest: string) => {
    fs.mkdirSync(dest, { recursive: true });
    for (const ent of fs.readdirSync(src, { withFileTypes: true })) {
      if (ent.name === '.git') continue;
      const s = path.join(src, ent.name);
      const d = path.join(dest, ent.name);
      const lst = fs.lstatSync(s);
      if (lst.isSymbolicLink()) {
        let target: string;
        try {
          target = fs.realpathSync(s);
        } catch {
          throw new RegistryInstallError(400, `Skill contains a broken symlink: ${path.relative(srcRoot, s)}`);
        }
        const rel = path.relative(realRoot, target);
        if (rel.startsWith('..') || path.isAbsolute(rel)) {
          throw new RegistryInstallError(
            400,
            `Skill contains a symlink that points outside the skill: ${path.relative(srcRoot, s)}`,
          );
        }
        const tst = fs.statSync(target);
        if (!tst.isFile()) {
          throw new RegistryInstallError(
            400,
            `Skill contains an unsupported symlink: ${path.relative(srcRoot, s)}`,
          );
        }
        addFile(tst.size);
        fs.copyFileSync(target, d);
      } else if (lst.isDirectory()) {
        walk(s, d);
      } else if (lst.isFile()) {
        addFile(lst.size);
        fs.copyFileSync(s, d);
        // Keep the executable bit so bundled scripts/ still run.
        if (lst.mode & 0o111) fs.chmodSync(d, 0o755);
      }
      // Sockets, FIFOs, devices: skipped.
    }
  };

  walk(srcRoot, destRoot);
  return stats;
}

export interface FetchedRegistrySkill {
  id: RegistrySkillId;
  /** Directory of the located skill inside the temp clone. */
  skillDir: string;
  /** Raw SKILL.md text. */
  content: string;
  frontmatter: Record<string, unknown>;
  /** Public page for the repo/skill on GitHub. */
  sourceUrl: string;
  /** Removes the temp clone. Always call it (idempotent). */
  cleanup: () => void;
}

export interface FetchRegistrySkillOptions {
  /** Clone base URL; defaults to `https://github.com`. Overridable for tests only. */
  gitBaseUrl?: string;
  gitRunner?: GitRunner;
  /** Existence check used to tell "repo not found" from other clone failures. */
  probeRemote?: RemoteProbe;
  timeoutMs?: number;
  tmpRoot?: string;
}

/**
 * Shallow-clone the repo for `id` into a temp dir and locate the requested skill. On any
 * failure the temp dir is removed before throwing.
 */
export async function fetchRegistrySkill(
  id: RegistrySkillId,
  opts: FetchRegistrySkillOptions = {},
): Promise<FetchedRegistrySkill> {
  const base = (opts.gitBaseUrl ?? 'https://github.com').replace(/\/+$/, '');
  const runGit = opts.gitRunner ?? defaultGitRunner;
  const tmp = fs.mkdtempSync(path.join(opts.tmpRoot ?? os.tmpdir(), 'skill-registry-'));
  const cleanup = () => {
    try {
      fs.rmSync(tmp, { recursive: true, force: true });
    } catch {
      /* best effort */
    }
  };

  try {
    const repoDir = path.join(tmp, 'repo');
    const remote = `${base}/${id.owner}/${id.repo}.git`;
    // Only the base URL's own transport may be used (https in production): no ssh, no
    // ext::, no file:// redirects or submodule tricks.
    const scheme = new URL(base).protocol.replace(/:$/, '');
    try {
      await runGit(
        [
          '-c', 'protocol.allow=never',
          '-c', `protocol.${scheme}.allow=always`,
          'clone', '--depth', '1', '--single-branch', '--no-tags', '--quiet',
          '--', remote, repoDir,
        ],
        { timeoutMs: opts.timeoutMs ?? REGISTRY_LIMITS.cloneTimeoutMs },
      );
    } catch (err) {
      throw await mapCloneError(err, id, remote, opts.probeRemote ?? probeRemoteRepo);
    }

    const skillDir = locateSkillDir(repoDir, id);
    const skillMd = path.join(skillDir, 'SKILL.md');
    const size = fs.statSync(skillMd).size;
    if (size > REGISTRY_LIMITS.maxSkillMdBytes) {
      throw new RegistryInstallError(413, `SKILL.md exceeds ${REGISTRY_LIMITS.maxSkillMdBytes / 1024}KB limit`);
    }
    const content = fs.readFileSync(skillMd, 'utf-8');
    const extracted = extractFrontmatter(content);
    if (!extracted) {
      throw new RegistryInstallError(400, 'Invalid SKILL.md: no valid YAML frontmatter found');
    }

    const relDir = path.relative(repoDir, skillDir).split(path.sep).filter(Boolean).join('/');
    const sourceUrl = relDir
      ? `https://github.com/${id.owner}/${id.repo}/tree/HEAD/${relDir}`
      : `https://github.com/${id.owner}/${id.repo}`;

    return { id, skillDir, content, frontmatter: extracted.frontmatter, sourceUrl, cleanup };
  } catch (err) {
    cleanup();
    throw err;
  }
}
