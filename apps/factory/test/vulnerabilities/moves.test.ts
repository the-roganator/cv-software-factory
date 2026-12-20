import { describe, expect, it } from 'vitest';
import { waitDays } from '../../../../policy/vulnerabilities.ts';
import type { Target } from '../../src/vulnerabilities/fixes.ts';
import {
  APP,
  type Behind,
  type Context,
  furthest,
  heldFor,
  isMajor,
  isRoutine,
  type Judged,
  MOVES_VERSION,
  type Move,
  moves,
  movesFile,
  publicMove,
  publicWaiting,
  table,
  type Wait,
  waiting,
  waitingLine,
} from '../../src/vulnerabilities/moves.ts';
import type { Finding, Severity } from '../../src/vulnerabilities/sarif.ts';

/**
 * The day's results grouped into moves (moves.ts), on invented results: the plan's tests for it
 * (docs/PLAN/M07-ADMIN-AND-GUARDRAILS.md, task 31) that a pure function can show.
 */
const NOW = Date.parse('2026-11-10T04:30:00Z');
const DAY = 86_400_000;
const REPOSITORY = 'the-roganator/cv-software-factory';
const DIGEST = `sha256:${'e'.repeat(64)}`;
const context = (over: Partial<Context> = {}): Context => ({
  repository: REPOSITORY,
  app: false,
  now: NOW,
  ...over,
});

let advisory = 30000;
/** One judged result: a High in an image, fixed by a newer one on its line, unless told otherwise. */
const result = (
  over: Partial<Omit<Judged, 'finding'>> & {
    target?: Target | undefined;
    severity?: Severity;
    finding?: Partial<Finding>;
  } = {},
): Judged => {
  const { target: given, finding, ...rest } = over;
  // A target given as undefined is a result with no fix.
  const target: Target | undefined = 'target' in over ? given : { kind: 'image', tag: '2.17.0', digest: DIGEST };
  const id = `CVE-2099-${advisory++}`;
  return {
    finding: {
      item: 'deploy/x.yaml example/image',
      label: 'example/image:2.17.0',
      file: 'deploy/x.yaml',
      line: 3,
      type: 'debian',
      package: 'libexample',
      installed: '1.0-1',
      fixed: '1.0-2',
      advisory: id,
      severity: over.severity ?? 'HIGH',
      fix: target ? { target, day: NOW - 3 * DAY } : undefined,
      ...finding,
    },
    severity: 'HIGH',
    excepted: false,
    due: target ? NOW + 4 * DAY : undefined,
    firstSeenToday: false,
    kind: 'third-party',
    name: 'example/image',
    pin: { file: 'deploy/x.yaml', line: 3 },
    from: '2.17.0',
    // A High's fix, held its three days.
    days: 3,
    ...rest,
  };
};

