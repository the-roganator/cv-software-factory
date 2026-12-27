import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { type Mise, moveTool, refusalOf } from '../../../../../../apps/runner/src/pins.ts';
import { FAULTS } from '../faults.ts';
import { World } from '../world.ts';
import { worldFetch } from './fetch.ts';
import type { ToolCall } from './protocol.ts';
import { runTool } from './run.ts';

const REPO = join(import.meta.dirname, '../../../../../..');
const at = Date.parse('2026-12-01T12:00:00Z');
const clock = { now: () => at };
const DAY = 86_400_000;
const ASSETS = ['argocd-linux-arm64', 'argocd-linux-amd64', 'argocd-darwin-arm64', 'argocd-darwin-amd64'];

/**
 * The repository's own mise.toml and its mise.lock (or the lock given), copied, and the move of argocd from whichever
 * release that lock holds to the patch release after it: a real move of argocd on `main` changes what the test moves
 * from, not whether it passes.
 */
function setUp(lock = readFileSync(join(REPO, 'mise.lock'), 'utf-8')) {
  const dir = mkdtempSync(join(tmpdir(), 'sim-mise-'));
  writeFileSync(join(dir, 'mise.lock'), lock);
  copyFileSync(join(REPO, 'mise.toml'), join(dir, 'mise.toml'));
  const from = /^\[\[tools\.argocd\]\]\nversion = "(\d+)\.(\d+)\.(\d+)"$/m.exec(lock);
  if (!from) throw new Error('mise.lock holds no release of argocd');
  const [, major, minor, patch] = from;
  const move = {
    ecosystem: 'tool' as const,
    name: 'argocd',
    from: `${major}.${minor}.${patch}`,
    to: `${major}.${minor}.${Number(patch) + 1}`,
  };
  const world = World.empty(clock);
  world.publishRelease('argoproj/argo-cd', `v${move.from}`, {
    at: at - 40 * DAY,
    assets: ASSETS.map((name) => ({ name })),
  });
  return { world, dir, move };
}

/** mise as scripts/derive.ts's `miseIn` runs it: a failure is a throw with what mise wrote. */
const miseOf =
  (world: World): Mise =>
  async (dir, args) => {
    const answer = await runTool(world, { tool: 'mise', args, cwd: dir, env: {} });
    if ('exec' in answer) throw new Error('mise ran a binary');
    if (answer.code !== 0)
      throw Object.assign(new Error(`Command failed: mise ${args.join(' ')}`), {
        stderr: Buffer.from(answer.stderr, 'base64').toString(),
      });
  };

