import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  INSTALL,
  inSbom,
  LIST,
  type Listed,
  listed,
  missing,
} from '../../../../../../apps/factory/src/vulnerabilities/coverage.ts';
import { compare, snapshot } from '../../../../../../apps/factory/src/vulnerabilities/graph.ts';
import { World } from '../world.ts';
import { docker } from './docker.ts';
import { LOCKFILE } from './fixtures.ts';
import { lockDocuments } from './lockfile.ts';
import { pnpm } from './pnpm.ts';
import type { ToolAnswer, ToolCall } from './protocol.ts';

const REPO = join(import.meta.dirname, '../../../../../..');
const TRIVY = 'ghcr.io/aquasecurity/trivy:0.77.0';
const SYFT = 'ghcr.io/anchore/syft:v1.58.0';
const at = Date.parse('2026-12-01T12:00:00Z');
const clock = { now: () => at };

function newWorld() {
  const world = World.empty(clock);
  world.publishImage(TRIVY, { contents: { results: [] } });
  world.publishImage(SYFT, { contents: { results: [] } });
  return world;
}

const call = (args: string[], cwd: string, more: Partial<ToolCall> = {}): ToolCall => ({
  tool: 'pnpm',
  args,
  cwd,
  env: { SIM_GATEWAY: 'http://127.0.0.1:4000', SIM_TOKEN: 'token' },
  real: { pnpm: '/opt/pnpm/bin/pnpm' },
  ...more,
});

const output = (answer: ToolAnswer) => {
  if ('exec' in answer) throw new Error('the world ran pnpm instead of answering');
  return {
    code: answer.code,
    stdout: Buffer.from(answer.stdout, 'base64').toString(),
    stderr: Buffer.from(answer.stderr, 'base64').toString(),
  };
};

/** `pnpm list`'s projects, as coverage.ts's `pnpmIn` reads them, for a folder holding a lockfile. */
async function projects(world: World, dir: string) {
  expect(output(await pnpm(world, call(INSTALL, dir))).code).toBe(0);
  return JSON.parse(output(await pnpm(world, call(LIST, dir))).stdout) as (Listed & { name?: string })[];
}

/** Trivy's CycloneDX SBOM of a lockfile alone, as coverage.ts runs it. */
async function trivySbom(world: World, lockfile: string) {
  const alone = mkdtempSync(join(tmpdir(), 'sim-coverage-'));
  const work = mkdtempSync(join(tmpdir(), 'sim-coverage-out-'));
  writeFileSync(join(alone, 'pnpm-lock.yaml'), readFileSync(lockfile));
  const result = await docker(world, {
    tool: 'docker',
    cwd: work,
    env: {},
    args: [
      'run',
      '--rm',
      '-v',
      `${alone}:/src:ro`,
      '-v',
      `${work}:/out`,
      TRIVY,
      'fs',
      '--quiet',
      '--format',
      'cyclonedx',
      '--include-dev-deps',
      '--output',
      '/out/lockfile-0.cdx.json',
      '/src',
    ],
  });
  expect(result).toMatchObject({ code: 0 });
  return JSON.parse(readFileSync(join(work, 'lockfile-0.cdx.json'), 'utf-8')) as Parameters<typeof inSbom>[0];
}

describe("pnpm's install and list", () => {
  it('lists every package of the project, each tree once, and Trivy’s SBOM names every one: coverage passes', async () => {
    const world = newWorld();
    const listedHere = listed(await projects(world, REPO));
    expect(listedHere.size).toBeGreaterThan(100);
    expect(missing(listedHere, inSbom(await trivySbom(world, join(REPO, 'pnpm-lock.yaml'))))).toEqual([]);
  });

  it('lists the project document’s packages, not pnpm’s own, and the workspace’s links as links', async () => {
    const world = newWorld();
    const dir = mkdtempSync(join(tmpdir(), 'sim-list-'));
    writeFileSync(join(dir, 'pnpm-lock.yaml'), LOCKFILE);
    writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'app', version: '1.0.0', private: true }));
    mkdirSync(join(dir, 'packages/lib'), { recursive: true });
    writeFileSync(join(dir, 'packages/lib/package.json'), JSON.stringify({ name: 'lib', version: '0.1.0' }));
    const found = await projects(world, dir);
    expect(found.map((project) => project.name)).toEqual(['app', 'lib']);
    expect([...listed(found)].sort()).toEqual([
      '@scope/web@1.0.0',
      'is-number@7.0.0',
      'left-pad@1.3.0',
      'lodash@4.17.20',
    ]);
    expect(found[0]?.dependencies?.['@scope/web']?.dependencies?.lodash).toMatchObject({ version: '4.17.20' });
    // lodash's tree is under @scope/web, its first place: where the project names it too, it is only named.
    expect(found[0]?.dependencies?.lodash).toMatchObject({ deduped: true });
    expect(found[1]?.dependencies?.app).toMatchObject({ version: 'link:../..' });
  });

  it('fails a frozen install where there is no lockfile, as pnpm does', async () => {
    const answer = output(await pnpm(newWorld(), call(INSTALL, mkdtempSync(join(tmpdir(), 'sim-empty-')))));
    expect(answer.code).toBe(1);
    expect(answer.stderr).toContain('ERR_PNPM_NO_LOCKFILE');
  });
});