describe('the day’s moves', () => {
  it('makes one move of every result on one pin with one target, and counts what it clears and leaves', () => {
    const list = moves(
      [
        result({ severity: 'CRITICAL', due: NOW + DAY }),
        result({ firstSeenToday: true }),
        result({ severity: 'MEDIUM', due: NOW + 20 * DAY }),
        result({ target: undefined, severity: 'LOW' }),
        result({ excepted: true }),
      ],
      context(),
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      name: 'example/image',
      from: '2.17.0',
      to: { kind: 'image', tag: '2.17.0', digest: DIGEST },
      pins: [{ file: 'deploy/x.yaml', line: 3 }],
      clears: { CRITICAL: 1, HIGH: 1, MEDIUM: 1, LOW: 0, UNKNOWN: 0 },
      leaves: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 1, UNKNOWN: 0 },
      deadline: NOW + DAY,
      newToday: 1,
    });
    expect(list[0]?.results).toHaveLength(3);
  });

  it('makes a move of three pins of one image (Node’s, in three Dockerfiles)', () => {
    const node = (file: string) =>
      result({
        kind: 'dockerfile',
        name: 'node',
        from: '24.22.1-trixie-slim',
        pin: { file, line: 11 },
        target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: DIGEST },
        finding: { file, line: 11, item: `${file} node` },
      });
    const list = moves(
      [node('apps/factory/Dockerfile'), node('apps/runner/Dockerfile'), node('apps/console/Dockerfile')],
      context(),
    );
    expect(list).toHaveLength(1);
    expect(list[0]?.pins).toEqual([
      { file: 'apps/console/Dockerfile', line: 11 },
      { file: 'apps/factory/Dockerfile', line: 11 },
      { file: 'apps/runner/Dockerfile', line: 11 },
    ]);
  });

  it('makes two moves of two charts that run one image', () => {
    const sidecar = (chart: string) =>
      result({
        kind: 'chart',
        name: `${chart}: quay.io/kiwigrid/k8s-sidecar`,
        from: '2.14.3',
        pin: { file: `deploy/base/telemetry/values/${chart}.yaml`, line: 32 },
        target: { kind: 'image', tag: '2.14.4', digest: DIGEST },
      });
    const list = moves([sidecar('grafana'), sidecar('loki')], context());
    expect(list.map((move) => move.name)).toEqual([
      'grafana: quay.io/kiwigrid/k8s-sidecar',
      'loki: quay.io/kiwigrid/k8s-sidecar',
    ]);
    // A value's pin moves forward on its line: the worker's.
    expect(list.map((move) => move.lane)).toEqual(['worker', 'worker']);
  });

  it('makes one move of a package in two versions', () => {
    const copy = (installed: string, line: number) =>
      result({
        kind: 'lockfile',
        name: 'example-a',
        from: '1.0.0, 2.0.0',
        pin: { file: 'pnpm-lock.yaml', line },
        target: { kind: 'version', versions: ['1.0.1', '2.0.3'] },
        finding: { type: 'pnpm', package: 'example-a', installed, file: 'pnpm-lock.yaml', line },
      });
    const list = moves([copy('1.0.0, 2.0.0', 120)], context());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ lockfile: true, to: { kind: 'version', versions: ['1.0.1', '2.0.3'] } });
  });

  describe('each lane, worked out', () => {
    const laneOf = (judged: Judged, over: Partial<Context> = {}) => moves([judged], context(over))[0]?.lane;

    it('none: a line no longer built, which has nowhere to move to', () => {
      expect(laneOf(result({ target: { kind: 'unbuilt', built: NOW - 400 * DAY }, due: undefined }))).toBe('none');
    });
    it('line: the app’s', () => {
      expect(laneOf(result(), { repository: APP, app: true })).toBe('line');
    });
    it('line, in the app: an image under deploy/ as one at the root, on a deadline or not', () => {
      const app = { repository: APP, app: true };
      const syft = { pin: { file: 'deploy/images/syft/Dockerfile', line: 5 } };
      expect(laneOf(result(syft), app)).toBe('line');
      expect(laneOf(result({ ...syft, severity: 'LOW', due: undefined }), app)).toBe('line');
      expect(laneOf(result({ pin: { file: 'Dockerfile', line: 5 } }), app)).toBe('line');
    });
    it('worker: what judges a move (Kyverno, Trivy, Syft) is a move as any other', () => {
      const value = (name: string) => laneOf(result({ kind: 'chart', name }));
      expect(value('kyverno: reg.kyverno.io/kyverno/kyverno')).toBe('worker');
      expect(value('kyverno: ghcr.io/kyverno/readiness-checker')).toBe('worker');
      const trivy = { name: 'ghcr.io/aquasecurity/trivy', pin: { file: 'deploy/images/trivy/Dockerfile', line: 3 } };
      expect(laneOf(result(trivy))).toBe('worker');
      expect(laneOf(result({ ...trivy, severity: 'LOW', due: undefined }))).toBe('worker');
      expect(laneOf(result({ name: 'ghcr.io/anchore/syft' }))).toBe('worker');
    });
    it('worker: one chart at two Applications’ pins, as one move', () => {
      const chart = { kind: 'chart' as const, name: 'opentelemetry-collector', from: '0.174.0' };
      const target = { kind: 'chart' as const, chart: 'opentelemetry-collector', version: '0.178.3', major: false };
      const list = moves(
        [
          result({ ...chart, target, pin: { file: 'deploy/base/telemetry/otel-collector.yaml', line: 14 } }),
          result({ ...chart, target, pin: { file: 'deploy/base/pod-logs/pod-logs.yaml', line: 16 } }),
        ],
        context(),
      );
      expect(list).toHaveLength(1);
      expect(list[0]).toMatchObject({ name: 'opentelemetry-collector', lane: 'worker' });
      expect(list[0]?.pins).toHaveLength(2);
    });
    it('worker: Playwright’s image, whose library the pin step moves with it; in the app, the line', () => {
      const image = (over: Partial<Judged> = {}) =>
        result({
          name: 'mcr.microsoft.com/playwright',
          pin: { file: 'apps/factory/Dockerfile.browser', line: 26 },
          ...over,
        });
      expect(laneOf(image())).toBe('worker');
      expect(laneOf(image({ severity: 'LOW', due: undefined }))).toBe('worker');
      expect(laneOf(image(), { repository: APP, app: true })).toBe('line');
    });
    it('cluster: k3s', () => {
      expect(
        laneOf(result({ kind: 'k3s-release', name: 'k3s', target: { kind: 'k3s', release: 'v1.37.2+k3s1' } })),
      ).toBe('cluster');
    });
    it('worker: a chart, a major or not, even in a directory Dependabot reads; no lane says a major waits', () => {
      const chart = (major: boolean) =>
        result({
          kind: 'chart',
          name: 'grafana',
          pin: { file: 'deploy/base/telemetry/grafana.yaml', line: 14 },
          target: { kind: 'chart', chart: 'grafana', version: major ? '14.3.1' : '13.7.0', major },
          severity: 'MEDIUM',
          due: NOW + 20 * DAY,
        });
      expect(laneOf(chart(true))).toBe('worker');
      expect(laneOf(chart(false))).toBe('worker');
      expect(moves([chart(true)], context())[0]?.major).toBe(true);
    });
    it('worker: what the Makefile pins, Argo CD’s chart, a major or not', () => {
      expect(laneOf(result({ kind: 'chart', name: 'argocd', pin: { file: 'Makefile', line: 7 } }))).toBe('worker');
      expect(
        laneOf(
          result({
            kind: 'chart',
            name: 'argocd',
            pin: { file: 'Makefile', line: 7 },
            target: { kind: 'chart', chart: 'argo-cd', version: '11.0.0', major: true },
          }),
        ),
      ).toBe('worker');
    });
    it('issue: a workflow’s pin', () => {
      expect(laneOf(result({ kind: 'workflow', pin: { file: '.github/workflows/check.yml', line: 30 } }))).toBe(
        'issue',
      );
    });
    it('worker: what mise pins, k3d’s images and a tool’s release, which the pin step makes in the scan’s run', () => {
      expect(laneOf(result({ kind: 'k3d', pin: { file: 'mise.lock', line: 40 } }))).toBe('worker');
      expect(
        laneOf(
          result({
            kind: 'ours',
            name: 'pnpm',
            pin: { file: 'mise.lock', line: 90 },
            target: { kind: 'tool', tool: 'pnpm', version: '12.17.0' },
          }),
        ),
      ).toBe('worker');
      // In the app, the line's, as every move there is.
      expect(
        laneOf(result({ kind: 'k3d', pin: { file: 'mise.lock', line: 40 } }), { repository: APP, app: true }),
      ).toBe('line');
    });
    it('a lockfile’s package: the worker’s, direct or not, and within a day of its fix', () => {
      const npm = (name: string, over: Partial<Judged> = {}) => {
        const each = result({
          kind: 'lockfile',
          name,
          from: '1.0.0',
          pin: { file: 'pnpm-lock.yaml', line: 120 },
          target: { kind: 'version', versions: ['1.0.1'] },
          ...over,
        });
        return each;
      };
      const recent = npm('example-a');
      if (recent.finding.fix) recent.finding.fix.day = NOW - DAY / 2;
      expect(laneOf(recent)).toBe('worker');
      expect(laneOf(npm('example-a'))).toBe('worker');
      // An indirect package.
      const indirect = npm('example-b');
      if (indirect.finding.fix) indirect.finding.fix.day = NOW - DAY / 2;
      expect(laneOf(indirect)).toBe('worker');
      // An image of ours with the same package: the lockfile moves, and the image with the deploy after the merge.
      const both = [
        recent,
        {
          ...npm('example-a', { pin: { file: 'deploy/overlays/local/image/kustomization.yaml', line: 9 } }),
          finding: recent.finding,
        },
      ];
      expect(moves(both, context())[0]?.lane).toBe('worker');
    });
    it('worker: an image’s pin, whatever its severity or deadline; none waits for Dependabot', () => {
      const postgres = (severity: Severity, due?: number) =>
        result({ severity, due, name: 'postgres', pin: { file: 'deploy/base/postgres/statefulset.yaml', line: 20 } });
      expect(laneOf(postgres('MEDIUM', NOW + 20 * DAY))).toBe('worker');
      expect(laneOf(postgres('HIGH', undefined))).toBe('worker');
      expect(laneOf(postgres('HIGH', NOW + 4 * DAY))).toBe('worker');
      expect(laneOf(result())).toBe('worker');
    });
  });

  it('prints a lockfile’s move by its file alone: no package, version or line', () => {
    const lockfile = result({
      kind: 'lockfile',
      name: 'example-secret',
      from: '1.0.0',
      pin: { file: 'pnpm-lock.yaml', line: 4242 },
      target: { kind: 'version', versions: ['1.0.1'] },
      finding: { type: 'pnpm', package: 'example-secret', file: 'pnpm-lock.yaml', line: 4242 },
    });
    const file = movesFile(moves([lockfile, result()], context()), context());
    const text = JSON.stringify(file) + table(file).join('\n');
    expect(text).not.toContain('example-secret');
    expect(text).not.toContain('4242');
    expect(text).not.toContain('1.0.1');
    expect(file.moves.find((move) => move.name === 'a package in `pnpm-lock.yaml`')).toMatchObject({
      pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
      from: '',
      to: '',
      lockfile: true,
    });
    expect(file.moves.find((move) => move.name === 'example/image')?.lockfile).toBe(false);
    expect(file).toMatchObject({ version: MOVES_VERSION, repository: REPOSITORY, totals: { fixed: 2, moves: 2 } });
    expect(file.scanned).toEqual([]);
    expect(table(file)).toContain(
      `| example/image | 2.17.0 | image 2.17.0@${DIGEST} | 1 high | nothing | 0 | 2026-11-14T04:30:00Z | worker |`,
    );
  });

  it('puts the earliest deadline first', () => {
    const list = moves(
      [result({ name: 'later', due: NOW + 9 * DAY }), result({ name: 'sooner', due: NOW + DAY })],
      context(),
    );
    expect(list.map((move) => move.name)).toEqual(['sooner', 'later']);
  });
});

