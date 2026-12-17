/**
 * The six kinds of pin, made together over one run's answers, and the one place that says which of them a result is
 * for: by which kind a finding's fix reaches us (`placed`), which kind a target's own pin is (`where`), and which
 * kind's registry a kept fix is asked of (`gone`). Nothing else in the scan branches on a kind: deadlines.ts and
 * routine.ts ask what `kindsOf` gives them.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Waits } from '../../../../../policy/vulnerabilities.ts';
import type { Target } from '../fixes.ts';
import type { Finding } from '../sarif.ts';
import type { ReadTarget } from '../scan.ts';
import type { Answers } from './answers.ts';
import { charts } from './chart.ts';
import { images } from './image.ts';
import { k3s as k3sKind } from './k3s.ts';
import { asking } from './ledger.ts';
import { node as nodeKind } from './node.ts';
import { packages } from './package.ts';
import type { Found, Where } from './release.ts';
import { tools as toolKind } from './tool.ts';
import { comparison } from './worth.ts';

/** How a finding's fix reaches us: through npm, Node's releases, a newer image on its pin's line, or a tool's release. */
export type Route = 'npm' | 'node' | 'image' | 'tool' | 'none';

/** Trivy's types of an npm package. */
const NPM_TYPES = new Set(['pnpm', 'npm', 'yarn', 'node-pkg']);

/**
 * The targets each route gives a fix: a package's version through npm, Node's release, an image's pin moved (its
 * tag, a chart's version, k3s's release, or a line no longer built), a tool's release; and nothing where the fix has no
 * route. A fix the last run kept stands only on a route that gives its kind (deadlines.ts's `assess`): one kept
 * through npm says nothing of a copy of the package this run finds only in an image of ours, whose stage's pin it
 * would be moved on.
 */
const ROUTE_TARGETS: Record<Route, readonly Target['kind'][]> = {
  npm: ['version'],
  node: ['version'],
  image: ['image', 'chart', 'k3s', 'unbuilt'],
  tool: ['tool'],
  none: [],
};

/** Whether a fix the last run kept fits the route this run takes to the result's fix; a result of no item, any. */
export const fitsRoute = (route: Route | undefined, target: Target) =>
  route === undefined || ROUTE_TARGETS[route].includes(target.kind);

/** What the kinds are made over: one run's reading. */
export interface Reading {
  /** The results the scan found, and the targets it read. */
  findings: readonly Finding[];
  targets: readonly ReadTarget[];
  answers: Answers;
  /** The alert key (sarif.ts) of each excepted result: left out of a pin's count, and of its candidates'. */
  excepted: ReadonlySet<string>;
  /** The table of waits (policy/vulnerabilities.ts), as `main` has it. */
  waits: Waits;
  /** pnpm's `minimumReleaseAge` in the scanned repository, in minutes. */
  minimumReleaseAge: number;
  now: number;
  log(line: string): void;
}

/** One result, placed: the route to its fix, where moving it writes, and its kind's answer for it. */
export interface Placed {
  /** None for a result of no item on the list. */
  route: Route | undefined;
  where: Where;
  /** What its kind finds for it: nothing for a result with no fixed version, or no route. */
  fix(): Promise<Found | undefined>;
}

