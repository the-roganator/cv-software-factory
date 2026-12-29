/**
 * The mutants `mutants.ts` runs, read as it reads them: each says its fault, runs only tests the simulation proves, and
 * must fail tests it runs, and all apply to this checkout; a run's lines are judged as they should be; and neither a
 * mutant that cannot be set up nor a stop leaves the command's other runs behind. Whether each mutant is caught takes the
 * harness's baseline and minutes a mutant, so that is `mutants.ts`'s own, by hand.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EITHER, harnessAlone, TESTS, testIds } from '../core/catalogue.ts';
import { CHECKOUT } from './baseline.ts';
import {
  asExpected,
  judged,
  linesOf,
  type Mutant,
  type Outcome,
  readMutant,
  runEach,
  runGroup,
  scenarioOf,
  unapplied,
} from './mutants.ts';

const DIR = join(import.meta.dirname, 'mutants');
const files = readdirSync(DIR).filter((file) => file.endsWith('.patch'));

describe('the mutants', () => {
  it('are there', () => {
    expect(files.length).toBeGreaterThan(0);
  });

  it.each(files)('%s names its fault, the tests it runs and those that must fail', (file) => {
    const mutant = readMutant(join(DIR, file), readFileSync(join(DIR, file), 'utf8'));
    for (const id of testIds(mutant.tests.join(','))) {
      const test = TESTS.find((t) => t.id === id);
      expect(test, `test ${id}`).toBeDefined();
      expect(test && harnessAlone(test), `test ${id} is proven in the simulation`).toBeUndefined();
    }
    // The factory's tests in a campaign of them, or tests that share a scenario of their own (an app's, N8b and N8c).
    expect(scenarioOf(mutant.tests), 'its tests run in one scenario').toBeDefined();
    // Each test that must fail has a line of its own in the run: one it runs, or a test of `EITHER` whose pins it runs.
    const lined = new Set([
      ...mutant.tests.flatMap((id) => testIds(id)),
      ...EITHER.filter((t) => t.pins.every((pin) => testIds(mutant.tests.join(',')).includes(pin))).map((t) => t.id),
    ]);
    for (const id of mutant.catches) expect(lined.has(id), `${id} is a line of the run`).toBe(true);
  });

  it('all apply to this checkout', () => {
    const stale = unapplied(
      files.map((name) => ({ name, path: join(DIR, name) })),
      CHECKOUT,
    );
    const names = stale.map((each) => each.name);
    const todo =
      'The code these are written on has changed. Write each again in sim/mutants/ on the code as it stands, so that the code still does the fault its header names.';
    expect(names, `${todo}\n${stale.map((each) => `${each.name}: ${each.why}`).join('\n')}\n`).toEqual([]);
  });
});

describe('a run', () => {
  const mutant = { name: 'm', path: 'm.patch', fault: 'f', tests: ['N3a', 'N4'], catches: ['N4'] };
  const output = [
    '[sim N3a,N4] the clock starts at scan 1000118',
    'N3a PASS     forged: postgres moved backward                #1 held by the gate',
    'N4  FAIL     forged: the real move and a line beyond its pins #3 merged',
    'real time 5.1 min',
  ].join('\n');

  it('reads each test’s line', () => {
    expect([...linesOf(output).entries()].map(([id, each]) => [id, each.mark])).toEqual([
      ['N3a', 'PASS'],
      ['N4', 'FAIL'],
    ]);
  });

  it('is caught when every test it must fail fails, and missed when one passes', () => {
    expect(judged(mutant, linesOf(output))).toBe('caught');
    expect(judged({ ...mutant, catches: ['N3a', 'N4'] }, linesOf(output))).toBe('missed');
  });

  it('ends as its header says when caught, or when missed where the header gives why, and only then', () => {
    const known = { ...mutant, missed: 'no test stages it' };
    const ended = (each: Mutant, result: Outcome['result']) =>
      asExpected({ mutant: each, result, lines: [], realMs: 0 });
    expect([ended(mutant, 'caught'), ended(known, 'missed')]).toEqual([true, true]);
    expect([ended(mutant, 'missed'), ended(known, 'caught'), ended(known, 'no verdict')]).toEqual([
      false,
      false,
      false,
    ]);
  });

  it('gives no verdict where a test it must fail has no line, or none to judge', () => {
    expect(judged({ ...mutant, catches: ['N9'] }, linesOf(output))).toBe('no verdict');
    const none = output.replace('N4  FAIL    ', 'N4  NO VERDICT');
    expect(judged(mutant, linesOf(none))).toBe('no verdict');
  });
});

describe('the command', () => {
  const mutant = (name: string): Mutant => ({ name, path: `${name}.patch`, fault: 'f', tests: ['1'], catches: ['1'] });
  const caught = (each: Mutant): Outcome => ({ mutant: each, result: 'caught', lines: [], realMs: 0 });

  it('gives a mutant that cannot be set up as its own outcome, and runs the others', async () => {
    const said: string[] = [];
    const outcomes = await runEach(
      ['a', 'b', 'c'].map(mutant),
      2,
      async (each) => {
        if (each.name === 'a') throw new Error('it does not apply');
        return caught(each);
      },
      new AbortController().signal,
      (line) => said.push(line),
    );
    expect(Object.fromEntries(outcomes.map((o) => [o.mutant.name, o.result]))).toEqual({
      a: 'not run',
      b: 'caught',
      c: 'caught',
    });
    expect(said).toContain('  | it does not apply');
  });

  it('starts no other mutant once stopped', async () => {
    const stop = new AbortController();
    const outcomes = await runEach(
      ['a', 'b'].map(mutant),
      1,
      async (each) => {
        stop.abort();
        return caught(each);
      },
      stop.signal,
      () => {},
    );
    expect(outcomes.map((o) => o.mutant.name)).toEqual(['a']);
  });

  it('ends all a run started when stopped, though none of it ends when asked', { timeout: 30_000 }, async () => {
    const stop = new AbortController();
    // The process it starts holds its output open, so the run is over only once that has ended too.
    const ran = runGroup('/bin/sh', ['-c', "trap '' TERM; sleep 60 & wait; sleep 60"], {
      cwd: CHECKOUT,
      env: process.env,
      limitMs: 60_000,
      stop: stop.signal,
      graceMs: 200,
    });
    const began = performance.now();
    setTimeout(() => stop.abort(), 200);
    await ran;
    expect(performance.now() - began).toBeLessThan(20_000);
  });
});