describe('one pin with several targets', () => {
  const chart = (version: string, major: boolean) =>
    result({
      kind: 'chart',
      name: 'grafana',
      from: '13.2.7',
      target: { kind: 'chart', chart: 'grafana', version, major },
    });
  const npm = (versions: string[], from = '1.4.0') =>
    result({
      kind: 'lockfile',
      name: 'example-a',
      from,
      pin: { file: 'pnpm-lock.yaml', line: 120 },
      target: { kind: 'version', versions },
    });

  it('has the days the scan held its target for: those of the results the target is the fix of, never a nearer fix’s', () => {
    const fix = (versions: string[], severity: Severity, days: number, from = '1.0.0') => ({
      ...npm(versions, from),
      severity,
      days,
    });
    const days = (...results: Judged[]) => moves(results, context()).map((move) => move.days);
    // A Critical an older version fixes, held a day, and a Medium only a newer one fixes, held seven: the move is to
    // the newer version, which the scan held seven days, whatever else it clears on the way.
    expect(days(fix(['1.0.1'], 'CRITICAL', 1), fix(['1.0.5'], 'MEDIUM', 7))).toEqual([7]);
    // The other way about, the newer version is the Critical's own fix, and was held a day.
    expect(days(fix(['1.0.1'], 'MEDIUM', 7), fix(['1.0.5'], 'CRITICAL', 1))).toEqual([1]);
    // A result that came in with a further release has that release's days, as the scan gives them: nothing to work out.
    expect(days(fix(['1.0.1'], 'CRITICAL', 7), fix(['1.0.5'], 'MEDIUM', 7))).toEqual([7]);
    // Two results the one version fixes: the fewest, the days after which the move was first listed at it.
    expect(days(fix(['1.0.5'], 'HIGH', 3), fix(['1.0.5'], 'MEDIUM', 7))).toEqual([3]);
    // A package at two versions is one move with a target for each copy: the fewest of the two, so the copy whose fix
    // waited a day is not refused for the other's seven.
    const two = '1.0.0, 2.0.0';
    expect(days(fix(['1.0.1'], 'CRITICAL', 1, two), fix(['2.0.3'], 'MEDIUM', 7, two))).toEqual([1]);
    expect(
      heldFor([fix(['1.0.1', '2.0.3'], 'MEDIUM', 7, two)], { kind: 'version', versions: ['1.0.1', '2.0.3'] }),
    ).toBe(7);
    // An image's move brings Node's own fix, a bare version, with it: the image's days, the target's.
    const image = result({ days: 7 });
    const node = result({ target: { kind: 'version', versions: ['24.22.2'] }, severity: 'CRITICAL', days: 1 });
    expect(days(image, node)).toEqual([7]);
    // A fix kept from an earlier scan, which today's lookup did not find, has no days of this scan's: the move takes
    // the table's by its findings, a Critical's day included.
    const base = npm(['1.0.1'], '1.0.0');
    const critical = 'CRITICAL' as Severity;
    const kept = { ...base, finding: { ...base.finding, severity: critical }, severity: critical, days: undefined };
    expect(days(kept)).toEqual([waitDays(['CRITICAL'], false)]);
    expect(days(kept, fix(['1.0.1'], 'MEDIUM', 7))).toEqual([waitDays(['CRITICAL', 'MEDIUM'], false)]);
  });

  it('is one move, to the furthest target within the pin’s major, and leaves what only a major clears', () => {
    const list = moves([chart('13.6.0', false), chart('13.7.0', false), chart('14.4.1', true)], context());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({
      to: { kind: 'chart', version: '13.7.0', major: false },
      major: false,
      lane: 'worker',
    });
    expect(list[0]?.clears.HIGH).toBe(2);
    expect(list[0]?.leaves.HIGH).toBe(1);
    expect(list[0]?.forMajor?.HIGH).toBe(1);
    expect(list[0]?.results).toHaveLength(2);
  });

  it('counts what a move leaves for a major apart from what it leaves with no fix', () => {
    const unfixed = (due: number) => ({
      ...result({ kind: 'chart', name: 'grafana', from: '13.2.7', target: undefined }),
      severity: 'CRITICAL' as const,
      due,
    });
    // A result with no fix is left, for no major: the move says nothing is left for one, and its deadline is of what
    // it clears alone, however soon the unfixed one is due.
    const [alone] = moves([{ ...chart('13.7.0', false), due: NOW + 4 * DAY }, unfixed(NOW + DAY)], context());
    expect(alone).toMatchObject({ major: false, deadline: NOW + 4 * DAY });
    expect(alone?.leaves.CRITICAL).toBe(1);
    expect(alone?.forMajor).toBeUndefined();
    expect(publicMove(alone as Move)).not.toHaveProperty('forMajor');
    // With one a major clears beside it, that one alone is for the major, and the file says so.
    const [both] = moves([chart('13.7.0', false), chart('14.4.1', true), unfixed(NOW + DAY)], context());
    expect(both?.leaves).toMatchObject({ CRITICAL: 1, HIGH: 1 });
    expect(both?.forMajor).toMatchObject({ CRITICAL: 0, HIGH: 1 });
    expect(publicMove(both as Move).forMajor).toMatchObject({ CRITICAL: 0, HIGH: 1 });
  });

  it('gives a move within the major the earliest deadline of what it clears and of what it leaves for the major', () => {
    const sooner = { ...chart('14.4.1', true), due: NOW + DAY };
    const list = moves([{ ...chart('13.7.0', false), due: NOW + 4 * DAY }, sooner], context());
    expect(list).toHaveLength(1);
    // The High only the major clears is in no move until this one merges: its day is the move's, so it is alerted on.
    expect(list[0]).toMatchObject({ to: { version: '13.7.0' }, major: false, deadline: NOW + DAY });
    expect(list[0]?.clears.HIGH).toBe(1);
    expect(list[0]?.leaves.HIGH).toBe(1);
    expect(list[0]?.results).toHaveLength(1);
    // A result with no fix has no deadline, and gives the move none.
    const none = { ...chart('13.7.0', false), due: NOW + 4 * DAY };
    const unfixed = { ...result({ kind: 'chart', name: 'grafana', from: '13.2.7', target: undefined }) };
    expect(moves([none, unfixed], context())[0]?.deadline).toBe(NOW + 4 * DAY);
  });

  it('is the major at once where no result has a fix within the pin’s major', () => {
    const list = moves([chart('14.3.1', true), chart('14.4.1', true)], context());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ to: { kind: 'chart', version: '14.4.1', major: true }, major: true });
    expect(list[0]?.clears.HIGH).toBe(2);
    expect(list[0]?.leaves.HIGH).toBe(0);
  });

  it('moves a package at one version within its major, never to two versions for one copy', () => {
    const list = moves([npm(['1.5.3']), npm(['1.5.1']), npm(['2.0.1'])], context());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ to: { kind: 'version', versions: ['1.5.3'] }, major: false });
    expect(list[0]?.clears.HIGH).toBe(2);
    expect(list[0]?.leaves.HIGH).toBe(1);
    // The major alone, the day after: the one move, and a major.
    expect(moves([npm(['2.0.1'], '1.5.3')], context())[0]).toMatchObject({
      to: { kind: 'version', versions: ['2.0.1'] },
      major: true,
    });
  });

  it('keeps a fix for each copy of a package locked at two versions, one on each major', () => {
    const list = moves([npm(['1.5.3', '2.0.1'], '1.4.0, 2.0.0'), npm(['1.5.1', '2.0.4'], '1.4.0, 2.0.0')], context());
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ to: { kind: 'version', versions: ['1.5.3', '2.0.4'] }, major: false });
    expect(list[0]?.clears.HIGH).toBe(2);
  });

  it('lets an image’s move clear Node’s own fix in it, whatever the image’s tag says of a major', () => {
    const image = { kind: 'dockerfile' as const, name: 'gcr.io/distroless/nodejs24-debian13', from: 'nonroot' };
    const list = moves(
      [
        result({ ...image, target: { kind: 'image', tag: 'nonroot', digest: DIGEST } }),
        result({ ...image, target: { kind: 'version', versions: ['24.23.0'] } }),
      ],
      context(),
    );
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ to: { kind: 'image', tag: 'nonroot' }, major: false });
    expect(list[0]?.clears.HIGH).toBe(2);
  });
});