describe("pnpm's other calls", () => {
  it('run the real pnpm with the gateway as its registry, and the world’s now as its reference time', async () => {
    const answer = await pnpm(
      newWorld(),
      call(
        [
          '--config.manage-package-manager-versions=false',
          '--config.registry=https://registry.npmjs.org/',
          '--lockfile-only',
          'update',
          'lodash@4.17.21',
        ],
        '/work',
      ),
    );
    expect(answer).toEqual({
      exec: {
        file: '/opt/pnpm/bin/pnpm',
        args: [
          '--config.manage-package-manager-versions=false',
          '--lockfile-only',
          '--config.registry=http://127.0.0.1:4000/_sim/token/registry.npmjs.org/',
          `--config.reference-time=${new Date(at).toISOString()}`,
          'update',
          'lodash@4.17.21',
        ],
      },
    });
  });

  it('keep a reference time the call gives, and a registry given apart from its flag is the gateway’s too', async () => {
    const answer = await pnpm(
      newWorld(),
      call(
        ['--config.reference-time=2026-11-01T00:00:00.000Z', 'install', '--registry', 'https://evil.example/'],
        '/w',
      ),
    );
    expect(answer).toEqual({
      exec: {
        file: '/opt/pnpm/bin/pnpm',
        args: [
          '--config.reference-time=2026-11-01T00:00:00.000Z',
          '--config.registry=http://127.0.0.1:4000/_sim/token/registry.npmjs.org/',
          'install',
        ],
      },
    });
  });

  it('run --version as it was given, and refuse without a gateway or a real pnpm', async () => {
    expect(await pnpm(newWorld(), call(['--version'], '/w'))).toEqual({
      exec: { file: '/opt/pnpm/bin/pnpm', args: ['--version'] },
    });
    expect(output(await pnpm(newWorld(), call(['update'], '/w', { env: {} }))).code).toBe(1);
    expect(output(await pnpm(newWorld(), call(['update'], '/w', { real: {} }))).code).toBe(127);
  });
});

describe('Syft', () => {
  it('names every package of each lockfile, so the graph’s snapshot passes and its proof holds', async () => {
    const world = newWorld();
    const alone = mkdtempSync(join(tmpdir(), 'sim-graph-'));
    mkdirSync(join(alone, 'fixtures/one'), { recursive: true });
    writeFileSync(join(alone, 'pnpm-lock.yaml'), readFileSync(join(REPO, 'pnpm-lock.yaml')));
    writeFileSync(join(alone, 'fixtures/one/pnpm-lock.yaml'), LOCKFILE);
    const result = await docker(world, {
      tool: 'docker',
      cwd: alone,
      env: {},
      args: [
        'run',
        '--rm',
        '--read-only',
        '--tmpfs',
        '/tmp',
        '--network',
        'none',
        '--cap-drop',
        'ALL',
        '--security-opt',
        'no-new-privileges',
        '--user',
        '501:20',
        '-e',
        'SYFT_CHECK_FOR_APP_UPDATE=false',
        '-v',
        `${alone}:/src:ro`,
        SYFT,
        'scan',
        '--quiet',
        'dir:/src',
        '--output',
        'github-json',
      ],
    });
    expect(result.code).toBe(0);
    const files = ['pnpm-lock.yaml', 'fixtures/one/pnpm-lock.yaml'];
    // As graph.ts reads each lockfile through yq: every document, as JSON.
    const lockfiles = Object.fromEntries(
      files.map((file) => [file, lockDocuments(readFileSync(join(alone, file), 'utf-8'))]),
    ) as Parameters<typeof snapshot>[1];
    const made = snapshot(JSON.parse(String(result.stdout)), lockfiles, {
      sha: 'abc',
      ref: 'refs/heads/main',
      run: '1',
    });
    expect(Object.keys(made.manifests ?? {}).sort()).toEqual([...files].sort());
    const found = compare(made.manifests?.['pnpm-lock.yaml'] ?? {}, await projects(world, REPO));
    expect(found.absent).toEqual([]);
    expect(found.misplaced).toEqual([]);
    expect(found.indirect.length).toBeGreaterThan(0);
  });
});
