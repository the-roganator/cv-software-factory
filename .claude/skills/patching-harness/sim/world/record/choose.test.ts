import { describe, expect, it } from 'vitest';
import { k3sLine } from '../../../../../../apps/factory/src/vulnerabilities/kinds/k3s.ts';
import { chooseChartVersions, chooseTags, newestReleases, onLine } from './choose.ts';

/** Some of Docker Hub's `postgres` tags, as a listing gives them, in its order. */
const postgres = [
  '18',
  '18-alpine',
  '18.5-alpine3.24',
  '18.6-alpine3.24',
  '18.6-alpine3.23',
  '18.7-alpine3.24',
  '18.8-alpine3.24',
  '18.9-alpine3.24',
  '18.10-alpine3.24',
  '18.10',
  '17.9-alpine3.24',
  '19.0-alpine3.24',
  'latest',
];

describe("an image's line", () => {
  it('holds the tags of the same first number, as many numbers, prefix and suffix, newest first', () => {
    expect(onLine('18.6-alpine3.24', postgres)).toEqual([
      '18.10-alpine3.24',
      '18.9-alpine3.24',
      '18.8-alpine3.24',
      '18.7-alpine3.24',
      '18.6-alpine3.24',
      '18.5-alpine3.24',
    ]);
  });

  it('records the pin and the newest few after it whole, a named tag too, and lists the rest of the line', () => {
    expect(
      chooseTags('18.6-alpine3.24', postgres, { newer: 2, below: 1, named: ['18.7-alpine3.24', '18.99'] }),
    ).toEqual({
      whole: ['18.6-alpine3.24', '18.10-alpine3.24', '18.9-alpine3.24', '18.7-alpine3.24'],
      listed: ['18.8-alpine3.24', '18.5-alpine3.24'],
    });
  });

  it('records a tag that is not a version alone, whole: what it names today', () => {
    expect(chooseTags('nonroot', ['nonroot', 'latest', 'debug'])).toEqual({ whole: ['nonroot'], listed: [] });
  });

  it('keeps a `v` and a build on the line: v1.65.0-noble goes to v1.65.1-noble, never to -jammy', () => {
    const playwright = ['v1.65.0-noble', 'v1.65.1-noble', 'v1.65.1-jammy', 'v1.66.0-noble', 'v1.65.1'];
    expect(chooseTags('v1.65.0-noble', playwright, { newer: 1 }).whole).toEqual(['v1.65.0-noble', 'v1.66.0-noble']);
    expect(chooseTags('v1.65.0-noble', playwright, { newer: 1 }).listed).toEqual(['v1.65.1-noble']);
  });
});

describe("a chart's versions", () => {
  const versions = [
    '29.35.0',
    '29.36.0',
    '29.40.1',
    '29.47.2',
    '29.49.0',
    '30.0.0',
    '30.1.0',
    '31.0.0-rc.1',
    '31.0.0',
    '35.0.0',
    '28.9.9',
  ];

  it("takes the newest, and a few of the pinned major's and of each major after it, never a prerelease", () => {
    expect(chooseChartVersions(versions, '29.35.0', { newest: 2, perMajor: 2, majors: 2 })).toEqual([
      '35.0.0',
      '31.0.0',
      '30.1.0',
      '30.0.0',
      '29.49.0',
      '29.47.2',
    ]);
  });

  it('takes nothing for a chart at its newest', () => {
    expect(chooseChartVersions(['1.0.0', '1.0.1'], '1.0.1')).toEqual([]);
  });
});

describe("k3s's releases", () => {
  it("records the newest few after the pin on its minor, by k3s's own reading of its tags", () => {
    const tags = ['v1.37.1-k3s1', 'v1.37.2-k3s1', 'v1.37.3-k3s1', 'v1.37.3-k3s2', 'v1.37.4-k3s1', 'v1.38.0-k3s1'];
    const line = k3sLine('v1.37.1+k3s1', tags);
    expect(newestReleases(line, 3)).toEqual(['v1.37.4+k3s1', 'v1.37.3+k3s2', 'v1.37.3+k3s1']);
  });
});
