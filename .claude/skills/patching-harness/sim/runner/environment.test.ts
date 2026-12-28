import { execFile, execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { ENV, REFUSED_STATUS } from '../ports.ts';
import {
  findMise,
  macTools,
  PRELOAD,
  type ProcessEnvironmentOptions,
  processEnvironment,
  SECRET_NAME,
  SHIMS,
} from './environment.ts';
import { RefusingProxy } from './gateway.ts';

const run = promisify(execFile);
const TEN_DAYS = 10 * 24 * 60 * 60 * 1000;
/** What the Mac's environment might hold, none of which a step may see. */
const MACS = {
  GH_TOKEN: 'gho_martins',
  GITHUB_TOKEN: 'ghs_apps',
  NPM_TOKEN: 'npm_martins',
  AWS_SECRET_ACCESS_KEY: 'aws',
  FOO_KEY: 'foo',
  SOME_PASSWORD: 'hunter2',
  ANTHROPIC_API_KEY: 'sk-ant',
};

const proxy = new RefusingProxy();
let root: string;
let options: ProcessEnvironmentOptions;
const saved: Record<string, string | undefined> = {};

beforeAll(async () => {
  await proxy.start();
  root = realpathSync(mkdtempSync(join(tmpdir(), 'sim-environment-')));
  const world = join(root, 'world-shims');
  mkdirSync(world);
  writeFileSync(join(world, 'trivy'), '#!/bin/sh\necho fake trivy\n', { mode: 0o755 });
  options = {
    root,
    home: join(root, 'home'),
    tmp: join(root, 'tmp'),
    shimDirs: [world, SHIMS],
    toolPaths: [],
    extraPath: [join(root, 'added')],
    gateway: 'http://127.0.0.1:9',
    token: 'the-runs-token',
    proxy: proxy.url,
    clockOffsetMs: TEN_DAYS,
    preload: PRELOAD,
    gitRoot: join(root, 'git'),
  };
  for (const [name, value] of Object.entries(MACS)) {
    saved[name] = process.env[name];
    process.env[name] = value;
  }
});
afterAll(async () => {
  for (const [name, value] of Object.entries(saved)) {
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  }
  await proxy.stop();
  rmSync(root, { recursive: true, force: true });
});

/** Runs a command as a step's process, its whole environment the one given, and gives back what it printed. */
async function step(command: string, env: Record<string, string>): Promise<{ code: number; out: string }> {
  try {
    const { stdout, stderr } = await run('/bin/bash', ['--noprofile', '--norc', '-c', command], { env, cwd: root });
    return { code: 0, out: `${stdout}${stderr}` };
  } catch (error) {
    const failed = error as { code: number; stdout: string; stderr: string };
    return { code: failed.code, out: `${failed.stdout}${failed.stderr}` };
  }
}

describe("a step's environment", () => {
  it('holds no token or key of the Mac’s', async () => {
    const { out } = await step('env', processEnvironment(options));
    const names = out.split('\n').map((line) => line.split('=')[0] ?? '');
    for (const name of Object.keys(MACS)) expect(names).not.toContain(name);
    for (const value of Object.values(MACS)) expect(out).not.toContain(value);
    expect(names.filter((name) => SECRET_NAME.test(name))).toEqual([ENV.token]);
  });

  it('holds a token the workflow passes, and no other', async () => {
    const env = processEnvironment(options, { GH_TOKEN: 'ghs_the_jobs' });
    const { out } = await step(
      'for name in GH_TOKEN GITHUB_TOKEN NPM_TOKEN; do printf "%s " "$(printenv "$name" || echo none)"; done',
      env,
    );
    expect(out.trim()).toBe('ghs_the_jobs none none');
  });

  it('keeps the fences whatever the job sets', () => {
    const env = processEnvironment(options, {
      PATH: '/opt/homebrew/bin',
      HTTPS_PROXY: '',
      GIT_ALLOW_PROTOCOL: 'https',
      NODE_OPTIONS: '--max-old-space-size=4096',
      [ENV.gateway]: 'http://example.com',
    });
    expect(env.PATH?.split(':')[0]).toBe(join(root, 'world-shims'));
    expect(env.PATH).not.toContain('/opt/homebrew/bin');
    expect(env.HTTPS_PROXY).toBe(proxy.url);
    expect(env.GIT_ALLOW_PROTOCOL).toBe('file');
    expect(env.NODE_OPTIONS).toBe(`--import ${PRELOAD} --max-old-space-size=4096`);
    expect(env[ENV.gateway]).toBe('http://127.0.0.1:9');
  });

  it('puts the fakes first on PATH, then what a step added, and the Mac’s mise alone', async () => {
    const env = processEnvironment(options);
    const path = (env.PATH ?? '').split(':');
    expect(path.slice(0, 3)).toEqual([join(root, 'world-shims'), SHIMS, join(root, 'added')]);
    expect(path).toContain(join(root, 'bin'));
    expect((await step('command -v trivy; command -v date; command -v sudo', env)).out.trim().split('\n')).toEqual([
      join(root, 'world-shims', 'trivy'),
      join(SHIMS, 'date'),
      join(SHIMS, 'sudo'),
    ]);
    expect(realpathSync(join(root, 'bin', 'mise'))).toBe(realpathSync(findMise()));
    expect(env.HOME).toBe(join(root, 'home'));
    expect(env.TMPDIR).toBe(join(root, 'tmp'));
  });

  it("gives the date shim the simulation's day", async () => {
    const { out } = await step('date -u +%Y-%m-%d', processEnvironment(options));
    const expected = new Date(Date.now() + TEN_DAYS).toISOString().slice(0, 10);
    const later = new Date(Date.now() + TEN_DAYS - 5000).toISOString().slice(0, 10);
    expect([expected, later]).toContain(out.trim());
    // A time the step names is its own: BSD's `date` takes it as `-r <seconds>`, GNU's as `-d @<seconds>`.
    const own = process.platform === 'darwin' ? '-r 0' : '-d @0';
    expect((await step(`date -u ${own} +%Y-%m-%d`, processEnvironment(options))).out.trim()).toBe('1970-01-01');
  });

  it('lets sudo run the command alone', async () => {
    expect((await step('sudo -n -u root echo as the runner', processEnvironment(options))).out.trim()).toBe(
      'as the runner',
    );
  });

  it('refuses a tool that goes round the preload, through the proxy, naming the host', async () => {
    if (!existsSync('/usr/bin/curl')) return;
    const { code, out } = await step('curl -sS https://example.com/', processEnvironment(options));
    expect(code).not.toBe(0);
    expect(out).toContain(String(REFUSED_STATUS));
    const plain = await step('curl -sS http://example.com/', processEnvironment(options));
    expect(plain.out).toContain('example.com');
  });

  it('lets git reach the bare repositories by their GitHub URLs, and nothing else', async () => {
    const bare = join(root, 'git', 'o', 'r.git');
    execFileSync('git', ['init', '-q', '--bare', bare]);
    const work = join(root, 'work');
    execFileSync('git', ['init', '-q', work]);
    execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@t', 'commit', '-q', '--allow-empty', '-m', 'one'], {
      cwd: work,
    });
    execFileSync('git', ['push', '-q', bare, 'HEAD:refs/heads/main'], { cwd: work });
    const env = processEnvironment(options);
    const reached = await step('git ls-remote https://github.com/o/r', env);
    expect(reached.code).toBe(0);
    expect(reached.out).toContain('refs/heads/main');
    const https = await step('git ls-remote https://example.com/x', env);
    expect(https.code).not.toBe(0);
    expect(https.out).toContain("transport 'https' not allowed");
    const ssh = await step('git ls-remote ssh://git@example.com/x', env);
    expect(ssh.code).not.toBe(0);
    expect(ssh.out).toContain("transport 'ssh' not allowed");
  });
});

