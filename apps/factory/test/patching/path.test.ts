/**
 * How far each kind of move the scan can make of the app gets on its way to a pull request the review gate passes, on
 * the code as it is: the whole path in one piece (path.ts), where each step's own tests give it a move written by hand.
 * A move of a pin's line alone is the pin watch's edit, and ends there: the pin step makes the rest.
 *
 * A routine update, a pin merely behind, has no finding to start from: its cases start from the scan's move for one,
 * written by hand to the scan's shape, and are carried from the state and `moves.json` on as a finding's is.
 */
import { describe, expect, it } from 'vitest';
import { APP_REPOSITORY as APP } from '../../src/repositories.ts';
import { isRoutine, type Move } from '../../src/vulnerabilities/moves.ts';
import type { Finding } from '../../src/vulnerabilities/sarif.ts';
import type { ReadTarget } from '../../src/vulnerabilities/scan.ts';
import { type Carried, carry, fileOf, runningNode, type World } from './path.ts';

const digest = (c: string) => `sha256:${c.repeat(64)}`;
const RUNTIME = 'gcr.io/distroless/nodejs24-debian13';
/** The world with the runtime's newer image, at its tag, running a Node release. */
const runtimeRuns = (world: World, release: string): World => ({
  ...world,
  digests: { ...world.digests, [`${RUNTIME}:nonroot`]: runningNode(RUNTIME, release) },
  runs: { [`${RUNTIME}@${runningNode(RUNTIME, release)}`]: release },
});
const NODE = 'node:24.22.2-alpine3.24@sha256:8a32c8cf649a49915a66e81e7a609223c708d0adabf288ee3f4077d765542f85';
const DISTROLESS =
  'gcr.io/distroless/nodejs24-debian13:nonroot@sha256:b8cec4b2f2126ff7bd034ec9ac207ffb3272667dfdc48376e3b035d3270549ba';
const SYFT = 'ghcr.io/anchore/syft:v1.57.1@sha256:03215d0e98b661d0ecbc8575dbc14d65be1743b5de5df6410aecb7e80f95b060';
const DEVCONTAINER =
  'mcr.microsoft.com/devcontainers/base:ubuntu-24.04@sha256:d94c97dd9cacf183d0a6fd12a8e87b526e9e928307674ae9c94139139c0c6eae';
const OURS =
  'ghcr.io/the-roganator/cv-worlds-worst-website@sha256:0a04e1fd9bf6c935daf23027064c493bb8a59a5a2a913b3b7ed82aae2d4168d1';

const image = (kind: ReadTarget['kind'], file: string, line: number, reference: string): ReadTarget => ({
  key: `${file} ${reference.split('@')[0]?.replace(/:[^:/]+$/, '')}`,
  kind,
  file,
  label: reference,
  image: reference,
  name: reference,
  line,
});
const LOCK: ReadTarget = {
  key: 'lockfile pnpm-lock.yaml',
  kind: 'lockfile',
  file: 'pnpm-lock.yaml',
  label: 'pnpm-lock.yaml',
  name: 'pnpm-lock.yaml',
  line: 1,
};
const T = {
  lock: LOCK,
  ours: image('ours', 'deploy/overlays/local/image/kustomization.yaml', 6, OURS),
  dev: image('dockerfile', '.devcontainer/Dockerfile', 2, DEVCONTAINER),
  node: image('dockerfile', 'Dockerfile', 5, NODE),
  distroless: image('dockerfile', 'Dockerfile', 20, DISTROLESS),
  syft: image('workflow', 'deploy/images/syft/Dockerfile', 5, SYFT),
};
const TARGETS = Object.values(T);

let n = 0;
const found = (target: ReadTarget, over: Partial<Finding>): Finding => ({
  item: target.key,
  listed: target.name,
  label: target.label,
  file: target.file,
  line: target.line ?? 1,
  type: 'debian',
  package: 'libexample',
  installed: '1.0-1',
  fixed: '1.0-2',
  advisory: `CVE-2099-${1000 + ++n}`,
  severity: 'HIGH',
  ...over,
});
const npm = (pkg: string, installed: string, fixed: string, line: number, over: Partial<Finding> = {}) =>
  found(T.lock, { type: 'pnpm', package: pkg, installed, fixed, line, ...over });

