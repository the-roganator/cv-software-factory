/**
 * Where each test is proven, as the catalogue says it and as TESTS.md tells Martin: the tests its section "In the
 * simulation" names as the harness's alone are exactly those the catalogue gives the harness, so neither can drift.
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { TESTS } from './catalogue.ts';

/** The ids TESTS.md's table of the harness's own tests names, a range (`10 to 13`) read as the catalogue's ids in it. */
function harnessOnly(): string[] {
  const text = readFileSync(join(import.meta.dirname, '..', 'TESTS.md'), 'utf8');
  const section = text.split('\n## In the simulation\n')[1]?.split('\n## ')[0] ?? '';
  const ids = TESTS.map((t) => t.id);
  return section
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

describe('where each test is proven', () => {
  it("gives the harness alone exactly the tests TESTS.md names as the harness's", () => {
    const harness = TESTS.filter((t) => t.proof !== 'both').map((t) => t.id);
    expect(harnessOnly().sort()).toEqual(harness.sort());
  });

  it('says why the simulation cannot prove each of the harness’s own, and notes only on those both prove', () => {
    for (const test of TESTS) {
      if (test.proof === 'both') continue;
      expect(test.proof.harness, test.id).toMatch(/\S/);
      expect(test.simulated, test.id).toBeUndefined();
    }
  });
});
