/**
 * What the simulation's processes say they read (`live.ts`): held while each runs, nothing once it has gone, and what
 * keeps a kept opening and the harness's clones from being taken away under them.
 */
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  rmSync,
  utimesSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';
import { inUse, live, takeAway, use } from './live.ts';
import { prune } from './scenarios/opening.ts';

/** What another process does just before the next rename. */
const onRename = vi.hoisted((): { now?: (() => void) | undefined } => ({}));
vi.mock('node:fs', async (original) => {
  const fs = await original<typeof import('node:fs')>();
  return {
    ...fs,
    renameSync: (from: string, to: string) => {
      onRename.now?.();
      fs.renameSync(from, to);
    },
  };
});

const dirs: string[] = [];
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'live-'));
  dirs.push(dir);
  return dir;
};
afterEach(() => {
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});

/** A process of the simulation's that says it reads `path`, once it has said so. */
async function reading(path: string, folder: string) {
  const script = `import(${JSON.stringify(join(import.meta.dirname, 'live.ts'))}).then(({ use }) => {
    use(${JSON.stringify(path)}, ${JSON.stringify(folder)}); console.log('said'); setInterval(() => {}, 1000); });`;
  const child = spawn(process.execPath, ['--no-warnings', '-e', script], { stdio: ['ignore', 'pipe', 'inherit'] });
  await new Promise((said) => child.stdout.once('data', said));
  return child;
}

it('holds what a process reads until it goes, however it goes', async () => {
  const folder = temp();
  const child = await reading('/work', folder);
  expect(live(folder)).toMatchObject([{ pid: child.pid, uses: ['/work'] }]);
  expect(inUse('/work', folder)).toBe(true);
  expect(inUse('/other', folder)).toBe(false);
  // Killed, so it takes nothing away itself: the next to look does.
  child.kill('SIGKILL');
  await new Promise((gone) => child.on('close', gone));
  expect(existsSync(join(folder, String(child.pid)))).toBe(true);
  expect(live(folder)).toEqual([]);
  expect(readdirSync(folder)).toEqual([]);
});

it('does not take another process for one that has gone and left its pid', () => {
  const folder = temp();
  use('/work', folder);
  const file = join(folder, String(process.pid));
  const self = JSON.parse(readFileSync(file, 'utf8'));
  writeFileSync(file, JSON.stringify({ ...self, started: 'Thu Jan  1 00:00:00 1970' }));
  expect(live(folder)).toEqual([]);
});

it('keeps the newest openings, and one a running process is copying, however old', () => {
  const [root, folder] = [temp(), temp()];
  const names = ['a', 'b', 'c', 'd', 'e'].map((letter) => letter.repeat(16));
  names.forEach((name, i) => {
    mkdirSync(join(root, name));
    writeFileSync(join(root, name, 'ready'), '');
    utimesSync(join(root, name, 'ready'), 1000 + i, 1000 + i);
  });
  mkdirSync(join(root, `${names[0]}.lock`));
  use(join(root, names[0] as string), folder);
  prune(root, folder);
  expect(readdirSync(root).sort()).toEqual([names[0], `${names[0]}.lock`, names[2], names[3], names[4]]);
});

it('stops copies.sh writing work/ while a simulation reads it, naming the run', async () => {
  const state = temp();
  const bin = temp();
  writeFileSync(join(bin, 'mise'), '#!/bin/sh\nshift 2\nexec "$@"\n', { mode: 0o755 });
  const child = await reading(join(state, 'work'), join(state, 'sim', 'live'));
  // No protocol but file: were it to go on, it would clone nothing.
  const env = {
    ...process.env,
    PATH: `${bin}:${process.env.PATH}`,
    PATCHING_HARNESS_STATE: state,
    GIT_ALLOW_PROTOCOL: 'file',
  };
  const script = join(import.meta.dirname, '../bin/copies.sh');
  try {
    for (const command of ['build', 'pin-images']) {
      const ran = spawnSync('bash', [script, command], { encoding: 'utf8', env });
      expect(ran.status, ran.stderr).toBe(1);
      expect(ran.stderr).toContain('copies.sh: a simulation is reading work/; let it end first:');
      expect(ran.stderr).toContain(String(child.pid));
    }
    expect(existsSync(join(state, 'work'))).toBe(false);
  } finally {
    child.kill('SIGKILL');
    await new Promise((gone) => child.on('close', gone));
  }
  const asked = execFileSync(process.execPath, ['--no-warnings', join(import.meta.dirname, 'live.ts')], {
    encoding: 'utf8',
    env,
  });
  expect(asked).toBe('');
});

it('puts a folder back when a process says it reads it as it is taken away', () => {
  const [root, folder] = [temp(), temp()];
  const [dir, going] = [join(root, 'kept'), join(root, 'kept.pruning')];
  mkdirSync(dir);
  onRename.now = () => {
    onRename.now = undefined;
    use(dir, folder);
  };
  takeAway(dir, going, folder);
  expect(readdirSync(root)).toEqual(['kept']);
});