const WORLD: World = {
  tags: {
    node: ['24.22.2-alpine3.24', '24.22.3-alpine3.24'],
    'gcr.io/distroless/nodejs24-debian13': ['nonroot'],
    'ghcr.io/anchore/syft': ['v1.57.1', 'v1.58.0'],
    'mcr.microsoft.com/devcontainers/base': ['ubuntu-24.04'],
  },
  digests: {
    'node:24.22.3-alpine3.24': runningNode('node', '24.22.3'),
    [`${RUNTIME}:nonroot`]: runningNode(RUNTIME, '24.22.2'),
    'ghcr.io/anchore/syft:v1.58.0': digest('3'),
    'mcr.microsoft.com/devcontainers/base:ubuntu-24.04': digest('4'),
  },
  node: [
    { version: 'v24.22.3', date: '2026-11-01' },
    { version: 'v24.22.2', date: '2026-10-01' },
  ],
  runs: {
    [`node@${runningNode('node', '24.22.3')}`]: '24.22.3',
    [`${RUNTIME}@${runningNode(RUNTIME, '24.22.2')}`]: '24.22.2',
  },
  published: {
    'example-direct@1.0.1': '2026-11-01T00:00:00Z',
    'example-indirect@3.2.1': '2026-11-01T00:00:00Z',
    'example-twice@6.11.5': '2026-11-01T00:00:00Z',
    'example-twice@7.6.6': '2026-11-01T00:00:00Z',
  },
  pnpm: {
    'example-direct@1.0.0': '1.0.1',
    'example-indirect@3.2.0': '3.2.1',
    'example-twice@6.11.0': '6.11.5',
    'example-twice@7.6.4': '7.6.6',
  },
};

interface Case {
  name: string;
  findings: () => Finding[];
  /** The day's routine updates, as the scan lists them after its findings' moves. */
  routine?: Move[];
  world?: World;
  /** Where each of the scan's moves ends, and the step's own words where it ends short. */
  ends: { ends: Carried['ends']; lane?: string; why?: string | RegExp; wrote?: string[]; nodeApart?: true }[];
}

const NONE = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
/** A routine update of the app's, as the scan lists one: no result, nothing cleared, no deadline, and a target. */
const behind = (over: Pick<Move, 'name' | 'pins' | 'from' | 'to' | 'lockfile'> & Partial<Move>): Move => ({
  repository: APP,
  major: false,
  clears: NONE,
  leaves: NONE,
  deadline: undefined,
  newToday: 0,
  lane: 'worker',
  results: [],
  ...over,
});
const ROUTINE = {
  /** A package within its range: `example-direct`, which the manifest asks for at `^1.0.0`. */
  npm: behind({
    name: 'example-direct',
    pins: [{ file: 'pnpm-lock.yaml', line: 16 }],
    from: '1.0.0',
    to: { kind: 'version', versions: ['1.0.1'] },
    lockfile: true,
  }),
  /** An image under `deploy/`: Syft, at a newer tag. */
  syft: behind({
    name: 'ghcr.io/anchore/syft',
    pins: [{ file: T.syft.file, line: T.syft.line ?? 1 }],
    from: 'v1.57.1',
    to: { kind: 'image', tag: 'v1.58.0', digest: digest('3') },
    lockfile: false,
  }),
};

const NODE_ADVISORY = { type: 'node', package: 'node', installed: '24.22.2', fixed: '>=24.22.3' };