describe('a chart whose move within its major would leave worse than it clears', () => {
  type Side = Partial<Record<Severity, number>>;
  const counts = (side: Side = {}) => ({ CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0, ...side });
  /** A chart's results: so many of each severity fixed at each release, the release a major or not. */
  const pinned = (name: string, from: string, fixes: { version: string; major: boolean; has: Side }[]): Judged[] =>
    fixes.flatMap(({ version, major, has }) =>
      (Object.entries(has) as [Severity, number][]).flatMap(([severity, count]) =>
        Array.from({ length: count }, () =>
          result({
            kind: 'chart',
            name,
            from,
            pin: { file: `deploy/${name}.yaml`, line: 9 },
            severity,
            target: { kind: 'chart', chart: name, version, major },
          }),
        ),
      ),
    );
  /** The move the results make, and the wait the same results make while their target has not waited its days. */
  const both = (results: Judged[]) => {
    const [move, ...others] = moves(results, context());
    const held = results.map((each) => {
      const to = each.finding.fix?.target;
      return to ? { why: 'content' as const, to, until: NOW + DAY } : undefined;
    });
    const unfixed = results.map((each) => ({ ...each, finding: { ...each.finding, fix: undefined } }));
    const [wait, ...more] = waiting(unfixed, held);
    expect([others, more]).toEqual([[], []]);
    return { move: move as Move, wait: wait as Wait };
  };
  /** The wait says the move: its target, what it clears, and what it leaves for the major. */
  const agree = ({ move, wait }: ReturnType<typeof both>) => {
    expect(wait.to).toEqual(move.to);
    expect(wait.clears).toEqual(move.clears);
    expect(wait.leaves).toEqual(move.forMajor ?? counts());
  };

  it('is the major for grafana: Lows cleared, Highs left', () => {
    const made = both(
      pinned('grafana', '13.2.7', [
        { version: '13.7.0', major: false, has: { LOW: 3 } },
        { version: '14.6.0', major: true, has: { HIGH: 16, MEDIUM: 25, LOW: 1 } },
      ]),
    );
    expect(made.move).toMatchObject({ to: { kind: 'chart', version: '14.6.0', major: true }, major: true });
    expect(made.move.clears).toEqual(counts({ HIGH: 16, MEDIUM: 25, LOW: 4 }));
    expect(made.move.leaves).toEqual(counts());
    expect(made.move.forMajor).toBeUndefined();
    expect(made.move.results).toHaveLength(45);
    agree(made);
  });

  it('stays within the major for prometheus: Highs cleared, Highs left, however many', () => {
    const made = both(
      pinned('prometheus', '29.35.0', [
        { version: '29.49.0', major: false, has: { HIGH: 17, MEDIUM: 48, LOW: 7 } },
        { version: '30.0.1', major: true, has: { HIGH: 13, MEDIUM: 27, LOW: 4 } },
      ]),
    );
    expect(made.move).toMatchObject({ to: { kind: 'chart', version: '29.49.0', major: false }, major: false });
    expect(made.move.clears).toEqual(counts({ HIGH: 17, MEDIUM: 48, LOW: 7 }));
    expect(made.move.leaves).toEqual(counts({ HIGH: 13, MEDIUM: 27, LOW: 4 }));
    expect(made.move.forMajor).toEqual(made.move.leaves);
    agree(made);
    // One High cleared and a hundred left is the same: the worst of each side, never how many.
    const few = both(
      pinned('prometheus', '29.35.0', [
        { version: '29.49.0', major: false, has: { HIGH: 1 } },
        { version: '30.0.1', major: true, has: { HIGH: 100 } },
      ]),
    );
    expect(few.move).toMatchObject({ to: { version: '29.49.0' }, major: false });
    agree(few);
  });

  it('is the major for loki, which has no fix within its major', () => {
    const made = both(pinned('loki', '18.13.7', [{ version: '21.6.0', major: true, has: { HIGH: 2, MEDIUM: 5 } }]));
    expect(made.move).toMatchObject({ to: { kind: 'chart', version: '21.6.0', major: true }, major: true });
    expect(made.move.clears).toEqual(counts({ HIGH: 2, MEDIUM: 5 }));
    agree(made);
  });

  it('is the major where a Critical is left and the worst cleared is a High', () => {
    const made = both(
      pinned('grafana', '13.2.7', [
        { version: '13.7.0', major: false, has: { HIGH: 9, LOW: 2 } },
        { version: '14.6.0', major: true, has: { CRITICAL: 1 } },
      ]),
    );
    expect(made.move).toMatchObject({ to: { version: '14.6.0', major: true }, major: true });
    expect(made.move.clears).toEqual(counts({ CRITICAL: 1, HIGH: 9, LOW: 2 }));
    agree(made);
  });

  it('stays within the major where the worst of each side is the same, or the worse is cleared', () => {
    for (const [cleared, left] of [
      [{ CRITICAL: 1 }, { CRITICAL: 4 }],
      [{ MEDIUM: 1 }, { MEDIUM: 2, LOW: 9 }],
      [{ HIGH: 1 }, { MEDIUM: 30 }],
      [{ LOW: 1 }, { UNKNOWN: 3 }],
    ] as [Side, Side][]) {
      const made = both(
        pinned('grafana', '13.2.7', [
          { version: '13.7.0', major: false, has: cleared },
          { version: '14.6.0', major: true, has: left },
        ]),
      );
      expect(made.move).toMatchObject({ to: { version: '13.7.0' }, major: false });
      expect(made.move.clears).toEqual(counts(cleared));
      expect(made.move.forMajor).toEqual(counts(left));
      agree(made);
    }
  });

  it('is not the major for a result with no fix at all, however bad', () => {
    const fixed = pinned('grafana', '13.2.7', [
      { version: '13.7.0', major: false, has: { LOW: 3 } },
      { version: '14.6.0', major: true, has: { LOW: 1 } },
    ]);
    const none = {
      ...result({ kind: 'chart', name: 'grafana', from: '13.2.7', target: undefined }),
      pin: { file: 'deploy/grafana.yaml', line: 9 },
      severity: 'CRITICAL' as const,
    };
    const made = both([...fixed, none]);
    expect(made.move).toMatchObject({ to: { version: '13.7.0' }, major: false });
    expect(made.move.leaves).toEqual(counts({ CRITICAL: 1, LOW: 1 }));
    expect(made.move.forMajor).toEqual(counts({ LOW: 1 }));
    // The one with no fix waits for nothing, and is in no entry.
    expect(made.wait.results).toHaveLength(4);
    expect(made.wait.to).toEqual(made.move.to);
    expect([made.wait.clears, made.wait.leaves]).toEqual([made.move.clears, made.move.forMajor]);
  });

  it('counts an excepted result for nothing', () => {
    const results = pinned('grafana', '13.2.7', [
      { version: '13.7.0', major: false, has: { LOW: 3 } },
      { version: '14.6.0', major: true, has: { HIGH: 2, LOW: 1 } },
    ]).map((each) => ({ ...each, excepted: each.severity === 'HIGH' }));
    const made = both(results);
    expect(made.move).toMatchObject({ to: { version: '13.7.0' }, major: false });
    expect(made.move.clears).toEqual(counts({ LOW: 3 }));
    expect(made.move.forMajor).toEqual(counts({ LOW: 1 }));
    agree(made);
    // An excepted Critical cleared within the major is no reason to stay there.
    const cleared = pinned('grafana', '13.2.7', [
      { version: '13.7.0', major: false, has: { CRITICAL: 1, LOW: 3 } },
      { version: '14.6.0', major: true, has: { HIGH: 2 } },
    ]).map((each) => ({ ...each, excepted: each.severity === 'CRITICAL' }));
    const major = both(cleared);
    expect(major.move).toMatchObject({ to: { version: '14.6.0', major: true }, major: true });
    expect(major.move.clears).toEqual(counts({ HIGH: 2, LOW: 3 }));
    agree(major);
  });

  it('leaves a package within its major, whatever its major would clear', () => {
    const npm = (versions: string[], severity: Severity) =>
      result({
        kind: 'lockfile',
        name: 'example-a',
        from: '1.4.0',
        pin: { file: 'pnpm-lock.yaml', line: 120 },
        severity,
        target: { kind: 'version', versions },
      });
    const [move, ...others] = moves([npm(['1.5.3'], 'LOW'), npm(['2.0.1'], 'CRITICAL')], context());
    expect(others).toEqual([]);
    expect(move).toMatchObject({ to: { kind: 'version', versions: ['1.5.3'] }, major: false });
    expect(move?.clears).toEqual(counts({ LOW: 1 }));
    expect(move?.forMajor).toEqual(counts({ CRITICAL: 1 }));
  });
});

