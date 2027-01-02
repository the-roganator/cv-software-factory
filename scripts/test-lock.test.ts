import { type ChildProcess, spawn } from 'node:child_process';
import { appendFileSync, existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { isQuick } from './test-lock.ts';

describe('a vitest run that waits for no one', () => {
  it.each([
    'run scripts/tidy.test.ts',
    'run --project database packages/store/test/store.test.ts -t name',
    'run /a/worktree/scripts/tidy.test.ts:12 apps/console/web/test/doors.test.tsx',
  ])('is a few unit or database test files by name: %s', (args) => {
    expect(isQuick(args.split(' '), {})).toBe(true);
  });

  it.each([
    'run',
    'run --project unit --project database',
    'run -t name',
    'run apps/factory/test',
    'run scripts/tidy.test.ts apps/factory/test',
    'run --project simulation sim/scenarios/factory-C.test.ts',
    'run sim/orchestrator/store-clock.db.test.ts',
    'run apps/factory/test/browser/probe.test.ts',
    `run ${Array.from({ length: 11 }, (_, i) => `scripts/${i}.test.ts`).join(' ')}`,
  ])('is no other: %s', (args) => {
    expect(isQuick(args.split(' '), {})).toBe(false);
  });

  it('is not the patching rules over more histories', () => {
    const args = ['run', '--project', 'database', 'apps/factory/test/vulnerabilities/history.test.ts'];
    expect(isQuick(args, { HISTORIES: '20000' })).toBe(false);
  });
});

const CLI = join(import.meta.dirname, 'test-lock.ts');
let dir: string;
let log: string;
const running: ChildProcess[] = [];
beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), 'test-lock-'));
  log = join(dir, 'log');
  appendFileSync(log, '');
});
afterEach(() => {
  for (const child of running.splice(0)) killAll(child);
  rmSync(dir, { recursive: true, force: true });
});

/** Kills a run and what it started, as the group they are. */
function killAll(child: ChildProcess) {
  try {
    process.kill(-(child.pid as number), 'SIGKILL');
  } catch {}
}

/** A run of `script` in its turn. It inherits no turn and no CI from this test's own run. */
function run(name: string, script: string, env: Record<string, string> = {}) {
  const child = spawn(process.execPath, [CLI, name, '/bin/sh', '-c', script], {
    env: {
      ...process.env,
      CI: '',
      TEST_LOCK_HELD_BY: '',
      TEST_LOCK: join(dir, 'tests.lock'),
      LOG: log,
      DIR: dir,
      ...env,
    },
    stdio: ['ignore', 'ignore', 'pipe'],
    detached: true,
  });
  running.push(child);
  const run = { child, said: '', ended: new Promise<number | null>((resolve) => child.once('exit', resolve)) };
  child.stderr.on('data', (chunk) => {
    run.said += chunk;
  });
  return run;
}
/** Says it started, and ends once the test lets it. */
const held = (name: string) => `echo ${name} >> "$LOG"; until [ -e "$DIR/${name}.go" ]; do sleep 0.05; done`;
const go = (name: string) => appendFileSync(join(dir, `${name}.go`), '');
const started = () => readFileSync(log, 'utf8').split('\n').filter(Boolean);
const until = (check: () => void) => vi.waitFor(check, { timeout: 15_000, interval: 50 });

// The lock is macOS's lockf, and CI's runners are Linux.
describe.runIf(process.platform === 'darwin')('on a Mac', { timeout: 30_000 }, () => {
  it('runs one at a time, in the order they asked, and says whom a run waits for', async () => {
    const first = run('first', held('first'));
    await until(() => expect(started()).toEqual(['first']));
    const second = run('second', held('second'));
    await until(() => expect(second.said).toMatch(/second waits its turn.*Running now: first in .*pid \d+/));
    const third = run('third', held('third'));
    await until(() => expect(third.said).toContain('third waits its turn'));
    expect(started()).toEqual(['first']);
    go('first');
    await until(() => expect(started()).toEqual(['first', 'second']));
    await until(() => expect(third.said).toContain('Running now: second'));
    go('second');
    await until(() => expect(started()).toEqual(['first', 'second', 'third']));
    go('third');
    expect(await Promise.all([first.ended, second.ended, third.ended])).toEqual([0, 0, 0]);
  });

  it('passes the turn on from a run that was killed, and past one killed as it waited', async () => {
    const first = run('first', held('first'));
    await until(() => expect(started()).toEqual(['first']));
    const second = run('second', held('second'));
    await until(() => expect(second.said).toContain('waits its turn'));
    const third = run('third', held('third'));
    await until(() => expect(third.said).toContain('waits its turn'));
    killAll(second.child);
    killAll(first.child);
    await until(() => expect(started()).toEqual(['first', 'third']));
    for (const name of ['first', 'third']) go(name);
  });

  it('keeps the turn while the command runs on, though the run itself was killed', async () => {
    const first = run(
      'first',
      `${held('first')}; "${process.execPath}" "${CLI}" inner /bin/sh -c 'echo inner >> "$LOG"'`,
    );
    await until(() => expect(started()).toEqual(['first']));
    const second = run('second', held('second'));
    await until(() => expect(second.said).toContain('waits its turn'));
    first.child.kill('SIGKILL');
    await until(() => expect(second.said).toContain('which was killed, though what it started still runs'));
    expect(started()).toEqual(['first']);
    // What it goes on to start has the turn too, and waits for no one.
    go('first');
    await until(() => expect(started()).toEqual(['first', 'inner', 'second']));
    go('second');
    expect(await second.ended).toBe(0);
  });

  it('gives a run started inside another the turn it has', async () => {
    const inner = `"${process.execPath}" "${CLI}" inner /bin/sh -c 'echo inner >> "$LOG"'`;
    expect(await run('outer', inner).ended).toBe(0);
    expect(started()).toEqual(['inner']);
  });

  it('does not take the word of a run whose outer run has ended', async () => {
    run('first', held('first'));
    await until(() => expect(started()).toEqual(['first']));
    const stray = run('stray', held('stray'), { TEST_LOCK_HELD_BY: String(process.pid) });
    await until(() => expect(stray.said).toContain('waits its turn'));
    expect(started()).toEqual(['first']);
    for (const name of ['first', 'stray']) go(name);
    expect(await stray.ended).toBe(0);
  });
});

it('takes no turn in CI, and ends as the command did', async () => {
  expect(await run('failing', 'exit 7', { CI: 'true' }).ended).toBe(7);
  expect(existsSync(join(dir, 'tests.lock'))).toBe(false);
});

it('tells the command to stop when it is told to', async () => {
  const stopped = run(
    'stopped',
    'trap "echo tidied >> $LOG; exit 3" TERM; echo up >> "$LOG"; while :; do sleep 0.05; done',
    {
      CI: 'true',
    },
  );
  await until(() => expect(started()).toEqual(['up']));
  stopped.child.kill('SIGTERM');
  expect(await stopped.ended).toBe(3);
  expect(started()).toEqual(['up', 'tidied']);
});