const CASES: Case[] = [
  {
    name: 'the lockfile: a direct package',
    findings: () => [npm('example-direct', '1.0.0', '1.0.1', 16)],
    ends: [{ ends: 'move' }],
  },
  {
    name: 'the lockfile: an indirect package',
    findings: () => [npm('example-indirect', '3.2.0', '3.2.1', 19)],
    ends: [{ ends: 'move' }],
  },
  {
    name: 'the lockfile: an indirect package its parents hold below the fix',
    findings: () => [npm('example-indirect', '3.2.0', '3.2.1', 19)],
    world: { ...WORLD, pnpm: {} },
    // By design: an override is pnpm-workspace.yaml's, which is Martin's.
    ends: [{ ends: 'refused', why: /needs an override in pnpm-workspace\.yaml/ }],
  },
  {
    name: 'the lockfile: a package at two versions, one advisory of both',
    findings: () => [npm('example-twice', '6.11.0, 7.6.4', '6.11.5, 7.6.6', 28)],
    // The scan names both versions in one finding, which the step is given as one word, each copy on its own line.
    ends: [{ ends: 'move' }],
  },
  {
    name: 'the lockfile: a package at two versions, an advisory of each',
    findings: () => [npm('example-twice', '6.11.0', '6.11.5', 28), npm('example-twice', '7.6.4', '7.6.6', 31)],
    // Two moves of one file, in one group: the pin step makes each, and the gate passes the two together.
    ends: [{ ends: 'move' }, { ends: 'move' }],
  },
  {
    name: 'the lockfile: a package at two versions, an advisory of the newer alone',
    findings: () => [npm('example-twice', '7.6.4', '7.6.6', 31)],
    // The older major's copy has no advisory here, and stays.
    ends: [{ ends: 'move' }],
  },
  {
    name: 'the Dockerfile’s build stage: an operating system’s package in Node’s image',
    findings: () => [found(T.node, { type: 'alpine' })],
    // The newest tag is a newer Node's: a move of Node, which writes mise's pin with the `FROM`s.
    ends: [{ ends: 'move', wrote: ['Dockerfile', 'mise.lock', 'mise.toml'] }],
  },
  {
    name: 'the Dockerfile’s build stage: Node’s own advisory',
    findings: () => [found(T.node, NODE_ADVISORY)],
    ends: [{ ends: 'move', wrote: ['Dockerfile', 'mise.lock', 'mise.toml'] }],
  },
  {
    name: 'the Dockerfile’s runtime stage: an operating system’s package in its image',
    findings: () => [found(T.distroless, {})],
    ends: [{ ends: 'move' }],
  },
  {
    name: 'the Dockerfile’s runtime stage: its newer image runs a newer Node, which moves with it (test 10)',
    findings: () => [found(T.distroless, {})],
    world: runtimeRuns(WORLD, '24.22.3'),
    // One pull request: the runtime at its digest, and mise's pin, its lock and the build stage at the Node it runs.
    ends: [{ ends: 'move', wrote: ['Dockerfile', 'mise.lock', 'mise.toml'] }],
  },
  {
    name: 'the Dockerfile’s runtime stage: its newer image runs a Node younger than the image’s wait',
    findings: () => [found(T.distroless, {})],
    world: runtimeRuns(
      { ...WORLD, node: [{ version: 'v24.22.3', date: '2026-11-14' }, ...(WORLD.node ?? []).slice(1)] },
      '24.22.3',
    ),
    // The image's content has waited, and the Node it runs, a day old, has not: no fix yet, so no move. The scan
    // lists it once that Node has waited seven days, and the pin step makes it then.
    ends: [],
  },
  {
    name: 'the Dockerfile’s runtime stage: its newer image runs a Node behind mise.toml’s',
    findings: () => [found(T.distroless, {})],
    world: runtimeRuns(WORLD, '24.22.1'),
    ends: [],
  },
  {
    name: 'the Dockerfile’s runtime stage: the same, in distroless, which gives no time it was made',
    findings: () => [found(T.distroless, {})],
    world: { ...WORLD, undated: ['gcr.io/distroless/nodejs24-debian13:nonroot'] },
    ends: [{ ends: 'move' }],
  },
  {
    name: 'the app’s image: a package its runtime stage brings',
    findings: () => {
      const base = found(T.distroless, {});
      return [base, found(T.ours, { advisory: base.advisory })];
    },
    ends: [{ ends: 'move' }],
  },
  {
    name: 'the app’s image: Node’s own advisory',
    findings: () => [found(T.ours, NODE_ADVISORY)],
    // The runtime's Node is its image's publisher's: the move is that image to a release of Node, which no edit makes.
    ends: [{ ends: 'refused', why: /Dockerfile:20 pins a digest the target does not name/ }],
  },
  {
    name: 'deploy/images/syft/Dockerfile: Syft',
    findings: () => [
      found(T.syft, { type: 'gobinary', package: 'github.com/example/jose', installed: 'v4.1.5', fixed: '4.1.6' }),
    ],
    // The pin watch's edit of its `FROM`, which the gate makes again and passes, under deploy/ as anywhere (test 12).
    ends: [{ ends: 'move', wrote: ['deploy/images/syft/Dockerfile'] }],
  },
  {
    name: 'a routine update: a package of the lockfile, within its range',
    findings: () => [],
    routine: [ROUTINE.npm],
    ends: [{ ends: 'move', wrote: ['pnpm-lock.yaml'] }],
  },
  {
    name: 'a routine update: an image under deploy/, Syft at a newer tag',
    findings: () => [],
    routine: [ROUTINE.syft],
    ends: [{ ends: 'move', wrote: ['deploy/images/syft/Dockerfile'] }],
  },
  {
    name: 'a routine update beside a fix: the fix listed first, and a routine update of its group rides later',
    findings: () => [npm('example-indirect', '3.2.0', '3.2.1', 19)],
    routine: [ROUTINE.npm, ROUTINE.syft],
    // A failing routine update never holds a fix: the lockfile's rides once its group has no fix; Syft's is its own.
    ends: [{ ends: 'move' }, { ends: 'rides later' }, { ends: 'move' }],
  },
  {
    name: '.devcontainer/Dockerfile: its base, built again',
    findings: () => [found(T.dev, { type: 'ubuntu' })],
    ends: [{ ends: 'move' }],
  },
];