describe('a package whose bump waits for a bench run', () => {
  const SDK = '@anthropic-ai/claude-agent-sdk';
  const benched = context({ benched: [SDK] });
  const sdk = (severity: Severity = 'HIGH') =>
    result({
      kind: 'lockfile',
      name: SDK,
      from: '0.2.10',
      severity,
      pin: { file: 'pnpm-lock.yaml', line: 40 },
      target: { kind: 'version', versions: ['0.2.11'] },
    });

  it('is an issue of its own, marked for the bench, where its fix clears no Critical', () => {
    const other = result({
      kind: 'lockfile',
      name: 'example-a',
      from: '1.0.0',
      pin: { file: 'pnpm-lock.yaml', line: 120 },
      target: { kind: 'version', versions: ['1.0.1'] },
    });
    const list = moves([sdk(), other], benched);
    const its = list.find((move) => move.name === SDK);
    expect(its).toMatchObject({ lane: 'issue', bench: true, lockfile: true, deadline: NOW + 4 * DAY });
    expect(list.find((move) => move.name === 'example-a')).toMatchObject({ lane: 'worker' });
    expect(list.find((move) => move.name === 'example-a')?.bench).toBeUndefined();
    const file = movesFile(list, benched);
    expect(file.totals.lanes).toMatchObject({ issue: 1, worker: 1 });
    expect(file.moves.find((move) => move.lane === 'issue')).toMatchObject({
      bench: true,
      deadline: '2026-11-14T04:30:00Z',
    });
    // Any other move is written as it always was, with no key for it.
    expect(Object.keys(file.moves.find((move) => move.lane === 'worker') ?? {})).not.toContain('bench');
  });

  it('is a move like any other where its fix clears a Critical, or the policy lists none', () => {
    expect(moves([sdk('CRITICAL'), sdk()], benched)[0]).toMatchObject({ lane: 'worker' });
    expect(moves([sdk('CRITICAL')], benched)[0]?.bench).toBeUndefined();
    expect(moves([sdk()], context())[0]).toMatchObject({ lane: 'worker' });
    expect(moves([sdk()], context())[0]?.bench).toBeUndefined();
  });

  it('is the line’s to hold too, in the app’s repository', () => {
    expect(moves([sdk()], context({ app: true, benched: [SDK] }))[0]).toMatchObject({ lane: 'issue', bench: true });
  });
});