describe('mise lock', () => {
  const movesInLock = async (lock?: string) => {
    const { world, dir, move } = setUp(lock);
    const release = world.publishTool('argoproj/argo-cd', move.to, { at: at - 10 * DAY });
    const before = readFileSync(join(dir, 'mise.lock'), 'utf-8');
    await moveTool(dir, move, miseOf(world), worldFetch(world), at);
    const after = readFileSync(join(dir, 'mise.lock'), 'utf-8');
    let expected = before.replace(
      `[[tools.argocd]]\nversion = "${move.from}"`,
      `[[tools.argocd]]\nversion = "${move.to}"`,
    );
    for (const asset of release.assets) {
      const old = new RegExp(
        `checksum = "[^"]+"(\\n(?:checksum_source = "[^"]+"\\n)?)url = "https://github.com/argoproj/argo-cd/releases/download/v${move.from.replaceAll('.', '\\.')}/${asset.name}"\\nurl_api = "[^"]+"`,
      );
      expect(old.test(expected)).toBe(true);
      expected = expected.replace(
        old,
        `checksum = "${asset.digest}"$1url = "${asset.browser_download_url}"\nurl_api = "https://api.github.com/repos/argoproj/argo-cd/releases/assets/${asset.id}"`,
      );
    }
    expect(after).toBe(expected);
  };

  it('writes each platform’s download of the moved release, and leaves the rest of mise.lock byte for byte', () =>
    movesInLock());

  it('moves argocd from whichever release the lock holds, so a real move of it on main leaves the test as it was', () => {
    // The lock as it would read had main moved argocd on two patch releases: its version and its downloads' tags.
    const lock = readFileSync(join(REPO, 'mise.lock'), 'utf-8');
    const [held, release, patch] = /^\[\[tools\.argocd\]\]\nversion = "((\d+\.\d+)\.(\d+))"$/m.exec(lock) ?? [];
    const later = `${release}.${Number(patch) + 2}`;
    const moved = lock
      .replace(`[[tools.argocd]]\nversion = "${held}"`, `[[tools.argocd]]\nversion = "${later}"`)
      .replaceAll(`/argo-cd/releases/download/v${held}/`, `/argo-cd/releases/download/v${later}/`);
    expect(moved).not.toContain(`/download/v${held}/`);
    return movesInLock(moved);
  });

  it('moves a tool whose releases are tagged by its own name, as kustomize’s are', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-mise-'));
    const url = (version: string) =>
      `https://github.com/kubernetes-sigs/kustomize/releases/download/kustomize/v${version}/kustomize_v${version}_linux_amd64.tar.gz`;
    const lock = (version: string, checksum: string, api: string) =>
      `[[tools.kustomize]]\nversion = "${version}"\nbackend = "aqua:kubernetes-sigs/kustomize"\n\n[tools.kustomize."platforms.linux-x64"]\nchecksum = "${checksum}"\nurl = "${url(version)}"\nurl_api = "${api}"\n`;
    writeFileSync(join(dir, 'mise.toml'), '[tools]\nkustomize = "5"\n');
    writeFileSync(join(dir, 'mise.lock'), lock('5.8.3', 'sha256:old', 'https://api.github.com/old'));
    const world = World.empty(clock);
    const release = world.publishRelease('kubernetes-sigs/kustomize', 'kustomize/v5.8.4', {
      at: at - 10 * DAY,
      assets: [{ name: 'kustomize_v5.8.4_linux_amd64.tar.gz' }],
    });
    // Another module's release of the same repository, at the same version.
    world.publishRelease('kubernetes-sigs/kustomize', 'api/v5.8.4', { at: at - 9 * DAY, assets: [] });
    const move = { ecosystem: 'tool' as const, name: 'kustomize', from: '5.8.3', to: '5.8.4' };
    await moveTool(dir, move, miseOf(world), worldFetch(world), at);
    const [asset] = release.assets;
    expect(asset?.browser_download_url).toBe(url('5.8.4'));
    expect(readFileSync(join(dir, 'mise.lock'), 'utf-8')).toBe(
      lock(
        '5.8.4',
        String(asset?.digest),
        `https://api.github.com/repos/kubernetes-sigs/kustomize/releases/assets/${asset?.id}`,
      ),
    );
  });

  it('asks for a download outside GitHub by its own name with the version moved, its platform kept', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'sim-mise-'));
    writeFileSync(join(dir, 'mise.toml'), '[tools]\nhelm = "4"\n');
    writeFileSync(
      join(dir, 'mise.lock'),
      '[[tools.helm]]\nversion = "4.3.2"\nbackend = "aqua:helm/helm"\n\n[tools.helm."platforms.linux-arm64"]\nurl = "https://get.helm.sh/helm-v4.3.2-linux-arm64.tar.gz"\n',
    );
    // The world has the release and serves nothing at get.helm.sh, so the refusal names what mise asked for.
    const world = World.empty(clock);
    world.publishRelease('helm/helm', 'v4.3.3', { at: at - 10 * DAY, assets: [{ name: 'helm.asc' }] });
    const move = { ecosystem: 'tool' as const, name: 'helm', from: '4.3.2', to: '4.3.3' };
    const error = await moveTool(dir, move, miseOf(world), worldFetch(world), at).catch((thrown: unknown) => thrown);
    expect((error as Error).message).toContain('https://get.helm.sh/helm-v4.3.3-linux-arm64.tar.gz');
  });

  it('fails as mise does where the release has no such download: the step’s refusal of a lock', async () => {
    const { world, dir, move } = setUp();
    world.publishRelease('argoproj/argo-cd', `v${move.to}`, {
      at: at - 10 * DAY,
      assets: [{ name: 'argocd-linux-arm64' }],
    });
    const error = await moveTool(dir, move, miseOf(world), worldFetch(world), at).catch((thrown: unknown) => thrown);
    expect(refusalOf(error).kind).toBe('lock');
    expect((error as Error).message).toContain(`mise refused argocd@${move.to}: `);
    expect((error as Error).message).toMatch(/no asset argocd-linux-amd64/);
  });

  it('fails as mise does where GitHub does not answer: a refusal a later scan may not meet', async () => {
    const { world, dir, move } = setUp();
    world.publishTool('argoproj/argo-cd', move.to, { at: at - 10 * DAY });
    world.fault(FAULTS.serverError('api.github.com', '/repos/argoproj/argo-cd/releases/tags/'));
    const error = await moveTool(dir, move, miseOf(world), worldFetch(world), at).catch((thrown: unknown) => thrown);
    expect(refusalOf(error).kind).toBe('unanswered');
    expect((error as Error).message).toContain('HTTP status server error (503');
  });
});

