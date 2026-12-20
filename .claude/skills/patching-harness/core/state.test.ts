import { describe, expect, it } from 'vitest';
import { TESTS } from './catalogue.ts';
import { pinWatchNames, scanNeeds } from './state.ts';

const tests = (...ids: string[]) => ids.map((id) => TESTS.find((t) => t.id === id) ?? (undefined as never));

describe('what a run asks of the pin watch and the scan, as the harness and the simulation both read it', () => {
  it("gives the pin watch a test's moves, a forgery's in the factory the moves it copies, and nothing of Dependabot's", () => {
    expect(pinWatchNames(tests('1', 'N3a', 'N4', '22'))).toEqual(['postgres']);
    expect(pinWatchNames(tests('5', 'N9'))).toEqual(tests('5')[0]?.moves);
  });

  it("needs of the scan each test's moves, a forgery's copies, and the move a test of the scan's waits reads", () => {
    expect(scanNeeds(tests('2', 'N3a', '28')).sort()).toEqual(['postgres', 'prometheus']);
  });
});