describe('a pin’s target, joined', () => {
  it('keeps a fix for each copy of a package in two versions', () => {
    expect(
      furthest([
        { kind: 'version', versions: ['1.0.1', '2.0.1'] },
        { kind: 'version', versions: ['1.0.5', '2.0.0'] },
      ]),
    ).toEqual({ kind: 'version', versions: ['1.0.5', '2.0.1'] });
  });
});

describe('a major, of any kind', () => {
  it('is a chart’s later major, or a version past every copy’s major', () => {
    expect(isMajor({ kind: 'chart', chart: 'grafana', version: '14.3.1', major: true }, '13.2.7')).toBe(true);
    expect(isMajor({ kind: 'version', versions: ['4.0.1'] }, '3.2.0')).toBe(true);
    expect(isMajor({ kind: 'version', versions: ['1.0.5', '2.0.1'] }, '1.0.0, 2.0.0')).toBe(false);
    expect(isMajor({ kind: 'version', versions: ['3.2.1'] }, '3.2.0')).toBe(false);
    expect(isMajor({ kind: 'image', tag: '24.23.0-trixie-slim', digest: `sha256:${'a'.repeat(64)}` }, '24.22.1')).toBe(
      false,
    );
    const npm = result({
      kind: 'lockfile',
      name: 'example-a',
      from: '3.2.0',
      pin: { file: 'pnpm-lock.yaml', line: 9 },
      target: { kind: 'version', versions: ['4.0.1'] },
    });
    // A lockfile's major is in a lockfile's lane, as its package's any other move is.
    expect(moves([npm], context())[0]).toMatchObject({ major: true, lane: 'worker' });
  });
});

