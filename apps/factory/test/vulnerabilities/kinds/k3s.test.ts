import { describe, expect, it } from 'vitest';
import { k3s } from '../../../src/vulnerabilities/kinds/k3s.ts';
import { comparison } from '../../../src/vulnerabilities/kinds/worth.ts';
import { ago, digest, finding, imageTarget, NOW, reading, updated, type World } from './reading.ts';

/** k3s (kinds/k3s.ts), on its node image's tags, its releases and Trivy's reading of each. */
const NODE = `rancher/k3s:v1.37.1-k3s1@${digest('a')}`;
const TARGET = imageTarget(NODE, { kind: 'k3s', file: 'deploy/k3d/cluster.yaml', line: 3 });
const HIGH = finding(NODE, 'CVE-2099-1');
const LIST = 'https://github.com/k3s-io/k3s/releases/download/v1.37.1%2Bk3s1/k3s-images.txt';
const BROUGHT = imageTarget('rancher/mirrored-pause:3.6', {
  kind: 'k3s-release',
  file: 'deploy/k3d/cluster.yaml',
  line: 3,
  list: LIST,
});
const PAUSE = finding('rancher/mirrored-pause:3.6', 'CVE-2099-2');
const TAGS = { 'rancher/k3s': ['v1.37.1-k3s1', 'v1.37.2-k3s1', 'v1.37.3-k3s1', 'v1.38.0-k3s1'] };
const made = (world: World) => {
  const read = reading({ tags: TAGS, ...world });
  const compare = comparison([HIGH, PAUSE], [TARGET, BROUGHT], new Set());
  return { ...read, kind: k3s({ ...read, compare, now: NOW }) };
};

