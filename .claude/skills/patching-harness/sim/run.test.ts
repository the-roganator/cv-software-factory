/**
 * The groups a pick of tests runs in (`run.ts`), as the harness runs them: tests that share a pull request together,
 * test 4 as both its pins, a test that stands on another with it, and one the harness runs only by name alone.
 */
import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { expect, it } from 'vitest';
import { groupsOf, OWN, pickOf } from './run.ts';

it('runs each test named with the tests the harness runs beside it', () => {
  expect(groupsOf(['1', '7a'])).toEqual([['1'], ['6', '7a', '9']]);
  expect(groupsOf(['29'])).toEqual([['14b', '29', '30']]);
  expect(groupsOf(['15'])).toEqual([['15', '18']]);
  expect(groupsOf(['4'])).toEqual([['4a', '4b']]);
  expect(groupsOf(['N3a', 'N4'])).toEqual([['N3a'], ['N4']]);
});

it('runs a test that stands on another with it, and that one alone without it', () => {
  expect(groupsOf(['22'])).toEqual([['1', '22']]);
  expect(groupsOf(['27'])).toEqual([['14a', '27']]);
  expect(groupsOf(['1'])).toEqual([['1']]);
});

it('runs a test the harness runs only by name apart from the tests of its move', () => {
  expect(groupsOf(['25'])).toEqual([['25']]);
  expect(groupsOf(['2', 'W1a'])).toEqual([['2'], ['W1a']]);
});

it('refuses a test it cannot run, saying why', () => {
  expect(() => groupsOf(['99'])).toThrow(/No test 99/);
  expect(() => groupsOf(['N7'])).toThrow(/harness alone/);
  expect(() => groupsOf(['13'])).toThrow(/the app's/);
});

it('runs a test with a scenario of its own as that file, once, beside the groups', () => {
  expect(pickOf(['1', '31', '32', 'N8b', 'N8c'])).toEqual({
    groups: [['1']],
    files: ['factory-31.test.ts', 'factory-32.test.ts', 'app-N8.test.ts'],
  });
  expect(pickOf(['26'])).toEqual({ groups: [], files: ['factory-D.test.ts'] });
  for (const file of Object.values(OWN))
    expect(existsSync(join(import.meta.dirname, 'scenarios', file)), file).toBe(true);
});
