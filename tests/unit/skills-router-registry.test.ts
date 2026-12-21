import express from 'express';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as supertest from 'supertest';
import { AgentConfig, ApiKey } from '../../src/types';

jest.mock('../../src/skills/registry-install', () => {
  const actual = jest.requireActual('../../src/skills/registry-install');
  return { ...actual, fetchRegistrySkill: jest.fn() };
});

import { createSkillsRouter } from '../../src/api/skills-router';
import {
  fetchRegistrySkill,
  parseRegistrySkillId,
  RegistryInstallError,
} from '../../src/skills/registry-install';

const mockFetch = fetchRegistrySkill as jest.MockedFunction<typeof fetchRegistrySkill>;

const AGENT_ID = 'test-agent';
const URL = `/api/v1/agents/${AGENT_ID}/skills/install-registry`;
const SHARED_SKILLS_DIR = path.join(os.homedir(), '.claude-gateway', 'shared-skills');

const WRITE_KEY: ApiKey = { key: 'sk-write', agents: [AGENT_ID], write: true };
const ADMIN_KEY: ApiKey = { key: 'sk-admin', agents: '*', admin: true };
const auth = (k: ApiKey) => ({ Authorization: `Bearer ${k.key}` });

function buildApp(workspace: string) {
  const config: AgentConfig = {
    id: AGENT_ID,
    description: 'Test agent',
    workspace,
    env: '',
    telegram: { botToken: 'tok' },
    claude: { model: 'claude-sonnet-4-6', dangerouslySkipPermissions: true, extraFlags: [] },
  };
  const app = express();
  app.use(express.json());
  app.use('/api', createSkillsRouter(new Map([[AGENT_ID, config]]), [WRITE_KEY, ADMIN_KEY]));
  return app;
}

function write(file: string, content: string) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, content);
}

/** Stub the clone: a temp "repo" holding one multi-file skill named `name`. */
function stubFetch(name: string, extra: (dir: string) => void = () => {}) {
  const cleanups: string[] = [];
  mockFetch.mockImplementation(async (id) => {
    const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-router-'));
    cleanups.push(tmp);
    const skillDir = path.join(tmp, 'skills', name);
    const content = `---\nname: ${name}\ndescription: Does ${name}\n---\n\nUse it.\n`;
    write(path.join(skillDir, 'SKILL.md'), content);
    write(path.join(skillDir, 'scripts', 'run.sh'), '#!/bin/sh\n');
    write(path.join(skillDir, 'references', 'guide.md'), '# guide\n');
    extra(skillDir);
    return {
      id,
      skillDir,
      content,
      frontmatter: { name, description: `Does ${name}` },
      sourceUrl: `https://github.com/${id.owner}/${id.repo}/tree/HEAD/skills/${name}`,
      cleanup: () => fs.rmSync(tmp, { recursive: true, force: true }),
    };
  });
  return cleanups;
}