describe("mise's other commands", () => {
  const call = (args: string[], more: Partial<ToolCall> = {}): ToolCall => ({
    tool: 'mise',
    args,
    cwd: '/w',
    env: { PATH: '/usr/bin:/bin' },
    ...more,
  });
  const text = async (world: World, args: string[], more: Partial<ToolCall> = {}) => {
    const answer = await runTool(world, call(args, more));
    if ('exec' in answer) return answer;
    return { code: answer.code, stdout: Buffer.from(answer.stdout, 'base64').toString() };
  };

  it('names the world’s own pnpm shim for `which`, and the Mac’s for a tool the world does not shim', async () => {
    const world = World.empty(clock);
    expect(await text(world, ['which', 'pnpm'])).toEqual({ code: 0, stdout: `${join(world.shimDir(), 'pnpm')}\n` });
    // The first `sh` on the PATH, as `which` finds it: `/bin/sh` on a Mac, `/usr/bin/sh` on GitHub's Ubuntu.
    const sh = (process.env.PATH ?? '')
      .split(':')
      .map((dir) => join(dir, 'sh'))
      .find((file) => existsSync(file));
    expect(await text(world, ['which', 'sh'])).toEqual({ code: 0, stdout: `${sh}\n` });
  });

  it('runs the command `exec` is given, with the PATH as it is', async () => {
    expect(await text(World.empty(clock), ['exec', 'pnpm@12.26.0', '--', 'node', 'coverage.ts', '--x'])).toEqual({
      exec: { file: 'node', args: ['coverage.ts', '--x'] },
    });
  });

  it('runs `exec` of a version the world does not shim on the Mac’s own install of it, and refuses one it lacks', async () => {
    const data = mkdtempSync(join(tmpdir(), 'sim-mise-data-'));
    for (const version of ['24.22.3', '24.23.0', '24.23.1']) {
      mkdirSync(join(data, 'installs', 'node', version, 'bin'), { recursive: true });
      writeFileSync(join(data, 'installs', 'node', version, 'bin', 'node'), '#!/bin/sh\n', { mode: 0o755 });
    }
    const was = process.env.MISE_DATA_DIR;
    process.env.MISE_DATA_DIR = data;
    try {
      const world = World.empty(clock);
      const bin = (version: string) => join(data, 'installs', 'node', version, 'bin');
      expect(await text(world, ['exec', 'node@24.23.0', '--', 'node', '--version'])).toEqual({
        exec: {
          file: join(bin('24.23.0'), 'node'),
          args: ['--version'],
          env: { PATH: `${bin('24.23.0')}:/usr/bin:/bin` },
        },
      });
      // A prefix is the newest it matches, as mise reads one.
      expect(await text(world, ['exec', 'node@24.23', '--', 'node', 'x.js'])).toMatchObject({
        exec: { file: join(bin('24.23.1'), 'node') },
      });
      expect(await text(world, ['exec', 'node@24.25.0', '--', 'node', 'x.js'])).toMatchObject({ code: 1 });
      const refused = (await runTool(world, call(['exec', 'node@24.25.0', '--', 'node']))) as { stderr: string };
      expect(Buffer.from(refused.stderr, 'base64').toString()).toContain('node@24.25.0 is not installed on the Mac');
    } finally {
      if (was === undefined) delete process.env.MISE_DATA_DIR;
      else process.env.MISE_DATA_DIR = was;
    }
  });

  it('trusts, says its version, and refuses what it does not do', async () => {
    const world = World.empty(clock);
    expect(await text(world, ['trust', '/w/mise.toml'])).toEqual({ code: 0, stdout: '' });
    expect((await text(world, ['--version'])) as { stdout: string }).toMatchObject({ code: 0 });
    expect((await text(world, ['install'])) as { code: number }).toMatchObject({ code: 1 });
  });
});