describe('a pin that is merely behind', () => {
  const behind = (over: Partial<Behind> = {}): Behind => ({
    kind: 'third-party',
    name: 'example/other',
    pins: [{ file: 'deploy/y.yaml', line: 8 }],
    from: '3.1.0',
    to: { kind: 'image', tag: '3.2.0', digest: DIGEST },
    days: 7,
    ...over,
  });

  it('is a routine move: no result, nothing cleared, no deadline, listed after the findings’ moves by name', () => {
    const findings = [result({ name: 'zebra/image', due: NOW + 9 * DAY }), result({ due: NOW + DAY })];
    const alone = moves(findings, context());
    const list = moves(findings, context(), [behind({ name: 'b/later' }), behind({ name: 'a/sooner' })]);
    // A finding's move keeps the place it has with no routine move listed, which the state's `move` names.
    expect(list.slice(0, 2)).toEqual(alone);
    expect(list.map((move) => move.name)).toEqual(['example/image', 'zebra/image', 'a/sooner', 'b/later']);
    expect(list[2]).toEqual({
      repository: REPOSITORY,
      name: 'a/sooner',
      pins: [{ file: 'deploy/y.yaml', line: 8 }],
      from: '3.1.0',
      to: { kind: 'image', tag: '3.2.0', digest: DIGEST },
      major: false,
      clears: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      leaves: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      deadline: undefined,
      newToday: 0,
      lane: 'worker',
      lockfile: false,
      days: 7,
      results: [],
    });
    expect(list.map(isRoutine)).toEqual([false, false, true, true]);
    expect(list.map((move) => isRoutine(publicMove(move)))).toEqual([false, false, true, true]);
  });

  it('gets no routine move where a finding’s move has the pin, a line no longer built among them', () => {
    const pin = { name: 'example/image', from: '2.17.0' };
    expect(moves([result()], context(), [behind(pin)])).toHaveLength(1);
    const unbuilt = result({ target: { kind: 'unbuilt', built: NOW - 400 * DAY }, due: undefined });
    expect(moves([unbuilt], context(), [behind(pin)]).map((move) => move.lane)).toEqual(['none']);
    // A package of that name is another pin, and so is the same image at another tag.
    const others = [behind({ ...pin, kind: 'lockfile' }), behind({ ...pin, from: '2.16.0' })];
    expect(moves([result()], context(), others)).toHaveLength(3);
    // Two of one pin are one move.
    expect(moves([], context(), [behind(), behind()])).toHaveLength(1);
  });

  it('says what the pin has that no fix clears, which the move is not known to clear', () => {
    const open = result({ target: undefined, severity: 'MEDIUM' });
    const [move] = moves([open, result({ target: undefined, excepted: true })], context(), [
      behind({ name: 'example/image', from: '2.17.0' }),
    ]);
    expect(move?.leaves).toEqual({ CRITICAL: 0, HIGH: 0, MEDIUM: 1, LOW: 0, UNKNOWN: 0 });
    expect(move && isRoutine(move)).toBe(true);
  });

  it('takes the lane a finding’s move of the pin would: the worker’s, the cluster’s, an issue’s, the app’s line', () => {
    const laneOf = (each: Behind, over: Partial<Context> = {}) => moves([], context(over), [each])[0]?.lane;
    expect(laneOf(behind())).toBe('worker');
    expect(
      laneOf(
        behind({
          kind: 'chart',
          name: 'argo-cd',
          pins: [{ file: 'Makefile', line: 7 }],
          to: { kind: 'chart', chart: 'argo-cd', version: '10.9.6', major: false },
        }),
      ),
    ).toBe('worker');
    expect(laneOf(behind({ kind: 'workflow', pins: [{ file: '.github/workflows/check.yml', line: 30 }] }))).toBe(
      'issue',
    );
    expect(laneOf(behind({ kind: 'k3s', name: 'k3s', to: { kind: 'k3s', release: 'v1.37.2+k3s1' } }))).toBe('cluster');
    expect(laneOf(behind(), { repository: APP, app: true })).toBe('line');
    expect(
      laneOf(behind({ kind: 'workflow', pins: [{ file: '.github/workflows/check.yml', line: 30 }] }), {
        repository: APP,
        app: true,
      }),
    ).toBe('line');
  });

  it('is a major by the one rule, and whenever its manifest’s range does not admit it', () => {
    const npm = (from: string, to: string, outside = false) =>
      moves([], context(), [
        behind({ kind: 'lockfile', name: 'example-a', from, to: { kind: 'version', versions: [to] }, outside }),
      ])[0]?.major;
    expect(npm('3.2.0', '3.4.0')).toBe(false);
    expect(npm('3.2.0', '4.0.0', true)).toBe(true);
    // Below 1.0 a new minor is outside a caret range: its numbers say no major, and the range says one.
    expect(npm('0.5.3', '0.6.0', true)).toBe(true);
    const chart = behind({ kind: 'chart', to: { kind: 'chart', chart: 'grafana', version: '14.3.1', major: true } });
    expect(moves([], context(), [chart])[0]?.major).toBe(true);
  });

  it('is counted in the totals and said in the table, and a day with none counts none', () => {
    const findings = [result()];
    const plain = movesFile(moves(findings, context()), context(), '19234567890');
    expect(JSON.stringify(movesFile(moves(findings, context(), []), context(), '19234567890'))).toBe(
      JSON.stringify(plain),
    );
    expect(plain.totals.routine).toBe(0);
    const file = movesFile(moves(findings, context(), [behind()]), context(), '19234567890');
    expect(file.totals).toMatchObject({ fixed: 1, moves: 2, routine: 1, lanes: { worker: 2 } });
    expect('routineUnread' in file.totals).toBe(false);
    expect(table(file)).toEqual([
      'Moves: 1 results with a fix, in 2 moves, 1 of them routine (worker 2).',
      '',
      '| Move | From | To | Clears | Leaves | New today | Deadline | Lane |',
      '| --- | --- | --- | --- | --- | --- | --- | --- |',
      `| example/image | 2.17.0 | image 2.17.0@${DIGEST} | 1 high | nothing | 0 | 2026-11-14T04:30:00Z | worker |`,
      `| example/other | 3.1.0 | image 3.2.0@${DIGEST} | nothing | nothing | 0 | – | worker |`,
    ]);
  });

  it('says a routine listing was made, and how many pins it could not read, zero included', () => {
    const file = (behinds: Behind[], listing?: { unread: number }) =>
      movesFile(moves([result()], context(), behinds), context(), '19234567890', [], undefined, undefined, listing);
    // No listing made (no policy for one): no word of it, so a reader takes nothing as moved.
    expect(Object.keys(file([]).totals)).not.toContain('routineUnread');
    expect(file([], { unread: 0 }).totals).toMatchObject({ routine: 0, routineUnread: 0 });
    expect(file([behind()], { unread: 2 }).totals).toMatchObject({ routine: 1, routineUnread: 2 });
  });

  it('lists a lockfile’s routine moves after every other, in an order that says nothing of their names', () => {
    const npm = (name: string) =>
      behind({
        kind: 'lockfile',
        name,
        pins: [{ file: 'pnpm-lock.yaml', line: 9 }],
        from: '1.0.0',
        to: { kind: 'version', versions: ['1.0.1'] },
      });
    const names = ['aaa-first', 'mmm-middle', 'zzz-last', 'example-b', 'example-c'];
    const list = moves([], context(), [...names.map(npm), behind({ name: 'b/image' }), behind({ name: 'zz/image' })]);
    expect(list.slice(0, 2).map((move) => move.name)).toEqual(['b/image', 'zz/image']);
    const hidden = list.slice(2).map((move) => move.name);
    expect([...hidden].sort()).toEqual([...names].sort());
    // Not by name, and the same whatever order they were found in.
    expect(hidden).not.toEqual([...names].sort());
    const again = moves([], context(), [
      behind({ name: 'zz/image' }),
      ...names.map(npm).reverse(),
      behind({ name: 'b/image' }),
    ]);
    expect(again.map((move) => move.name)).toEqual(list.map((move) => move.name));
  });

  it('names nothing of a lockfile’s package: its file alone, as a finding’s move of one', () => {
    const secret = behind({
      kind: 'lockfile',
      name: 'example-secret',
      pins: [{ file: 'pnpm-lock.yaml', line: 4242 }],
      from: '1.0.0',
      to: { kind: 'version', versions: ['1.3.7'] },
    });
    const file = movesFile(moves([], context(), [secret]), context());
    const text = JSON.stringify(file) + table(file).join('\n');
    for (const word of ['example-secret', '4242', '1.0.0', '1.3.7']) expect(text).not.toContain(word);
    expect(file.moves).toEqual([
      expect.objectContaining({
        name: 'a package in `pnpm-lock.yaml`',
        pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
        from: '',
        to: '',
        lockfile: true,
        lane: 'worker',
      }),
    ]);
    expect(file.moves.map(isRoutine)).toEqual([true]);
  });
});