describe('POST /api/v1/agents/:agentId/skills/install-registry', () => {
  let workspace: string;
  beforeEach(() => {
    workspace = fs.mkdtempSync(path.join(os.tmpdir(), 'reg-router-ws-'));
    mockFetch.mockReset();
  });
  afterEach(() => { fs.rmSync(workspace, { recursive: true, force: true }); });

  it('requires an admin key', async () => {
    const res = await supertest.default(buildApp(workspace)).post(URL).set(auth(WRITE_KEY)).send({ id: 'o/r' });
    expect(res.status).toBe(403);
    expect(mockFetch).not.toHaveBeenCalled();
  });

  it('404s for an unknown agent', async () => {
    const res = await supertest.default(buildApp(workspace))
      .post('/api/v1/agents/nope/skills/install-registry').set(auth(ADMIN_KEY)).send({ id: 'o/r' });
    expect(res.status).toBe(404);
  });

  it.each([[undefined], [''], ['not-an-id'], ['o/../etc'], ['https://evil.example/o/r'], ['o/r;id']])(
    'rejects id %j with 400 and never clones',
    async (id) => {
      const res = await supertest.default(buildApp(workspace)).post(URL).set(auth(ADMIN_KEY)).send({ id });
      expect(res.status).toBe(400);
      expect(res.body.error).toMatch(/id/i);
      expect(mockFetch).not.toHaveBeenCalled();
    },
  );

  it('installs the whole skill directory into the workspace and returns the URL-install shape', async () => {
    const cleanups = stubFetch('pdf-tools');
    const res = await supertest.default(buildApp(workspace)).post(URL).set(auth(ADMIN_KEY))
      .send({ id: 'https://skills.sh/acme/skills/pdf-tools', scope: 'workspace' });
    expect(res.status).toBe(201);
    expect(res.body).toMatchObject({
      key: 'pdf-tools',
      name: 'pdf-tools',
      description: 'Does pdf-tools',
      scope: 'workspace',
      emoji: null,
      userInvocable: true,
      modulePrefix: null,
      source_url: 'https://github.com/acme/skills/tree/HEAD/skills/pdf-tools',
      registry_id: 'acme/skills/pdf-tools',
      files: 3,
    });
    expect(mockFetch.mock.calls[0][0]).toEqual(parseRegistrySkillId('acme/skills/pdf-tools'));
    const dir = path.join(workspace, 'skills', 'pdf-tools');
    expect(fs.existsSync(path.join(dir, 'SKILL.md'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'scripts', 'run.sh'))).toBe(true);
    expect(fs.existsSync(path.join(dir, 'references', 'guide.md'))).toBe(true);
    // Staging dir and temp clone are gone.
    expect(fs.readdirSync(path.join(workspace, 'skills'))).toEqual(['pdf-tools']);
    expect(cleanups.every((p) => !fs.existsSync(p))).toBe(true);

    // The installed skill shows up in the list endpoint.
    const list = await supertest.default(buildApp(workspace)).get(`/api/v1/agents/${AGENT_ID}/skills`).set(auth(ADMIN_KEY));
    expect(list.body.map((s: { name: string }) => s.name)).toContain('pdf-tools');
  });

  it('409s on an existing skill unless force, and force replaces it', async () => {
    write(path.join(workspace, 'skills', 'pdf-tools', 'SKILL.md'), '---\nname: pdf-tools\ndescription: old\n---\nold');
    write(path.join(workspace, 'skills', 'pdf-tools', 'stale.txt'), 'stale');
    stubFetch('pdf-tools');
    const app = buildApp(workspace);
    const conflict = await supertest.default(app).post(URL).set(auth(ADMIN_KEY)).send({ id: 'acme/skills/pdf-tools' });
    expect(conflict.status).toBe(409);
    expect(fs.existsSync(path.join(workspace, 'skills', 'pdf-tools', 'stale.txt'))).toBe(true);

    const forced = await supertest.default(app).post(URL).set(auth(ADMIN_KEY)).send({ id: 'acme/skills/pdf-tools', force: true });
    expect(forced.status).toBe(201);
    expect(fs.existsSync(path.join(workspace, 'skills', 'pdf-tools', 'stale.txt'))).toBe(false);
    expect(fs.existsSync(path.join(workspace, 'skills', 'pdf-tools', 'scripts', 'run.sh'))).toBe(true);
  });

  it('honours a name override and rejects an invalid skill name', async () => {
    stubFetch('Bad_Name');
    const app = buildApp(workspace);
    const bad = await supertest.default(app).post(URL).set(auth(ADMIN_KEY)).send({ id: 'acme/skills' });
    expect(bad.status).toBe(400);
    expect(bad.body.error).toMatch(/name parameter/);

    const ok = await supertest.default(app).post(URL).set(auth(ADMIN_KEY)).send({ id: 'acme/skills', name: 'good-name' });
    expect(ok.status).toBe(201);
    expect(fs.existsSync(path.join(workspace, 'skills', 'good-name', 'SKILL.md'))).toBe(true);
  });

  it('leaves nothing behind when the copy is rejected (escaping symlink)', async () => {
    const cleanups = stubFetch('pdf-tools', (dir) => fs.symlinkSync('/etc/hostname', path.join(dir, 'leak')));
    const res = await supertest.default(buildApp(workspace)).post(URL).set(auth(ADMIN_KEY)).send({ id: 'acme/skills/pdf-tools' });
    expect(res.status).toBe(400);
    expect(res.body.error).toMatch(/outside the skill/);
    expect(fs.readdirSync(path.join(workspace, 'skills'))).toEqual([]);
    expect(cleanups.every((p) => !fs.existsSync(p))).toBe(true);
  });

  it.each([
    [404, 'Repository acme/nope not found (or not public) on GitHub'],
    [504, 'Timed out fetching acme/slow from GitHub'],
    [502, 'Failed to fetch acme/x from GitHub'],
  ])('passes a %i fetch error through', async (status, message) => {
    mockFetch.mockRejectedValue(new RegistryInstallError(status, message));
    const res = await supertest.default(buildApp(workspace)).post(URL).set(auth(ADMIN_KEY)).send({ id: 'acme/x' });
    expect(res.status).toBe(status);
    expect(res.body.error).toBe(message);
  });

  it('hides unexpected error text behind a generic 500', async () => {
    jest.spyOn(console, 'error').mockImplementation(() => {});
    mockFetch.mockRejectedValue(new Error('EACCES: /some/internal/path'));
    const res = await supertest.default(buildApp(workspace)).post(URL).set(auth(ADMIN_KEY)).send({ id: 'acme/x' });
    expect(res.status).toBe(500);
    expect(res.body.error).toBe('Failed to install skill');
  });

  it('installs into the shared scope', async () => {
    const name = `reg-test-${process.pid}-${Date.now()}`;
    stubFetch(name);
    try {
      const res = await supertest.default(buildApp(workspace)).post(URL).set(auth(ADMIN_KEY))
        .send({ id: `acme/skills/${name}`, scope: 'shared' });
      expect(res.status).toBe(201);
      expect(res.body.scope).toBe('shared');
      expect(fs.existsSync(path.join(SHARED_SKILLS_DIR, name, 'scripts', 'run.sh'))).toBe(true);
    } finally {
      fs.rmSync(path.join(SHARED_SKILLS_DIR, name), { recursive: true, force: true });
    }
  });
});
