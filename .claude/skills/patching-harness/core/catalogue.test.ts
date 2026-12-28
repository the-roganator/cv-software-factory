/**
 * Where each test is proven, as the catalogue says it and as TESTS.md does: every test in exactly one class
 * (both, the harness alone, the simulation alone), and the tables of its section "In the simulation" naming exactly
 * those the catalogue gives the harness alone and the simulation alone, so neither can drift.
 */
import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { EITHER, harnessAlone, simulationAlone, TESTS, testIds } from './catalogue.ts';
import { SCRIPTED } from './scripted.ts';

/**
 * The ids a table of TESTS.md's section "In the simulation" names, the one after the line `heading`, or undefined where
 * there is none; a range (`10 to 13`) read as the catalogue's ids in it.
 */
function tableAfter(heading: string): string[] | undefined {
  const text = readFileSync(join(import.meta.dirname, '..', 'TESTS.md'), 'utf8');
  const section = text.split('\n## In the simulation\n')[1]?.split('\n## ')[0] ?? '';
  const after = section.split(`\n${heading}\n`)[1];
  if (after === undefined) return undefined;
  const ids = TESTS.map((t) => t.id);
  return (after.trimStart().split('\n\n')[0] ?? '')
    .split('\n')
    .filter((line) => /^\| [^#-]/.test(line))
    .flatMap((line) => (line.split('|')[1] ?? '').split(','))
    .map((cell) => cell.trim())
    .flatMap((cell) => {
      const range = /^(\d+) to (\d+)$/.exec(cell);
      if (!range) return [cell];
      const [from, to] = [Number(range[1]), Number(range[2])];
      return ids.filter((id) => /^\d+$/.test(id) && Number(id) >= from && Number(id) <= to);
    });
}

const ALL = [...TESTS, ...SCRIPTED];

describe('where each test is proven', () => {
  it('puts every test in exactly one class, once, a test of either pin by its pins', () => {
    const ids = ALL.map((t) => t.id);
    expect(new Set(ids).size).toBe(ids.length);
    for (const either of EITHER) expect(ids, either.id).not.toContain(either.id);
    for (const test of ALL)
      expect([test.proof === 'both', harnessAlone(test), simulationAlone(test)].filter(Boolean), test.id).toHaveLength(
        1,
      );
  });

  it("gives the harness alone exactly the tests TESTS.md names as the harness's", () => {
    const harness = ALL.filter((t) => harnessAlone(t)).map((t) => t.id);
    expect(tableAfter('Only the harness proves:')?.sort()).toEqual(harness.sort());
  });

  it("gives the simulation alone exactly the tests TESTS.md names as the simulation's", () => {
    const simulation = ALL.filter((t) => simulationAlone(t)).map((t) => t.id);
    expect(tableAfter('Only the simulation proves:')?.sort()).toEqual(simulation.sort());
  });

  it('has confirm.sh name every test a pass runs, and none the simulation alone proves', () => {
    const script = readFileSync(join(import.meta.dirname, '..', 'bin', 'confirm.sh'), 'utf8');
    const lists = [
      ...[...script.matchAll(/campaign --only (\S+)/g)].map((m) => m[1]),
      ...[...script.matchAll(/for test in \$\{\w+:-([^}]+)\}/g)].map((m) => m[1]?.replaceAll(' ', ',')),
      ...[...script.matchAll(/--with ([\w,]+)\)/g)].map((m) => m[1]),
    ];
    const named = lists.flatMap((list) => testIds(list ?? ''));
    // 31 is read from B's run by routes.ts.
    const run = ALL.filter((t) => !simulationAlone(t) && t.id !== '31').map((t) => t.id);
    expect([...new Set(named)].sort()).toEqual(run.sort());
  });

  it('says why the other does not prove each test one alone proves, and notes only on those both prove', () => {
    for (const test of ALL) {
      if (test.proof === 'both') continue;
      expect(harnessAlone(test) ?? simulationAlone(test), test.id).toMatch(/\S/);
      expect(test.simulated, test.id).toBeUndefined();
    }
  });

  it('lists each test read by a flow of its own once, beside the catalogue, with its row in TESTS.md and its scenario', () => {
    const text = readFileSync(join(import.meta.dirname, '..', 'TESTS.md'), 'utf8');
    for (const test of SCRIPTED) {
      expect(
        TESTS.map((t) => t.id),
        test.id,
      ).not.toContain(test.id);
      expect(text, test.id).toMatch(new RegExp(`^\\| ${test.id} \\|`, 'm'));
      expect(existsSync(join(import.meta.dirname, '..', 'sim', 'scenarios', test.scenario)), test.scenario).toBe(true);
    }
    expect(new Set(SCRIPTED.map((t) => t.id)).size).toBe(SCRIPTED.length);
  });
});

describe("W2's check, red on the merge queue's first try", () => {
  it("names the App's pull request of the lockfile's group alone, as pull-request.yml's bash reads it", () => {
    const pattern = TESTS.find((t) => t.id === 'W2')?.variables?.SCRATCH_RED_FIRST_QUEUE ?? '';
    const red = (title: string) => new RegExp(pattern).test(title);
    expect(red('chore(pin): move 5 pins in mise.lock and 4 more')).toBe(true);
    expect(red('chore(pin): move protobufjs in pnpm-lock.yaml and 1 more')).toBe(true);
    expect(red('chore(pin): move 3 packages in pnpm-lock.yaml')).toBe(true);
    expect(red('chore(pin): move mcr.microsoft.com/devcontainers/base to 2')).toBe(false);
    expect(red('chore(pin): move 2 pins in .github/workflows/ci.yml')).toBe(false);
    expect(red('chore(pin): move 2 pins in Dockerfile and 1 more')).toBe(false);
  });
});