export function kindsOf(reading: Reading) {
  const { findings, targets, answers, excepted } = reading;
  const byKey = new Map(targets.map((target) => [target.key, target]));
  const compare = comparison(findings, targets, excepted);
  const pkg = packages(reading);
  const node = nodeKind(reading);
  const tool = toolKind(reading);
  const image = images({ ...reading, compare }, node);
  const chart = charts({ ...reading, compare });
  const k3s = k3sKind({ ...reading, compare });

  /**
   * Where a target's own pin is written, and what it pins now: a finding's on it, and a routine move's (routine.ts),
   * by one rule, so both have one name, one `from` and one branch. `pin` is the item's pin, and `listed` its name on
   * the list.
   */
  const where = (
    target: ReadTarget,
    pin: Where['pin'] = { file: target.file, line: target.line ?? 1 },
    listed = target.name,
  ): Where => {
    if (target.kind === 'k3s' || target.kind === 'k3s-release') return k3s.where(target, pin);
    if (target.kind === 'chart' && target.chart && !target.pin) return chart.where(target.chart, pin, listed);
    return image.where(target, pin, listed);
  };

  return {
    answers,
    package: pkg,
    node,
    tool,
    image,
    chart,
    k3s,
    where,

    /**
     * The target a result is of, the route to its fix, and where moving it writes. An image of ours has three routes:
     * what its runtime stage's image has comes with a newer one; an npm package a lockfile of ours resolves, through
     * npm; one a tool in mise.toml brings, with the tool's release; anything else its Dockerfile adds itself, which
     * no newer base brings, has no fix to count from.
     */
    placed(finding: Finding): Placed {
      const target = byKey.get(finding.item);
      const own = { file: finding.file, line: finding.line };
      if (!target)
        return {
          route: undefined,
          where: { kind: 'third-party', name: finding.listed ?? finding.item, pin: own, from: finding.installed },
          fix: async () => undefined,
        };
      const stage = target.kind === 'ours' ? image.stageOf(target) : undefined;
      const fromBase = stage !== undefined && compare.found(stage.image, finding);
      const inLockfile =
        target.kind === 'ours' &&
        finding.installed.split(', ').every((version) => pkg.resolves(finding.package, version));
      const brought = target.kind === 'ours' && !fromBase && !inLockfile ? tool.of(finding) : undefined;
      let route: Route;
      if (finding.type === 'node') route = 'node';
      else if (target.kind === 'lockfile') route = 'npm';
      else if (target.kind !== 'ours' || fromBase) route = 'image';
      else if (NPM_TYPES.has(finding.type) && inLockfile) route = 'npm';
      else route = brought === undefined ? 'none' : 'tool';
      return {
        route,
        where:
          route === 'npm'
            ? pkg.where(finding)
            : route === 'tool' && brought
              ? tool.where(brought, target.kind)
              : where(target, own, finding.listed),
        async fix() {
          if (!finding.fixed || route === 'none') return undefined;
          if (route === 'npm') return pkg.fix(finding);
          if (route === 'node') return node.fix(finding);
          if (route === 'tool' && brought) return tool.fix(brought, finding);
          // An image that arrives only with a k3s release, and k3s's own node image, are fixed by a release.
          if (target.kind === 'k3s-release' || target.kind === 'k3s') return k3s.fix(finding, target);
          // A chart's image no values file pins: the chart moves, not the image.
          if (target.kind === 'chart' && !target.pin) return chart.fix(finding, target);
          return image.fix(finding, target);
        },
      };
    },

    /**
     * Every pin that may be merely behind, each once, as the routine listing asks it (routine.ts), and how many are
     * left as they are: k3s's, a chart's, an image's and a package's. Never Node's or a tool's: the toolchain moves
     * only when someone upgrades it, or for a finding.
     */
    updating(all: readonly ReadTarget[]) {
      const each = [
        asking(k3s.updates, all),
        asking(chart.updates, all),
        asking(image.updates, all),
        asking(pkg.updates, all),
      ];
      return { pins: each.flatMap((one) => one.pins), left: each.reduce((sum, one) => sum + one.left, 0) };
    },

    /**
     * What of a fix the last run kept for a target, or of a release the state's sightings stand in with, its registry
     * no longer has, or nothing: an image's tag or digest, k3s's release, a chart's version. Any other is there.
     */
    async gone(kept: Target, target: ReadTarget): Promise<{ name: string; what: string } | undefined> {
      if (kept.kind === 'image') return image.gone(kept, target);
      if (kept.kind === 'k3s') return k3s.gone(kept);
      if (kept.kind === 'chart') return chart.gone(kept, target);
      return undefined;
    },
  };
}

export type Kinds = ReturnType<typeof kindsOf>;
