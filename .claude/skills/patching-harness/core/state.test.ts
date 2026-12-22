import { describe, expect, it } from 'vitest';
import { pinWatchLacks } from '../bin/decide.ts';
import { APP, TESTS } from './catalogue.ts';
import { issueWatchNames, pinWatchNames, scanNeeds } from './state.ts';

const tests = (...ids: string[]) => ids.map((id) => TESTS.find((t) => t.id === id) ?? (undefined as never));

describe('what a run asks of the pin watch and the scan, as the harness and the simulation both read it', () => {
  it("gives the pin watch a test's moves, a forgery's in the factory the moves it copies, and nothing of Dependabot's", () => {
    expect(pinWatchNames(tests('1', 'N3a', 'N4', '22'))).toEqual(['postgres']);
    expect(pinWatchNames(tests('5', 'N9'))).toEqual(tests('5')[0]?.moves);
  });

  it("names an app test's moves for the app's copy, which the worker reads as that repository's alone", () => {
    const names = pinWatchNames(tests('24'));
    expect(names).toEqual([`${APP}:mcr.microsoft.com/devcontainers/base`]);
    expect(pinWatchNames(tests('1', '24'))).toEqual(['postgres', ...names]);
  });

  it("asks the pin watch for an issue's move by the name the run told it, the app copy's", () => {
    // 22 December 2026: the pre-flight asked for the bare name, and dropped 24 from the run that had just told it.
    const [told, bare] = [pinWatchNames(tests('8a', '24')).join(','), tests('24')[0]?.moves ?? []];
    expect(issueWatchNames(tests('8a', '24'))).toEqual([`${APP}:mcr.microsoft.com/devcontainers/base`]);
    expect(pinWatchLacks(told, issueWatchNames(tests('24')))).toEqual([]);
    expect(pinWatchLacks(told, bare)).toEqual(bare);
    expect(issueWatchNames(tests('8a', '1'))).toEqual([]);
  });

  it("needs of the scan each test's moves, a forgery's copies, and the move a test of the scan's waits reads", () => {
    expect(scanNeeds(tests('2', 'N3a', '28')).sort()).toEqual(['postgres', 'prometheus']);
  });
});