const whyOf = (each: Carried) => each.refused ?? each.gate;

describe('a move of the app’s, from the scan’s finding to a pull request the gate passes', () => {
  it('runs on the app’s pins as its repository has them', () => {
    for (const target of [T.node, T.distroless]) expect(fileOf('Dockerfile')).toContain(`FROM ${target.image}`);
    expect(fileOf('deploy/images/syft/Dockerfile')).toContain(`FROM ${SYFT}`);
    expect(fileOf('.devcontainer/Dockerfile')).toContain(`FROM ${DEVCONTAINER}`);
    expect(fileOf('mise.toml')).toMatch(/^node = "24\.22\.2"$/m);
  });

  for (const each of CASES)
    it(each.name, async () => {
      const carried = await carry(each.findings(), TARGETS, each.world ?? WORLD, each.routine);
      expect(carried.map((one) => one.move.lane)).toEqual(each.ends.map((end) => end.lane ?? 'worker'));
      for (const [i, wanted] of each.ends.entries()) {
        const got = carried[i] as Carried;
        expect(got.ends, whyOf(got)).toBe(wanted.ends);
        if (typeof wanted.why === 'string') expect(whyOf(got)).toBe(wanted.why);
        else if (wanted.why) expect(whyOf(got)).toMatch(wanted.why);
        else expect(whyOf(got) ?? '').toBe('');
        if (wanted.wrote) expect([...(got.wrote ?? [])].sort()).toEqual(wanted.wrote);
        expect(got.nodeApart !== undefined, got.nodeApart).toBe(wanted.nodeApart ?? false);
      }
    });

  it('names a routine lockfile move in the public list as a finding’s: by its file, its package withheld', async () => {
    expect(Object.values(ROUTINE).every(isRoutine)).toBe(true);
    const carried = await carry([], TARGETS, WORLD, [ROUTINE.npm]);
    expect(carried[0]?.move).toMatchObject({
      name: 'example-direct (withheld)',
      lane: 'worker',
      pins: ['pnpm-lock.yaml'],
    });
  });
});