describe("the Mac's mise tools", () => {
  it('stop at once, naming the checkout, where it holds no files or the Mac lacks a tool that is needed', () => {
    const origin = join(root, 'origin');
    mkdirSync(origin);
    writeFileSync(join(origin, 'mise.toml'), '[tools]\nnode = "0.0.1"\n');
    const git = (...args: string[]) =>
      execFileSync('git', ['-c', 'user.name=t', '-c', 'user.email=t@sim.invalid', ...args], { cwd: origin });
    git('init', '-q');
    git('add', '--all');
    git('commit', '-q', '--no-verify', '-m', 'a baseline');
    const clone = join(root, 'no-files');
    git('clone', '-q', '--no-checkout', origin, clone);
    expect(() => macTools(clone)).toThrow(`${clone} has no mise.toml, so it pins no tools`);
    expect(macTools(origin).filter((folder) => folder.includes('/node/'))).toEqual([]);
    expect(() => macTools(origin, ['node'])).toThrow(`This Mac has no node at the version ${origin} pins`);
  });

  it('are at the versions the checkout pins, whatever a checkout around it does, and none where the Mac lacks it', () => {
    const data = join(root, 'mise-data');
    for (const version of ['12.26.0', '12.30.1'])
      mkdirSync(join(data, 'installs', 'pnpm', version), { recursive: true });
    const around = join(root, 'around');
    const pins = (dir: string, pnpm: string) => {
      mkdirSync(dir, { recursive: true });
      writeFileSync(join(dir, 'mise.toml'), `[tools]\npnpm = "${pnpm}"\n`);
      return dir;
    };
    pins(around, '12.30.1');
    const was = process.env.MISE_DATA_DIR;
    const bin = process.env.MISE_INSTALL_PATH;
    process.env.MISE_INSTALL_PATH = findMise();
    process.env.MISE_DATA_DIR = data;
    const pnpms = (dir: string) => macTools(dir).filter((folder) => folder.includes('/pnpm/'));
    try {
      expect(pnpms(around)).toEqual([join(data, 'installs', 'pnpm', '12.30.1')]);
      expect(pnpms(pins(join(around, 'older'), '12.26.0'))).toEqual([join(data, 'installs', 'pnpm', '12.26.0')]);
      expect(pnpms(pins(join(around, 'lacking'), '12.29.0'))).toEqual([]);
      mkdirSync(join(around, 'none'));
      writeFileSync(join(around, 'none', 'mise.toml'), '');
      expect(pnpms(join(around, 'none'))).toEqual([]);
    } finally {
      for (const [name, value] of Object.entries({ MISE_DATA_DIR: was, MISE_INSTALL_PATH: bin })) {
        if (value === undefined) delete process.env[name];
        else process.env[name] = value;
      }
    }
  });
});
