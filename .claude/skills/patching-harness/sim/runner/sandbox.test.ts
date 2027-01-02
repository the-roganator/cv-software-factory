/**
 * The two scripts of a job that holds a secret, scripts/locked-tools.sh and scripts/sandbox.sh, run as a step runs them,
 * by their own code, on the shims that stand in for the runner's machine (README.md, "A job's sandbox"). What is
 * tested is that a fault in either, or in a step's call of them, shows here: each `it` names the one it would catch.
 */
import { execFile } from 'node:child_process';
import {
  copyFileSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { type TestGateway, testGateway } from '../world/test-gateway.ts';
import { World } from '../world/world.ts';
import { macTools, PRELOAD, processEnvironment, SHIMS } from './environment.ts';
import { RefusingProxy } from './gateway.ts';
import { planOf, readUnit } from './systemd-run.ts';

const run = promisify(execFile);
const ROOT = join(import.meta.dirname, '../../../../..');
const NOW = Date.parse('2026-12-01T12:00:00Z');
const SANDBOX = 'factory/scripts/sandbox.sh';

const proxy = new RefusingProxy();
const world = World.empty({ now: () => NOW });
const tools = macTools(ROOT, ['node', 'pnpm']);
let gateway: TestGateway;
let root: string;
let jobs = 0;

beforeAll(async () => {
  await proxy.start();
  gateway = await testGateway(world);
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sim-sandbox-')));
});
afterAll(async () => {
  await proxy.stop();
  await gateway.close();
  rmSync(root, { recursive: true, force: true });
});

interface Said {
  code: number;
  stdout: string;
  stderr: string;
}

/** A job of its own: its folders, a checkout that holds the scripts and what they read, and its steps. */
function job(files: Record<string, string> = {}) {
  const folder = join(root, `job-${++jobs}`);
  const [workspace, temp] = [join(folder, 'workspace'), join(folder, 'temp')];
  const factory = join(workspace, 'factory');
  mkdirSync(temp, { recursive: true });
  for (const file of [
    'scripts/locked-tools.sh',
    'scripts/sandbox.sh',
    'mise.lock',
    '.devcontainer/Dockerfile',
    'deploy/images/trivy/Dockerfile',
  ]) {
    mkdirSync(dirname(join(factory, file)), { recursive: true });
    copyFileSync(join(ROOT, file), join(factory, file));
  }
  for (const [file, text] of Object.entries(files)) writeFileSync(join(factory, file), text);
  const pathFile = join(folder, 'path');
  writeFileSync(pathFile, '');
  const step = async (script: string, env: Record<string, string> = {}): Promise<Said> => {
    const extraPath = readFileSync(pathFile, 'utf8').split('\n').filter(Boolean);
    const environment = processEnvironment(
      {
        root,
        home: join(folder, 'home'),
        tmp: join(folder, 'tmp'),
        shimDirs: [world.shimDir(), SHIMS],
        toolPaths: tools,
        extraPath,
        gateway: gateway.url,
        token: gateway.token,
        proxy: proxy.url,
        clockOffsetMs: NOW - Date.now(),
        preload: PRELOAD,
        gitRoot: join(root, 'git'),
      },
      { RUNNER_TEMP: temp, GITHUB_WORKSPACE: workspace, GITHUB_PATH: pathFile, ...env },
    );
    try {
      const { stdout, stderr } = await run('/bin/bash', ['-e', '-c', script], { cwd: workspace, env: environment });
      return { code: 0, stdout, stderr };
    } catch (error) {
      const failed = error as { code: number; stdout: string; stderr: string };
      return { code: failed.code, stdout: failed.stdout, stderr: failed.stderr };
    }
  };
  return { folder, workspace, factory, temp, step };
}

/** A job whose Node is installed, as every job that has a sandbox has it. */
async function withNode() {
  const made = job();
  expect(await made.step('factory/scripts/locked-tools.sh node')).toMatchObject({ code: 0 });
  return made;
}

const node = (code: string) => `node -e ${JSON.stringify(code)}`;

describe('a job’s locked tools', { timeout: 60_000 }, () => {
  it('are installed by the script’s own code, each a stand-in the later steps find first', async () => {
    const { folder, step } = job();
    const installed = await step('factory/scripts/locked-tools.sh node pnpm mise cosign crane helm kustomize yq');
    expect(installed).toMatchObject({ code: 0, stderr: '' });
    expect(installed.stdout).toMatch(/^cosign, from https:\/\/github\.com\/sigstore\/cosign\/releases\/download\//m);
    expect(installed.stdout).toMatch(/^node, from https:\/\/nodejs\.org\/dist\/v[\d.]+\/node-v[\d.]+-linux-x64/m);
    const bin = join(folder, 'factory-tools', 'bin');
    const found = await step('for tool in node pnpm mise cosign crane helm kustomize yq; do command -v "$tool"; done');
    expect(found.stdout.trim().split('\n').map(dirname)).toEqual(Array(8).fill(bin));
    // The world's fakes answer for those it has, and the Mac's own run for the rest.
    expect((await step('mise --version')).stdout).toContain('(simulated)');
    expect((await step('crane nothing x')).stderr).toContain("the simulation's crane");
    expect((await step('pnpm --version')).stdout).toMatch(/^\d+\.\d+\.\d+\n$/);
    expect((await step('yq --version')).stdout).toContain('yq');
    // Nothing of the script's is left behind, and nothing was put where the Mac's user cannot.
    expect(readdirSync(folder).filter((name) => name.startsWith('script-'))).toEqual([]);
  });

  it('are refused where the checksum locked is not the download’s', async () => {
    const lock = readFileSync(join(ROOT, 'mise.lock'), 'utf8');
    const url = /https:\/\/github\.com\/sigstore\/cosign\/releases\/download\/([^/]+)\/(cosign-linux-amd64)/.exec(lock);
    const [, tag = '', name = ''] = url ?? [];
    world.publishRelease('sigstore/cosign', tag, { at: NOW - 86_400_000, assets: [{ name }] });
    const { folder, step } = job();
    const refused = await step('factory/scripts/locked-tools.sh node cosign');
    expect(refused.code).not.toBe(0);
    expect(refused.stderr).toContain('did NOT match');
    expect(existsSync(join(folder, 'factory-tools/bin/cosign'))).toBe(false);
    delete world.data.releases['sigstore/cosign'];
  });

  it('are refused where the release has no such download, or its host does not answer', async () => {
    world.publishRelease('mikefarah/yq', 'v0.0.1', { at: NOW - 86_400_000, assets: [{ name: 'yq_linux_amd64' }] });
    expect((await job().step('factory/scripts/locked-tools.sh yq')).stderr).toContain('returned error: 404');
    delete world.data.releases['mikefarah/yq'];
    world.fault({ host: 'nodejs.org', answer: { status: 503 } });
    expect((await job().step('factory/scripts/locked-tools.sh node')).stderr).toContain('returned error: 503');
    world.clearFaults();
  });

  it('have Trivy from the image its Dockerfile pins, as a binary that answers as the image does', async () => {
    const image = 'ghcr.io/aquasecurity/trivy:0.77.0';
    const { digest } = world.publishImage(image, { contents: { results: [] } });
    const { step } = job({ 'deploy/images/trivy/Dockerfile': `FROM ${image}@${digest}\n` });
    const installed = await step('factory/scripts/locked-tools.sh node trivy');
    expect(installed).toMatchObject({ code: 0, stderr: '' });
    const pulled = await step(
      `mkdir -p "$RUNNER_TEMP/trivy"; ${SANDBOX} --write "$RUNNER_TEMP/trivy" -- /opt/factory-tools/bin/trivy image --cache-dir "$RUNNER_TEMP/trivy" --quiet --download-db-only --db-repository ghcr.io/aquasecurity/trivy-db:2; ls "$RUNNER_TEMP/trivy/db"`,
    );
    expect(pulled).toMatchObject({ code: 0, stderr: '' });
    expect(pulled.stdout).toContain('metadata.json');
  });
});

describe('a job’s sandbox', { timeout: 60_000 }, () => {
  it('gives a tool the variables the step names, and no other of the job’s', async () => {
    const { step } = await withNode();
    const said = await step(
      `${SANDBOX} --env NAMED --env UNSET -- ${node('console.log(JSON.stringify(process.env))')}`,
      {
        NAMED: 'a value',
        SCAN_STATE_KEY: 'the-key',
        GH_TOKEN: 'the-token',
      },
    );
    expect(said).toMatchObject({ code: 0, stderr: '' });
    expect(said.stdout).not.toMatch(/the-key|the-token/);
    const env = JSON.parse(said.stdout) as Record<string, string>;
    expect(env.NAMED).toBe('a value');
    for (const name of ['UNSET', 'RUNNER_TEMP', 'GITHUB_WORKSPACE', 'GITHUB_ACTIONS', 'GITHUB_PATH', 'CI'])
      expect(env, name).not.toHaveProperty(name);
    // sandbox.sh's own, its PATH the job's tools and the system: no shim of the world's, and no tool it did not install.
    expect(env).toMatchObject({ GIT_CONFIG_KEY_0: 'safe.directory', GIT_CONFIG_VALUE_0: '*' });
    expect(env.PATH?.split(':').slice(1)).toEqual(['/usr/bin', '/bin']);
  });

  it('keeps the simulation’s fences: its hosts, its clock, its repositories, and no network', async () => {
    const { step } = await withNode();
    const bare = join(root, 'git', 'o', 'r.git');
    await run('git', ['init', '-q', '--bare', bare]);
    const reads = [
      'const answer = await fetch("https://nodejs.org/dist/index.json");',
      'console.log(answer.status, new Date().toISOString().slice(0, 10));',
      'const git = (await import("node:child_process")).spawnSync;',
      'console.log(git("git", ["ls-remote", "https://github.com/o/r.git"]).status);',
      'console.log(String(git("git", ["ls-remote", "https://example.com/x"]).stderr).includes("not allowed"));',
    ].join(' ');
    const said = await step(`${SANDBOX} -- node --input-type=module -e '${reads}'`);
    expect(said).toMatchObject({ code: 0, stdout: `200 2026-12-01\n0\ntrue\n` });
  });

  it('starts a tool in an empty /tmp of its own, its home too, which goes with it', async () => {
    const { folder, step } = await withNode();
    const look =
      'const fs = require("fs"); const os = require("os"); fs.writeFileSync("left", ""); console.log(process.cwd() === fs.realpathSync(os.homedir()), process.cwd() === fs.realpathSync(os.tmpdir()), fs.readdirSync(".").join())';
    for (const _ of [1, 2])
      expect(await step(`${SANDBOX} -- node -e '${look}'`)).toMatchObject({ code: 0, stdout: 'true true left\n' });
    expect(readdirSync(folder).filter((name) => name.startsWith('sandbox-'))).toEqual([]);
  });

  it('refuses a path of the job’s the step did not show it, and lets the one it did be read and written', async () => {
    const { temp, step } = await withNode();
    writeFileSync(join(temp, 'last.json'), 'the last state');
    mkdirSync(join(temp, 'scan'));
    const copy = `node -e 'const [, from, to] = process.argv; const fs = require("fs"); fs.copyFileSync(from, to); fs.symlinkSync("/etc/hosts", to + ".link")' "$RUNNER_TEMP/last.json" "$RUNNER_TEMP/scan/next.json"`;
    const shown = await step(`${SANDBOX} --read "$RUNNER_TEMP/last.json" --write "$RUNNER_TEMP/scan" -- ${copy}`);
    expect(shown).toMatchObject({ code: 0, stderr: '' });
    expect(readFileSync(join(temp, 'scan/next.json'), 'utf8')).toBe('the last state');
    // The script takes what is no file or folder out of what the tool wrote.
    expect(readdirSync(join(temp, 'scan'))).toEqual(['next.json']);
    const hidden = await step(`${SANDBOX} --write "$RUNNER_TEMP/scan" -- ${copy}`);
    expect(hidden.code).toBe(1);
    expect(hidden.stderr).toContain('last.json: name it with --read or --write');
    const config = await step(`${SANDBOX} --env DOCKER_CONFIG -- ${node('0')}`, { DOCKER_CONFIG: join(temp, 'scan') });
    expect(config.stderr).toContain('is not shown');
  });

  it('refuses a tool the job did not install, though the world has a shim of it', async () => {
    const { step } = await withNode();
    expect((await step(`${SANDBOX} -- cosign version`)).stderr).toContain('no cosign to run');
    const shim = await step(`${SANDBOX} -- "$(command -v cosign)" version`);
    expect(shim.code).toBe(1);
    expect(shim.stderr).toContain('is not one scripts/locked-tools.sh put in');
  });

  it('ends as the command does, at its limit too, with nothing it started left running', async () => {
    const { temp, step } = await withNode();
    expect(await step(`echo given | ${SANDBOX} -- ${node('process.stdin.pipe(process.stdout)')}`)).toMatchObject({
      code: 0,
      stdout: 'given\n',
    });
    expect((await step(`${SANDBOX} -- ${node('process.exit(7)')}`)).code).toBe(7);
    expect((await step(`${SANDBOX} -- ${node('process.kill(process.pid, 9)')}`)).code).toBe(255);
    mkdirSync(join(temp, 'scan'));
    const leaves = `/bin/bash -c '(/bin/sleep 3; echo late > "$1/late") & sleep 0' - "$RUNNER_TEMP/scan"`;
    expect((await step(`${SANDBOX} --write "$RUNNER_TEMP/scan" -- ${leaves}`)).code).toBe(0);
    const started = performance.now();
    expect((await step(`${SANDBOX} --timeout 1 -- ${node('setTimeout(() => {}, 60_000)')}`)).code).toBe(1);
    expect(performance.now() - started).toBeLessThan(30_000);
    await new Promise((done) => setTimeout(done, 3_500));
    expect(existsSync(join(temp, 'scan/late'))).toBe(false);
  });
});

describe('the runner’s systemd-run', () => {
  const line = (...options: string[]) => ['--pipe', '--wait', ...options, '--', '/bin/echo', 'x'];

  it('refuses what it does not know, and a call that would not wait for the command', () => {
    expect(() => readUnit(line('--property=NewProperty=yes'), {})).toThrow('Unknown assignment: NewProperty');
    expect(() => readUnit(line('--scope'), {})).toThrow('takes no --scope');
    expect(() => readUnit(['--pipe', '--', '/bin/echo'], {})).toThrow('without --wait');
    expect(() => readUnit(['--pipe', '--wait', '--', 'echo'], {})).toThrow('whole path');
  });

  it('takes a variable named alone from its own environment, and leaves out one that is not there', () => {
    const { variables } = readUnit(line('--setenv=A=b=c', '--setenv=GIVEN', '--setenv=LOST'), { GIVEN: 'g' });
    expect([...variables]).toEqual([
      ['A', 'b=c'],
      ['GIVEN', 'g'],
    ]);
  });

  it('runs as no user that was not made, and never without a limit', () => {
    const env = {
      SIM_JOB: root,
      SIM_FACTORY_TOOLS: join(root, 't'),
      SIM_PRELOAD: '/p',
      SIM_PROXY: 'p',
      SIM_GIT_ROOT: '/g',
    };
    const plan = (...options: string[]) => planOf(readUnit(line(...options), env), env, '/t', '/c');
    expect(() => plan('--property=RuntimeMaxSec=5', '--property=User=nobody-made')).toThrow('no user nobody-made');
    expect(() => plan('--property=DynamicUser=yes')).toThrow('no limit');
    expect(plan('--property=RuntimeMaxSec=5', '--setenv=HOME=/tmp')).toMatchObject({
      executable: '/bin/echo',
      args: ['x'],
      limitMs: 5000,
      env: { HOME: '/t', GIT_ALLOW_PROTOCOL: 'file' },
    });
    expect(() => planOf(readUnit(line(), {}), {}, '/t', '/c')).toThrow('outside a simulated job');
  });
});
