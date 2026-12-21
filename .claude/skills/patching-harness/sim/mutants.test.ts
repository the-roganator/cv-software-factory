/**
 * The mutants `mutants.ts` runs, read as it reads them: each says its fault, runs only tests the simulation proves, and
 * must fail tests it runs; and a run's lines are judged as they should be. Whether each mutant is caught takes the
 * harness's baseline and minutes a mutant, so that is `mutants.ts`'s own, by hand.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EITHER, harnessAlone, TESTS, testIds } from '../core/catalogue.ts';
import { judged, linesOf, readMutant, scenarioOf } from './mutants.ts';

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

  it('gives no verdict where a test it must fail has no line, or none to judge', () => {
    expect(judged({ ...mutant, catches: ['N9'] }, linesOf(output))).toBe('no verdict');
    const none = output.replace('N4  FAIL    ', 'N4  NO VERDICT');
    expect(judged(mutant, linesOf(none))).toBe('no verdict');
  });
});
