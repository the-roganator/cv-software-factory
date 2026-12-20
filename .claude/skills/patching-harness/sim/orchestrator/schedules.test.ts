import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import type { GitHubEvent } from '../ports.ts';
import { VirtualClock } from './clock.ts';
import { EventLoop } from './loop.ts';
import { Schedules, schedulesAt } from './schedules.ts';

const REPO = 'the-roganator/cv-software-factory-scratch';
const dirs: string[] = [];
afterEach(() => {
  for (const d of dirs.splice(0)) rmSync(d, { recursive: true, force: true });
});

const env = { ...process.env, GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_NOSYSTEM: '1' };
const git = (dir: string, ...args: string[]) =>
  execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@t', ...args], { stdio: 'pipe', env });

/** A bare repository whose main has these workflow files. */
function repository(files: Record<string, string>) {
  const root = mkdtempSync(join(tmpdir(), 'sim-schedules-'));
  dirs.push(root);
  const bare = join(root, 'repo.git');
  const work = join(root, 'work');
  execFileSync('git', ['init', '-q', '--bare', '-b', 'main', bare]);
  execFileSync('git', ['init', '-q', '-b', 'main', work]);
  const write = (next: Record<string, string>) => {
    rmSync(join(work, '.github'), { recursive: true, force: true });
    mkdirSync(join(work, '.github/workflows'), { recursive: true });
    writeFileSync(join(work, 'README'), String(Math.random()));
    for (const [name, text] of Object.entries(next)) writeFileSync(join(work, '.github/workflows', name), text);
    git(work, 'add', '-A');
    git(work, 'commit', '-q', '-m', 'workflows');
    git(work, 'push', '-q', bare, 'main');
  };
  write(files);
  return { bare, write };
}

const SCAN = `name: vulnerabilities
on:
  schedule:
    - cron: '17 5 * * *'
  workflow_dispatch:
jobs: {}
`;

describe('the workflows’ schedules', () => {
  it('reads each cron line on main, with the workflows that name it', () => {
    const { bare } = repository({
      'vulnerabilities.yml': SCAN,
      'nightly.yaml': "on:\n  schedule:\n    - cron: '17 5 * * *'\n    - cron: '0 * * * *'\n",
      'ci.yml': 'on: [push, pull_request]\n',
      'broken.yml': 'on: [\n',
    });
    expect(schedulesAt(bare)).toEqual([
      { cron: '17 5 * * *', workflows: ['.github/workflows/nightly.yaml', '.github/workflows/vulnerabilities.yml'] },
      { cron: '0 * * * *', workflows: ['.github/workflows/nightly.yaml'] },
    ]);
  });

  it('says `schedule` at each time, and follows main as it changes', async () => {
    const { bare, write } = repository({ 'vulnerabilities.yml': SCAN });
    const loop = new EventLoop(new VirtualClock('2026-12-19T00:00:00Z'));
    const said: string[] = [];
    const schedules = new Schedules(loop, (event: GitHubEvent) =>
      said.push(`${loop.clock.iso()} ${event.name} ${event.payload.schedule}`),
    );
    schedules.sync(REPO, bare);
    schedules.sync(REPO, bare);
    await loop.advance(24 * 3_600_000);
    expect(said).toEqual(['2026-12-19T05:17:00.000Z schedule 17 5 * * *']);

    write({ 'vulnerabilities.yml': SCAN.replace('17 5', '0 6') });
    schedules.sync(REPO, bare);
    await loop.advance(24 * 3_600_000);
    expect(said.at(-1)).toBe('2026-12-20T06:00:00.000Z schedule 0 6 * * *');
    expect(said).toHaveLength(2);
    expect(schedules.kept).toEqual([`${REPO} 0 6 * * *`]);
  });
});