describe('k3s', () => {
  it('is fixed by the release on its minor whose node image is better than the pin, the target where that is', async () => {
    const { kind, asked } = made({
      k3s: {
        'v1.37.3+k3s1': { published: ago(1), images: [] },
        'v1.37.2+k3s1': { published: ago(9), images: [] },
      },
      images: {
        'rancher/k3s:v1.37.3-k3s1': { created: ago(1) },
        'rancher/k3s:v1.37.2-k3s1': { created: ago(9), has: ['openssl CVE-2099-1'] },
      },
    });
    // The target still has the finding: the younger release that has not is the fix, due in six days.
    expect(await kind.fix(HIGH, TARGET)).toEqual({
      release: { day: Date.parse(ago(1)), target: { kind: 'k3s', release: 'v1.37.3+k3s1' } },
    });
    // Never another minor's release: moving to it is an upgrade of Kubernetes, not the fix.
    expect(asked.filter((each) => each.startsWith('k3s '))).toEqual(['k3s v1.37.3+k3s1', 'k3s v1.37.2+k3s1']);
  });

  it('refuses releases that have not the finding and are no better than the pin', async () => {
    const { kind } = made({
      k3s: { 'v1.37.2+k3s1': { published: ago(9), images: [] } },
      images: { 'rancher/k3s:v1.37.2-k3s1': { created: ago(9), has: ['curl CVE-2099-9'] } },
    });
    expect(await kind.fix(HIGH, TARGET)).toEqual({ refused: 'rancher/k3s v1.37.1-k3s1' });
  });

  it('refuses its target where its node image still has the finding and is worse than the pin, and not where not', async () => {
    const world = (has: string[]) =>
      made({
        k3s: { 'v1.37.2+k3s1': { published: ago(9), images: [] } },
        images: { 'rancher/k3s:v1.37.2-k3s1': { created: ago(9), has } },
      }).kind;
    const worse = world(['openssl CVE-2099-1', 'curl CVE-2099-9']);
    expect(await worse.fix(HIGH, TARGET)).toEqual({ refused: 'rancher/k3s v1.37.1-k3s1' });
    expect(await world(['openssl CVE-2099-1']).fix(HIGH, TARGET)).toBeUndefined();
  });

  it('fixes an image a release brings by the target, where its copy of it is better than the pin', async () => {
    const { kind } = made({
      k3s: {
        'v1.37.2+k3s1': { published: ago(9), images: ['docker.io/rancher/mirrored-pause:3.7'] },
        'v1.37.3+k3s1': { published: ago(1), images: ['docker.io/rancher/mirrored-pause:3.8'] },
      },
      images: { 'docker.io/rancher/mirrored-pause:3.7': {}, 'docker.io/rancher/mirrored-pause:3.8': {} },
    });
    expect(await kind.fix(PAUSE, BROUGHT)).toEqual({
      release: { day: Date.parse(ago(9)), target: { kind: 'k3s', release: 'v1.37.2+k3s1' } },
    });
    expect(kind.looked).toEqual({ fixed: 1, none: 0 });
  });

  it('refuses the releases whose copy of an image it brings has not the finding and is no better than the pin', async () => {
    const { kind } = made({
      k3s: { 'v1.37.2+k3s1': { published: ago(9), images: ['docker.io/rancher/mirrored-pause:3.7'] } },
      images: { 'docker.io/rancher/mirrored-pause:3.7': { has: ['curl CVE-2099-9'] } },
    });
    expect(await kind.fix(PAUSE, BROUGHT)).toEqual({ refused: 'rancher/mirrored-pause 3.6' });
    expect(kind.looked).toEqual({ fixed: 0, none: 1 });
  });

  it('passes over a tag with no published release, and says so once the fixes are read', async () => {
    const { kind } = made({ k3s: { 'v1.37.3+k3s1': { published: ago(1), images: [] } } });
    expect(await kind.fix(PAUSE, BROUGHT)).toBeUndefined();
    expect(kind.looked).toEqual({ fixed: 0, none: 1 });
    expect(kind.warnings()).toEqual([
      '::warning::The last k3s release read after the pin no longer lists rancher/mirrored-pause: its findings have no fix to count from.',
      '::warning::k3s v1.37.2+k3s1 has a node image and no published, stable release with its list of images: passed over.',
    ]);
  });

  it('is pinned as k3s at its release, the node image’s or the one whose list brought an image', () => {
    const { kind } = made({});
    const pin = { file: 'deploy/k3d/cluster.yaml', line: 3 };
    expect(kind.where(TARGET, pin)).toEqual({ kind: 'k3s', name: 'k3s', pin, from: 'v1.37.1+k3s1' });
    expect(kind.where(BROUGHT, pin)).toEqual({ kind: 'k3s-release', name: 'k3s', pin, from: 'v1.37.1+k3s1' });
  });

  it('says a kept fix is gone once its release is no longer among the node image’s tags', async () => {
    const { kind } = made({});
    expect(await kind.gone({ release: 'v1.37.2+k3s1' })).toBeUndefined();
    expect(await kind.gone({ release: 'v1.37.9+k3s1' })).toEqual({ name: 'k3s v1.37.9+k3s1', what: 'listed' });
  });
});

describe('k3s that is merely behind', () => {
  it('moves to the newest published release on its line that has waited, by the day GitHub gives', async () => {
    const { kind, asked } = made({
      k3s: {
        'v1.37.3+k3s1': { published: ago(1), images: [] },
        'v1.37.2+k3s1': { published: ago(9), images: [] },
      },
    });
    const { outcomes, behind, pins } = await updated(kind.updates, [TARGET, BROUGHT]);
    // The node image and what its release brings are one pin, of one place.
    expect(pins).toMatchObject([
      { name: 'k3s', from: 'v1.37.1+k3s1', pins: [{ file: 'deploy/k3d/cluster.yaml', line: 3 }] },
    ]);
    expect(outcomes).toEqual(['listed']);
    expect(behind.map((each) => each.to)).toEqual([{ kind: 'k3s', release: 'v1.37.2+k3s1' }]);
    expect(asked).toEqual(['tags rancher/k3s', 'k3s v1.37.3+k3s1', 'k3s v1.37.2+k3s1']);
  });

  it('waits while no release on its line has, and is current where there is none after the pin', async () => {
    const young = made({ k3s: { 'v1.37.3+k3s1': { published: ago(1), images: [] } } });
    expect((await updated(young.kind.updates, [TARGET])).outcomes).toEqual(['waiting']);
    const current = made({ tags: { 'rancher/k3s': ['v1.37.1-k3s1', 'v1.38.0-k3s1'] } });
    expect((await updated(current.kind.updates, [TARGET])).outcomes).toEqual(['current']);
  });
});