describe('the pins that wait', () => {
  const TARGET: Target = { kind: 'image', tag: '2.18.0', digest: DIGEST };
  /** A result with a fix that is no move today. */
  const waits = (over: Parameters<typeof result>[0] = {}) => result({ target: undefined, due: undefined, ...over });
  const content = { why: 'content' as const, to: TARGET, until: NOW + DAY - 7_200_000 };

  it('names each pin once for each reason, with what waits there, its target and when it comes due', () => {
    const results = [
      waits({ severity: 'CRITICAL' }),
      waits(),
      waits({ name: 'example/other', from: '3.1.0', pin: { file: 'deploy/y.yaml', line: 8 }, due: NOW + DAY }),
      // One with a fix today, one with none and nothing held, and one excepted: none of them waits.
      result(),
      waits(),
      waits({ excepted: true }),
    ];
    const list = waiting(results, [content, content, { why: 'no-better' }, undefined, undefined, content]);
    expect(list.map(publicWaiting)).toEqual([
      {
        name: 'example/other',
        pins: [{ file: 'deploy/y.yaml', line: 8 }],
        from: '3.1.0',
        lockfile: false,
        why: 'no-better',
        clears: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
        leaves: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
        deadline: '2026-11-11T04:30:00Z',
      },
      {
        name: 'example/image',
        pins: [{ file: 'deploy/x.yaml', line: 3 }],
        from: '2.17.0',
        lockfile: false,
        why: 'content',
        to: `image 2.18.0@${DIGEST}`,
        until: '2026-11-11T02:30:00Z',
        clears: { CRITICAL: 1, HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
        leaves: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      },
    ]);
    // The results that wait are kept by their fingerprints, and never printed, as a move's are not.
    expect(list.map((each) => each.results.length)).toEqual([1, 2]);
    expect(JSON.stringify(list.map(publicWaiting))).not.toContain(list[0]?.results[0]);
    // The same results in another order give the same list.
    const held = [content, content, { why: 'no-better' as const }];
    expect(waiting([...results.slice(0, 3)].reverse(), [...held].reverse()).map(publicWaiting)).toEqual(
      list.map(publicWaiting),
    );
  });

  it('says the move the pin will have: within its major where a result that waits has a fix there', () => {
    const chart = (version: string, major = false): Target => ({ kind: 'chart', chart: 'prometheus', version, major });
    const pinned = {
      kind: 'chart' as const,
      name: 'prometheus',
      from: '29.35.0',
      pin: { file: 'deploy/p.yaml', line: 9 },
    };
    const soon = NOW + DAY - 7_200_000;
    const results = [
      waits({ ...pinned, due: NOW + 2 * DAY }),
      waits({ ...pinned, severity: 'CRITICAL', due: NOW + 5 * DAY }),
      waits({ ...pinned, due: NOW + 3 * DAY }),
    ];
    // Two fixed within the major, at two releases, and one only the next major clears, all first seen today.
    const held = [
      { why: 'content' as const, to: chart('30.0.1', true), until: soon },
      { why: 'content' as const, to: chart('29.49.0'), until: soon },
      { why: 'content' as const, to: chart('29.40.0'), until: soon },
    ];
    const list = waiting(results, held);
    expect(list.map(publicWaiting)).toEqual([
      {
        name: 'prometheus',
        pins: [{ file: 'deploy/p.yaml', line: 9 }],
        from: '29.35.0',
        lockfile: false,
        why: 'content',
        to: 'chart prometheus 29.49.0',
        until: '2026-11-11T02:30:00Z',
        clears: { CRITICAL: 1, HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
        // What only the major clears waits with them, counted apart, and its deadline is the entry's.
        leaves: { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
        deadline: '2026-11-12T04:30:00Z',
      },
    ]);
    expect(list[0]?.results).toHaveLength(3);
    // It is the move the same results make once their content has waited: the same target, the same counts.
    const fixed = results.map((each, at) => ({
      ...each,
      finding: { ...each.finding, fix: { target: held[at]?.to as Target, day: NOW } },
    }));
    const [move] = moves(fixed, context()).map(publicMove);
    expect(move).toMatchObject({ to: list.map(publicWaiting)[0]?.to, major: false });
    expect([move?.clears, move?.leaves]).toEqual([list[0]?.clears, list[0]?.leaves]);
    expect(waitingLine(publicWaiting(list[0] as Wait))).toBe(
      'prometheus 29.35.0: a fix of 1 critical, 1 high, leaving 1 high for a major, due 2026-11-12T04:30:00Z, to chart prometheus 29.49.0, has not waited its days: it lists from 2026-11-11T02:30:00Z.',
    );
    // Its target's own day, where the nearer release's content came first.
    const later = waiting(results, [held[0], { ...held[1], until: soon + DAY }, held[2]] as typeof held);
    expect(later.map(publicWaiting)[0]).toMatchObject({
      to: 'chart prometheus 29.49.0',
      until: '2026-11-12T02:30:00Z',
    });
    // A pin whose only fixes are a major says the major, and leaves nothing.
    const major = waiting(results.slice(0, 1), held.slice(0, 1)).map(publicWaiting);
    expect(major[0]).toMatchObject({ to: 'chart prometheus 30.0.1 (a major)', clears: { CRITICAL: 0, HIGH: 1 } });
    expect(major[0]?.leaves).toEqual({ CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 });
  });

  it('names a routine update that waits for its content after the fixes, and never a lockfile’s', () => {
    const routine = {
      kind: 'third-party' as const,
      pins: [{ file: 'deploy/z.yaml', line: 2 }],
      to: TARGET,
      until: NOW,
    };
    const list = waiting(
      [waits(), waits({ kind: 'lockfile', name: 'left-pad' })],
      [content, content],
      [
        { ...routine, name: 'example/zeta', from: '1.0.0' },
        { ...routine, name: 'example/alpha', from: '1.0.0' },
        { ...routine, kind: 'lockfile', name: 'left-pad', from: '1.0.0' },
      ],
    ).map(publicWaiting);
    expect(list.map((each) => [each.name, each.routine])).toEqual([
      ['example/image', undefined],
      ['example/alpha', true],
      ['example/zeta', true],
    ]);
    expect(list[1]).toEqual({
      name: 'example/alpha',
      pins: [{ file: 'deploy/z.yaml', line: 2 }],
      from: '1.0.0',
      lockfile: false,
      why: 'content',
      to: `image 2.18.0@${DIGEST}`,
      until: '2026-11-10T04:30:00Z',
      clears: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      leaves: { CRITICAL: 0, HIGH: 0, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      routine: true,
    });
  });

  it('is written whole, an empty list included, and changes nothing else of the file', () => {
    const list = moves([result()], context());
    const before = movesFile(list, context(), '19234567890');
    const none = movesFile(list, context(), '19234567890', [], undefined, undefined, undefined, []);
    expect(none).toEqual(before);
    const held = waiting([waits()], [content]);
    const some = movesFile(list, context(), '19234567890', [], undefined, undefined, undefined, held);
    expect(some.waiting).toEqual(held.map(publicWaiting));
    const { waiting: _, ...plain } = before;
    for (const file of [none, some]) {
      const { waiting: __, ...rest } = file;
      expect(JSON.stringify(rest)).toBe(JSON.stringify(plain));
    }
    // The table says what waits, under the moves; with nothing waiting it reads as it did.
    expect(table(none)).toEqual(table(before));
    expect(table(some).slice(table(before).length)).toEqual([
      '',
      'Waiting: 1 with somewhere to go and no move today.',
      '',
      `- example/image 2.17.0: a fix of 1 high, to image 2.18.0@${DIGEST}, has not waited its days: it lists from 2026-11-11T02:30:00Z.`,
    ]);
    const refused = movesFile(
      [],
      context(),
      '1',
      [],
      undefined,
      undefined,
      undefined,
      waiting([waits()], [{ why: 'no-better' }]),
    );
    expect(table(refused).at(-1)).toBe(
      '- example/image 2.17.0: a fix of 1 high is not listed: no release read is better than the pin.',
    );
  });
});
