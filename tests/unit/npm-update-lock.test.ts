import fs from 'fs';
import { spawn, ChildProcess } from 'child_process';
import { once } from 'events';
import { mkdtempSync, readFileSync, rmSync, linkSync, symlinkSync, utimesSync, writeFileSync } from 'fs';
import { tmpdir } from 'os';
import { join } from 'path';
import { acquireUpdateLock } from '../../src/packages/npm-staging';

let root: string;
let lock: string;
beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'npm-update-lock-'));
  lock = join(root, '.claude-gateway-update.lock');
});

it('recovers a legacy lock whose PID is now this gateway', () => {
  writeFileSync(lock, String(process.pid));
  const release = acquireUpdateLock(root);
  try { expect(release).not.toBeNull(); } finally { release?.(); }
});

it('preserves an active acquisition in the same process', () => {
  const release = acquireUpdateLock(root);
  try {
    expect(release).not.toBeNull();
    expect(acquireUpdateLock(root)).toBeNull();
  } finally { release?.(); }
});

it('an old release cannot remove a later acquisition', () => {
  const first = acquireUpdateLock(root);
  first?.();
  const second = acquireUpdateLock(root);
  try {
    first?.();
    expect(acquireUpdateLock(root)).toBeNull();
  } finally { second?.(); }
});

it('preserves a fresh legacy lock owned by another live process', () => {
  writeFileSync(lock, String(process.ppid));
  expect(acquireUpdateLock(root)).toBeNull();
  expect(readFileSync(lock, 'utf8')).toBe(String(process.ppid));
});

(process.platform === 'linux' ? it : it.skip)('recovers a legacy lock older than the current process using its PID', () => {
  writeFileSync(lock, String(process.ppid));
  utimesSync(lock, new Date(0), new Date(0));
  const release = acquireUpdateLock(root);
  try { expect(release).not.toBeNull(); } finally { release?.(); }
});

it('a modified PID file is not reclaimed using an old ownership marker', () => {
  const release = acquireUpdateLock(root);
  // Model an older client replacing the compatibility file.
  rmSync(lock);
  writeFileSync(lock, String(process.ppid));
  release?.();
  expect(acquireUpdateLock(root)).toBeNull();
  expect(readFileSync(lock, 'utf8')).toBe(String(process.ppid));
});

const children: ChildProcess[] = [];
afterEach(async () => {
  await Promise.all(children.splice(0).map(async child => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    child.kill('SIGKILL');
    await exited;
  }));
  rmSync(root, { recursive: true, force: true });
});

function contender(): { child: ChildProcess; ready: Promise<boolean> } {
  const modulePath = join(__dirname, '../../dist/packages/npm-update-lock.js');
  const child = spawn(process.execPath, ['-e', `
    const { acquireUpdateLock } = require(process.argv[1]);
    const release = acquireUpdateLock(process.argv[2]);
    process.send(Boolean(release));
    process.on('message', () => { release?.(); process.exit(0); });
  `, modulePath, root], { stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
  children.push(child);
  const ready = new Promise<boolean>((resolve, reject) => {
    let stderr = '';
    child.stderr!.on('data', data => { stderr += data; });
    child.once('error', reject);
    child.once('exit', () => reject(new Error(`lock child exited before ready: ${stderr}`)));
    child.once('message', message => resolve(message === true));
  });
  return { child, ready };
}

it('only one simultaneous process can reclaim a stale lock', async () => {
  writeFileSync(lock, '2147483646');
  const attempts = Array.from({ length: 6 }, () => contender());
  expect((await Promise.all(attempts.map(a => a.ready))).filter(Boolean)).toHaveLength(1);
});

it('recovers after the owner is killed without releasing', async () => {
  const first = contender();
  expect(await first.ready).toBe(true);
  expect(acquireUpdateLock(root)).toBeNull();
  const exited = once(first.child, 'exit');
  first.child.kill('SIGKILL');
  await exited;
  const release = acquireUpdateLock(root);
  try { expect(release).not.toBeNull(); } finally { release?.(); }
});

it('keeps the active SQLite lock even if its compatibility file disappears', async () => {
  const first = contender();
  expect(await first.ready).toBe(true);
  rmSync(lock);
  expect(acquireUpdateLock(root)).toBeNull();
});

it('does not follow a lock symlink or change its target', () => {
  const target = join(root, 'unrelated');
  writeFileSync(target, '2147483646');
  symlinkSync(target, lock);
  expect(() => acquireUpdateLock(root)).toThrow(/not a regular file/);
  expect(readFileSync(target, 'utf8')).toBe('2147483646');
});

it('surfaces a corrupt mutex database instead of reporting another updater', () => {
  writeFileSync(`${lock}.sqlite`, 'not a database');
  expect(() => acquireUpdateLock(root)).toThrow();
});

it('does not replace a live legacy owner that acquired during stale inspection', () => {
  writeFileSync(lock, '2147483646');
  const read = fs.readFileSync;
  const spy = jest.spyOn(fs, 'readFileSync').mockImplementation(((file: fs.PathOrFileDescriptor, ...args: unknown[]) => {
    if (file === `${lock}.owner`) {
      rmSync(lock);
      writeFileSync(lock, String(process.ppid));
    }
    return (read as (...params: unknown[]) => unknown)(file, ...args);
  }) as typeof fs.readFileSync);
  try {
    const release = acquireUpdateLock(root);
    try { expect(release).toBeNull(); } finally { release?.(); }
    expect(readFileSync(lock, 'utf8')).toBe(String(process.ppid));
  } finally { spy.mockRestore(); }
});

it('does not overwrite an unrelated file hard-linked as the owner marker', () => {
  const target = join(root, 'unrelated');
  writeFileSync(target, 'KEEP');
  linkSync(target, `${lock}.owner`);
  const release = acquireUpdateLock(root);
  try { expect(readFileSync(target, 'utf8')).toBe('KEEP'); } finally { release?.(); }
});
