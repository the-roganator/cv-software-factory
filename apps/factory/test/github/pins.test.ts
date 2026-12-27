/**
 * The pin watch (`pins.ts`) against the fake GitHub, through the live actions and the pin guard as the worker runs
 * them: one pull request for the moves at one file and never two, a moved target, a move gone, each refusal of the
 * guard, Dependabot's pull request for the same pin left alone, and one issue for each move the App cannot write.
 */
import { mkdtempSync, readdirSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DiskArtifacts } from '@software-factory/store';
import { type Logger, pino } from 'pino';
import { describe, expect, it } from 'vitest';
import { type Changed, proveMove } from '../../../../scripts/move.ts';
import { DryRunActions, LiveActions } from '../../src/github/actions.ts';
import { pinScopeIn, REPOSITORIES } from '../../src/github/config.ts';
import { IssueGuard, openedBy } from '../../src/github/issues.ts';
import { namedBy, namedMajor, namedMark } from '../../src/github/made.ts';
import { pinNextBranch, treeSource } from '../../src/github/pin-guard.ts';
import {
  branchOf,
  carriedBy,
  endedBy,
  issueOf,
  PASS_MS,
  PIN_LABEL,
  type PinScope,
  pinWatch,
  pullBody,
  READ_THE_SCAN,
  readPinScope,
} from '../../src/github/pins.ts';
import { RefusalRecorder } from '../../src/github/refusals.ts';
import type { Moves, ReadMove } from '../../src/github/scanning.ts';
import { client, quiet, type Sent } from './fake.ts';
import {
  day,
  dependabotGroup,
  digest,
  FACTORY,
  type FakePull,
  FakeRepo,
  FILES,
  factoryMoves,
  move,
  NONE,
  pinBranchOf,
  scannedAt,
  trivyCritical,
  writes,
} from './pins-harness.ts';

/** The fixture's day, by a name a suite with files of its own can still reach under its own `day`. */
const fixtureDay = day;

/** A watch over the fake repository, whose day is what `today` gives, and a clock a test moves on. */
function harness(
  repo: FakeRepo,
  today: () => Moves,
  options: { dryRun?: boolean; only?: PinScope; log?: Logger } = {},
) {
  const sent: Sent[] = [];
  const { github } = client(repo.routes(), sent);
  const artifacts = new DiskArtifacts(mkdtempSync(join(tmpdir(), 'pins-')));
  const recorder = new RefusalRecorder({ artifacts, log: quiet });
  const guard = new IssueGuard({ openedBy: openedBy(github), recorder });
  const actions = options.dryRun
    ? new DryRunActions(artifacts, quiet, undefined, undefined, guard, undefined, treeSource(github))
    : new LiveActions(github, { guard });
  let clock = Date.parse('2026-11-11T07:00:00Z');
  const reads = { moves: async () => today() };
  const watch = pinWatch(
    { github, reads, actions, recorder, log: options.log ?? quiet, now: () => clock, only: options.only ?? '*' },
    FACTORY,
  );
  const records = () =>
    readdirSync(artifacts.dir, { recursive: true })
      .map(String)
      .filter((f) => !f.endsWith('/') && /[0-9a-f]{16}/.test(f))
      .map((f) => {
        try {
          return JSON.parse(readFileSync(join(artifacts.dir, f), 'utf8'));
        } catch {
          return undefined;
        }
      })
      .filter(Boolean);
  return {
    sent,
    actions,
    records,
    /** One pass, an hour after the last. */
    pass: async () => {
      clock += PASS_MS;
      await watch();
    },
    /** The poller's next call, a minute on: a pass only when the last did not finish. */
    poll: async () => {
      clock += 60_000;
      await watch();
    },
  };
}

const appPulls = (repo: FakeRepo) => repo.pulls.filter((p) => p.head.startsWith('factory/pin/'));
const openPins = (repo: FakeRepo) => appPulls(repo).filter((p) => p.state === 'open');

/** The lines a branch's head changes from main's, each before and after. */
function changed(repo: FakeRepo, branch: string, base = repo.main) {
  const out: { file: string; line: number; before: string; after: string }[] = [];
  const head = repo.commits.get(repo.refs.get(branch) as string) as Map<string, { text: string }>;
  const was = repo.commits.get(base) as Map<string, { text: string }>;
  for (const [file, { text }] of head) {
    const before = was.get(file)?.text.split('\n') ?? [];
    for (const [i, line] of text.split('\n').entries())
      if (line !== before[i]) out.push({ file, line: i + 1, before: before[i] ?? '', after: line });
    expect(text.split('\n')).toHaveLength(before.length);
  }
  expect([...was.keys()].sort()).toEqual([...head.keys()].sort());
  return out;
}

describe('the pin watch', () => {
  it('opens one pull request for each move it can write, labelled pin, changing only the version or digest at each pin', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const w = harness(repo, () => day(scanned, factoryMoves()));
    await w.pass();

    const pulls = openPins(repo);
    expect(pulls.map((p) => p.head).sort()).toEqual(
      [
        pinBranchOf('example-dashboards'),
        pinBranchOf('example-logs'),
        pinBranchOf('example/sidecar'),
        pinBranchOf('ghcr.io/example/scanner-proxy'),
        pinBranchOf('k3s'),
      ].sort(),
    );
    // Each on the branch of the files its move pins: the first by its path, and a digest of them all.
    expect(pinBranchOf('example/sidecar')).toMatch(
      /^factory\/pin\/deploy-base-telemetry-values-dashboards\.yaml-[0-9a-f]{8}$/,
    );
    for (const pull of pulls) expect(pull.labels).toEqual([PIN_LABEL]);

    expect(changed(repo, pinBranchOf('example/sidecar'))).toEqual([
      {
        file: 'deploy/base/telemetry/values/dashboards.yaml',
        line: 4,
        before: `    tag: 2.11.2@${digest('sidecar/old')}`,
        after: `    tag: 2.14.3@${digest('sidecar/new')}`,
      },
      {
        file: 'deploy/base/telemetry/values/logs.yaml',
        line: 4,
        before: `    tag: 2.11.2@${digest('sidecar/old')}`,
        after: `    tag: 2.14.3@${digest('sidecar/new')}`,
      },
    ]);
    expect(changed(repo, pinBranchOf('ghcr.io/example/scanner-proxy'))).toEqual([
      expect.objectContaining({
        after: `export const IMAGE = 'ghcr.io/example/scanner-proxy:2.17.0@${digest('scanner-proxy/new')}';`,
      }),
    ]);
    expect(changed(repo, pinBranchOf('example-logs'))).toEqual([
      expect.objectContaining({ after: '    targetRevision: 21.1.1 # example-logs 3.4.0' }),
    ]);
    expect(changed(repo, pinBranchOf('k3s'))).toEqual([
      expect.objectContaining({ after: 'image: example/k3s:v1.34.5-k3s1' }),
    ]);
    // Each made on main's head, through a branch of its own that is gone again.
    expect([...repo.refs.keys()].filter((b) => b.startsWith('factory/pin-next/'))).toEqual([]);
  });

  it('describes each pin before and after, what each move clears, its deadline, and how it merges', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    await harness(repo, () => day(scanned, factoryMoves())).pass();
    const byHead = (head: string) => openPins(repo).find((p) => p.head === head);

    const sidecar = byHead(pinBranchOf('example/sidecar'));
    expect(sidecar?.title).toBe('chore(pin): move example/sidecar to 2.14.3');
    expect(sidecar?.body).toContain(
      `| \`example/sidecar\` | \`deploy/base/telemetry/values/logs.yaml:4\` | \`2.11.2@${digest('sidecar/old')}\` | \`2.14.3@${digest('sidecar/new')}\` |`,
    );
    expect(sidecar?.body).toContain(
      '| `example/sidecar` | 2 critical, 30 high, 22 medium, 6 low | nothing | 2026-11-18T06:00:00Z |',
    );
    expect(sidecar?.body).toContain('The review gate passes it as `move` when it is exactly the scan’s move');
    // A major that clears a Critical is a move like any other.
    expect(byHead(pinBranchOf('example-logs'))?.body).toContain('The review gate passes it as `move`');
    // k3s merges as any move, and says what is Martin's after: no pull request waits for him by its lane.
    const k3s = byHead(pinBranchOf('k3s'))?.body;
    expect(k3s).toContain('The review gate passes it as `move`');
    expect(k3s).toContain('once this merges, run `make upgrade-cluster`');
    for (const pull of openPins(repo)) expect(pull.body).not.toContain('It waits for you');
    // Its counts and its pins, never a package or an advisory.
    for (const pull of openPins(repo)) expect(pull.body).not.toMatch(/GHSA-|CVE-|@example\/tokens/);
  });

  it('never opens two: a later pass, and a worker started again, find its pull request and leave it', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const today = () => day(scanned, factoryMoves());
    const w = harness(repo, today);
    await w.pass();
    const before = appPulls(repo).length;
    await w.pass();
    await harness(repo, today).pass();
    expect(appPulls(repo)).toHaveLength(before);
    // Nothing written again: the same branches, at the same commits.
    const again = harness(repo, today);
    await again.pass();
    expect(writes(again.sent)).toEqual([]);
  });

  it('moves its branch, title and description when the target moves on, and opens no other', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    let moves = factoryMoves();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const [sidecar] = openPins(repo).filter((p) => p.head === pinBranchOf('example/sidecar'));
    moves = moves.map((m) =>
      m.name === 'example/sidecar' ? { ...m, to: `image 2.14.4@${digest('sidecar/newer')}` } : m,
    );
    w.sent.length = 0;
    await w.pass();

    expect(openPins(repo).filter((p) => p.head === pinBranchOf('example/sidecar'))).toEqual([sidecar]);
    // Its description before its head, so the review run the push starts reads the moves the head carries.
    const order = writes(w.sent).map((s) => `${s.method} ${s.path}`);
    const edit = order.findIndex((s) => s.startsWith('PATCH') && s.includes('/pulls/'));
    expect(edit).toBeGreaterThanOrEqual(0);
    expect(edit).toBeLessThan(
      order.findIndex((s) => s.startsWith('PATCH') && s.includes('/git/refs/heads/factory/pin/')),
    );
    expect(sidecar?.title).toBe('chore(pin): move example/sidecar to 2.14.4');
    expect(sidecar?.body).toContain(`2.14.4@${digest('sidecar/newer')}`);
    expect(changed(repo, pinBranchOf('example/sidecar')).map((c) => c.after)).toEqual([
      `    tag: 2.14.4@${digest('sidecar/newer')}`,
      `    tag: 2.14.4@${digest('sidecar/newer')}`,
    ]);
  });

  it('makes its commit again on main when its pull request conflicts, and leaves it when main moved cleanly', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const w = harness(repo, () => day(scanned, factoryMoves()));
    await w.pass();
    const pull = openPins(repo).find((p) => p.head === pinBranchOf('example-dashboards'));
    const first = repo.refs.get(pinBranchOf('example-dashboards'));
    repo.push({ 'README.md': 'moved on\n' });
    await w.pass();
    expect(repo.refs.get(pinBranchOf('example-dashboards'))).toBe(first);

    if (pull) pull.mergeable = false;
    await w.pass();
    const again = repo.refs.get(pinBranchOf('example-dashboards')) as string;
    expect(again).not.toBe(first);
    expect(repo.file(again, 'README.md')).toBe('moved on\n');
    expect(openPins(repo).filter((p) => p.head === pinBranchOf('example-dashboards'))).toHaveLength(1);
  });

  it('closes the pull request of a move that is gone, with a sentence', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    let moves = factoryMoves();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    moves = moves.filter((m) => m.name !== 'example-dashboards');
    await w.pass();
    const gone = appPulls(repo).find((p) => p.head === pinBranchOf('example-dashboards'));
    expect(gone?.state).toBe('closed');
    expect(repo.issues.find((i) => i.number === gone?.number)).toBeUndefined();
    expect(w.sent.some((s) => s.method === 'POST' && s.path.endsWith(`/issues/${gone?.number}/comments`))).toBe(true);
    expect(openPins(repo)).toHaveLength(4);
  });

  it('closes every pull request it has open on a day whose moves.json lists no move', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    let moves = factoryMoves();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    expect(openPins(repo).length).toBeGreaterThan(0);
    moves = [];
    await w.pass();
    expect(openPins(repo)).toEqual([]);
  });

  it('does not open again a target whose pull request Martin closed without merging it', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    let moves = factoryMoves();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const pull = openPins(repo).find((p) => p.head === pinBranchOf('example-dashboards'));
    if (pull) pull.state = 'closed';
    await w.pass();
    expect(appPulls(repo).filter((p) => p.head === pinBranchOf('example-dashboards'))).toHaveLength(1);
    moves = moves.map((m) => (m.name === 'example-dashboards' ? { ...m, to: 'chart example-dashboards 13.8.0' } : m));
    await w.pass();
    expect(openPins(repo).filter((p) => p.head === pinBranchOf('example-dashboards'))).toHaveLength(1);
  });

  it('acts on nothing when the scan wrote no moves, or the day could not be read', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const none = harness(repo, () => ({ ...day(scanned, []), file: null }));
    await none.pass();
    expect(writes(none.sent)).toEqual([]);
    const failing = harness(repo, () => {
      throw new Error('the moves read failed');
    });
    await expect(failing.pass()).rejects.toThrow('the moves read failed');
    expect(writes(failing.sent)).toEqual([]);
  });

  it('leaves a move whose pin’s line has changed since the scan to the next scan, keeping its pull request', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const w = harness(repo, () => day(scanned, factoryMoves()));
    await w.pass();
    repo.push({
      'deploy/base/telemetry/dashboards.yaml': FILES['deploy/base/telemetry/dashboards.yaml']?.replace(
        '13.2.7',
        '13.3.0',
      ) as string,
    });
    const pull = openPins(repo).find((p) => p.head === pinBranchOf('example-dashboards'));
    if (pull) pull.mergeable = false;
    const before = repo.refs.get(pinBranchOf('example-dashboards'));
    await w.pass();
    expect(repo.refs.get(pinBranchOf('example-dashboards'))).toBe(before);
    expect(pull?.state).toBe('open');
  });

  it('records a dry run’s pull requests and commits, and writes nothing in GitHub', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const w = harness(repo, () => day(scanned, factoryMoves()), { dryRun: true });
    await w.pass();
    expect(writes(w.sent)).toEqual([]);
    const actions = w.records().map((r) => r.action);
    expect(actions.filter((a) => a === 'commitPins')).toHaveLength(5);
    expect(actions.filter((a) => a === 'openPullRequest')).toHaveLength(5);
    expect(actions.filter((a) => a === 'openIssue')).toHaveLength(3);
  });
});

describe('the pin watch beside Dependabot', () => {
  const sbom = (
    tag: string,
    seed = 'sbom-tool/new',
    clears = { CRITICAL: 0, HIGH: 7, MEDIUM: 12, LOW: 3, UNKNOWN: 0 },
  ) => [
    move({
      name: 'ghcr.io/example/sbom-tool',
      pins: [{ file: 'deploy/images/sbom-tool/Dockerfile', line: 2 }],
      from: 'v1.54.0',
      to: `image ${tag}@${digest(seed)}`,
      clears,
      lane: 'worker',
    }),
  ];

  const sbomBranch = () => branchOf(sbom('v1.55.1')[0] as ReadMove);

  it('makes the move whatever Dependabot has open for the pin, at the same target or another, and never touches Dependabot’s', async () => {
    for (const [tag, seed] of [
      ['v1.55.1', 'sbom-tool/new'],
      ['v1.54.1', 'sbom-tool/older'],
    ] as const) {
      const repo = new FakeRepo(FILES);
      const scanned = repo.main;
      const theirs = dependabotGroup(repo, tag, seed);
      // A routine move, with no High or Critical on a deadline, as much as one that has.
      const w = harness(repo, () =>
        day(scanned, sbom('v1.55.1', 'sbom-tool/new', { CRITICAL: 0, HIGH: 0, MEDIUM: 2, LOW: 1, UNKNOWN: 0 })),
      );
      await w.pass();
      expect(openPins(repo).map((p) => p.head)).toEqual([sbomBranch()]);
      expect(theirs.state).toBe('open');
      expect(repo.refs.get(theirs.head)).toBeUndefined();
      for (const s of writes(w.sent)) {
        expect(s.path).not.toContain(`/${theirs.number}`);
        expect(s.path).not.toContain('dependabot');
      }
    }
  });

  it('keeps its own open when Dependabot’s opens later at the same target', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const w = harness(repo, () => day(scanned, sbom('v1.55.1')));
    await w.pass();
    const [ours] = openPins(repo);
    const theirs = dependabotGroup(repo, 'v1.55.1');
    await w.pass();
    expect(ours?.state).toBe('open');
    expect(theirs.state).toBe('open');
  });
});

describe('a newer scan of the same moves', () => {
  it('writes each open pull request’s description again, at the same head, so the review gate judges it by that scan', async () => {
    // The gate holds a move it would pass by a scan judged too long ago as a wait (scripts/moves.ts's `byAge`), and
    // judges a head again only when something asks: the description names the scan's run, so the watch's pass over a
    // newer scan edits it, the edit runs the pull request's workflow, and the gate judges after that.
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    let run = 42_000_000_101;
    const w = harness(repo, () => day(scanned, factoryMoves(), run));
    await w.pass();
    const before = openPins(repo).map((p) => ({ number: p.number, head: repo.refs.get(p.head), body: p.body }));
    expect(before.length).toBeGreaterThan(0);
    for (const pull of before) expect(pull.body).toContain('run [42000000101]');
    // The same pass again changes nothing; the next day's scan, of the same moves, changes each description alone.
    const sentBy = (from: number) =>
      w.sent.slice(from).filter((s) => s.method === 'PATCH' && /\/pulls\/\d+$/.test(s.path));
    let from = w.sent.length;
    await w.pass();
    expect(sentBy(from)).toEqual([]);
    run = 42_000_000_102;
    from = w.sent.length;
    await w.pass();
    expect(sentBy(from)).toHaveLength(before.length);
    for (const pull of before) {
      const now = openPins(repo).find((p) => p.number === pull.number);
      expect(now?.body).toContain('run [42000000102]');
      expect(repo.refs.get(now?.head ?? '')).toBe(pull.head);
    }
  });
});

describe('the pin watch’s issues', () => {
  it('opens one issue for each move it cannot write, labelled pin, naming no package', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    await harness(repo, () => day(scanned, factoryMoves())).pass();
    expect(repo.issues.map((i) => i.title).sort()).toEqual([
      'Move a package in pnpm-lock.yaml (3f9a1c0b7e2d) to the version its alerts name',
      'Move example-cd to chart example-cd 10.15.0',
      'Move example/old-line off a line no longer built',
    ]);
    for (const issue of repo.issues) {
      expect(issue.labels).toEqual([PIN_LABEL]);
      expect(issue.body).not.toMatch(/@example\/tokens|3\.0\.[12]|GHSA-/);
    }
    const cd = repo.issues.find((i) => i.title.startsWith('Move example-cd'));
    expect(cd?.body).toContain('A workflow pins it, and the App writes no workflow');
    expect(cd?.body).toContain('- `.github/workflows/platform.yml:2`, pinning `10.9.5`');
    expect(cd?.body).toContain('**Deadline** 2026-11-18T06:00:00Z.');
  });

  it('says what a deadline counts where a move within its major leaves results for the major', () => {
    const repo = new FakeRepo(FILES);
    const cd = factoryMoves().find((m) => m.name === 'example-cd') as ReadMove;
    const says = 'The deadline is the earliest among what the move clears and what it leaves that only a major clears';
    const left = { ...cd.leaves, CRITICAL: 1 };
    const leaves = { ...cd, leaves: left, forMajor: left };
    expect(issueOf(leaves, day(repo.main, [leaves])).body).toContain(`**Deadline** ${cd.deadline}. ${says}`);
    // Nothing left, or a major itself: the deadline is of what it clears, and no more is said.
    expect(issueOf(cd, day(repo.main, [cd])).body).not.toContain(says);
    expect(issueOf({ ...leaves, major: true }, day(repo.main, [leaves])).body).not.toContain(says);
    // What it leaves has no fix (k3s, which has no major in play): nothing is left for a major, and none is spoken of.
    const unfixed = { ...cd, leaves: left };
    const issue = issueOf(unfixed, day(repo.main, [unfixed])).body;
    expect(issue).toContain(`**Deadline** ${cd.deadline}.\n`);
    expect(issue).not.toMatch(/\bmajor\b/);
    expect(pullBody([{ move: unfixed, edits: [] }], day(repo.main, [unfixed]))).not.toContain(says);
    // Its pull request's table says it too, once, under the rows.
    expect(pullBody([{ move: leaves, edits: [] }], day(repo.main, [leaves]))).toContain(`${cd.deadline} |\n\n${says}`);
    expect(pullBody([{ move: cd, edits: [] }], day(repo.main, [cd]))).not.toContain(says);
  });

  it('updates an issue rather than opening another, and closes it when its move is gone', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    let moves = factoryMoves();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    await harness(repo, () => day(scanned, moves)).pass();
    expect(repo.issues).toHaveLength(3);
    moves = moves.map((m) => (m.name === 'example-cd' ? { ...m, clears: { ...m.clears, HIGH: 50 } } : m));
    await w.pass();
    expect(repo.issues).toHaveLength(3);
    expect(repo.issues.find((i) => i.title.startsWith('Move example-cd'))?.body).toContain('50 high');
    moves = moves.filter((m) => m.name !== 'example-cd');
    await w.pass();
    expect(repo.issues.find((i) => i.title.startsWith('Move example-cd'))?.state).toBe('closed');
  });

  it('leaves an issue open whose move the scan holds for its wait, and closes it once it is gone', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const all = factoryMoves();
    const cd = all.find((m) => m.name === 'example-cd') as ReadMove;
    const rest = all.filter((m) => m !== cd);
    let read: Moves = day(scanned, all);
    const w = harness(repo, () => read);
    await w.pass();
    const issue = repo.issues.find((i) => i.title.startsWith('Move example-cd'));
    expect(issue?.state).toBe('open');
    const held = {
      index: 1,
      name: cd.name,
      pins: cd.pins,
      from: cd.from,
      lockfile: false as const,
      why: 'content' as const,
      to: cd.to,
      until: '2026-11-12T04:15:00Z',
      clears: cd.clears,
      leaves: NONE,
      findings: [],
    };
    read = { ...day(scanned, rest, 42_000_000_102), waiting: [held] };
    await w.pass();
    expect(issue?.state).toBe('open');
    read = { ...day(scanned, rest, 42_000_000_103), waiting: [] };
    await w.pass();
    expect(issue?.state).toBe('closed');
  });

  it('closes an issue whose why was its own target alone once the scan holds a later one, and keeps one of the pin’s', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    // A version for a pin that names a digest: the watch cannot write it on the pin's line, as #1313's could not.
    const sbom = move({
      name: 'ghcr.io/example/sbom-tool',
      pins: [{ file: 'deploy/images/sbom-tool/Dockerfile', line: 2 }],
      from: 'v1.54.0',
      to: 'version 8.1.0',
      lane: 'worker',
    });
    const all = [...factoryMoves(), sbom];
    const cd = all.find((m) => m.name === 'example-cd') as ReadMove;
    let read: Moves = day(scanned, all);
    const w = harness(repo, () => read);
    await w.pass();
    const notOnLines = repo.issues.find((i) => i.title.startsWith('Move ghcr.io/example/sbom-tool'));
    const workflow = repo.issues.find((i) => i.title.startsWith('Move example-cd'));
    expect(notOnLines?.body).toContain("The watch cannot write it on its pins' lines");
    expect(workflow?.state).toBe('open');
    const held = (m: ReadMove, to: string, index: number) => ({
      index,
      name: m.name,
      pins: m.pins,
      from: m.from,
      lockfile: false as const,
      why: 'content' as const,
      to,
      until: '2026-11-12T04:15:00Z',
      clears: m.clears,
      leaves: NONE,
      findings: [],
    });
    const rest = all.filter((m) => m !== sbom && m !== cd);
    const later = held(sbom, `image v1.55.0@${digest('sbom-tool/new')}`, 1);
    const workflowHeld = held(cd, 'chart example-cd 10.16.0', 3);
    // Its own target still held beside the later one, as a fix's and a routine update's can be: it stays.
    read = { ...day(scanned, rest, 42_000_000_102), waiting: [later, held(sbom, 'version 8.1.0', 2), workflowHeld] };
    await w.pass();
    expect(notOnLines?.state).toBe('open');
    read = { ...day(scanned, rest, 42_000_000_103), waiting: [later, workflowHeld] };
    await w.pass();
    expect(notOnLines?.state).toBe('closed');
    expect(notOnLines?.comments.at(-1)).toContain('holds this pin for a later target');
    // A workflow's pin is a person's whatever its target: its issue stays for the scan that lists it again.
    expect(workflow?.state).toBe('open');
  });

  it('ends an issue by a later target only for a why of its own target', () => {
    const body = (why: string) =>
      `<!-- factory: pin-target ${encodeURIComponent('version 8.1.0')} -->\nThe watch cannot write it on its pins' lines (${why}): move it by hand.`;
    const later = `image v1.55.0@${digest('sbom-tool/new')}`;
    expect(endedBy(body('Dockerfile:2 pins a digest the target does not name'), later)).toBe(true);
    expect(endedBy(body("its target, version 8.1.0, is not a version or digest a pin's line writes"), later)).toBe(
      true,
    );
    expect(endedBy(body('Dockerfile.browser:26 writes one version, and the target names several'), later)).toBe(true);
    // The line's or the file's: the later target meets them too.
    expect(endedBy(body('Dockerfile:2 does not write v1.54.0 once as a word of its own'), later)).toBe(false);
    expect(endedBy(body('Dockerfile is not a file the watch can read'), later)).toBe(false);
    expect(endedBy(body("Dockerfile:2 is not x's pin at v1.54.0 now: main moved since the scan"), later)).toBe(false);
    // Its own target held, or none written: nothing ends.
    expect(endedBy(body('Dockerfile:2 pins a digest the target does not name'), 'version 8.1.0')).toBe(false);
    expect(
      endedBy("The watch cannot write it on its pins' lines (x pins a digest the target does not name)", later),
    ).toBe(false);
  });

  it('leaves an issue Martin closed, until its move has a later target', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    let moves = factoryMoves();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const cd = repo.issues.find((i) => i.title.startsWith('Move example-cd'));
    if (cd) cd.state = 'closed';
    await w.pass();
    expect(cd?.state).toBe('closed');
    moves = moves.map((m) => (m.name === 'example-cd' ? { ...m, to: 'chart example-cd 10.16.0' } : m));
    await w.pass();
    expect(cd?.state).toBe('open');
    expect(cd?.title).toBe('Move example-cd to chart example-cd 10.16.0');
    expect(repo.issues).toHaveLength(3);
  });

  it('says of a routine update it cannot make that nothing is due: no counts, no deadline, and for a lockfile’s no alert', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const [cd, lockfile] = factoryMoves().filter((m) => m.name === 'example-cd' || m.lockfile) as [ReadMove, ReadMove];
    let moves: ReadMove[] = [
      { ...cd, clears: NONE, deadline: undefined },
      { ...lockfile, clears: NONE, deadline: undefined, findings: [] },
    ];
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    expect(repo.issues.map((i) => i.title).sort()).toEqual([
      'Move a package in pnpm-lock.yaml (3f9a1c0b7e2d) to a newer release',
      'Move example-cd to chart example-cd 10.15.0',
    ]);
    const workflow = repo.issues.find((i) => i.title.startsWith('Move example-cd'));
    expect(workflow?.body).toContain(
      'A workflow pins it, and the App writes no workflow: move it in a pull request of your own.',
    );
    expect(workflow?.body).toContain(
      '**A routine update** A newer release, with no advisory behind it and no deadline.',
    );
    const package_ = repo.issues.find((i) => i.title.startsWith('Move a package'));
    expect(package_?.body).toContain(
      '`a package in `pnpm-lock.yaml`` to a newer release.'.replace(
        '`a package in `pnpm-lock.yaml``',
        '`a package in pnpm-lock.yaml`',
      ),
    );
    for (const issue of repo.issues) {
      expect(issue.body).not.toMatch(/\*\*Clears\*\*|\*\*Deadline\*\*|its alerts|@example\/tokens|3\.0\.[12]/);
      expect(issue.labels).toEqual([PIN_LABEL]);
    }
    // Gone from the day: closed with a sentence that claims nothing was cleared.
    moves = [];
    await w.pass();
    expect(workflow?.state).toBe('closed');
    expect(workflow?.comments.at(-1)).toContain(
      "no longer lists this move as one the App cannot make: it is moved, made by a pull request of the factory's, or the scan has nothing left to move it for.",
    );
  });

  it('names a lockfile’s move within its major, which leaves findings for the major, by its own target: no alert names it', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const lockfile = factoryMoves().find((m) => m.lockfile) as ReadMove;
    const within = { ...lockfile, clears: NONE, forMajor: { ...NONE, HIGH: 1 }, deadline: '2027-01-04', findings: [] };
    await harness(repo, () => day(scanned, [within])).pass();
    const [issue] = repo.issues;
    expect(issue?.title).toBe('Move a package in pnpm-lock.yaml (3f9a1c0b7e2d) to a newer release on its major');
    expect(issue?.body).toContain('to a newer release on its major.');
    expect(issue?.body).toContain('**Deadline** 2027-01-04. The deadline is the earliest');
    expect(issue?.body).not.toMatch(/its alerts|A routine update|@example\/tokens|3\.0\.[12]/);
  });

  it('opens an issue for a move whose pin’s line it cannot write', async () => {
    const repo = new FakeRepo({
      ...FILES,
      'deploy/base/telemetry/dashboards.yaml': 'chart: example-dashboards\ntargetRevision: 13.2.7 # was 13.2.7\n',
    });
    const scanned = repo.main;
    const moves = factoryMoves()
      .filter((m) => m.name === 'example-dashboards')
      .map((m) => ({ ...m, pins: [{ file: 'deploy/base/telemetry/dashboards.yaml', line: 2 }] }));
    await harness(repo, () => day(scanned, moves)).pass();
    expect(appPulls(repo)).toEqual([]);
    expect(repo.issues.map((i) => i.title)).toEqual(['Move example-dashboards to chart example-dashboards 13.7.2']);
    expect(repo.issues[0]?.body).toContain('does not write 13.2.7 once as a word of its own');
  });
});

describe('the pin watch’s refusals', () => {
  it('refuses two moves that name one line, opening neither, and records the refusal once, signed as the worker’s others', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const [dashboards] = factoryMoves().filter((m) => m.name === 'example-dashboards') as [ReadMove];
    const moves = [
      dashboards,
      { ...dashboards, name: 'example-dashboards-twin', to: 'chart example-dashboards 13.7.3' },
    ];
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    await w.pass();
    expect(appPulls(repo)).toEqual([]);
    const refusals = w.records().filter((r) => r.payload?.mechanism === 'github-guard');
    expect(refusals).toHaveLength(1);
    expect(refusals[0].payload.output).toBe(
      'Moves example-dashboards and example-dashboards-twin name one line: neither is the one move of that pin.',
    );
  });

  it('names no branch by a move’s name: one that would escape factory/pin/ is on its file’s branch', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const moves = factoryMoves()
      .filter((m) => m.name === 'example-dashboards')
      .map((m) => ({ ...m, name: '../../main' }));
    await harness(repo, () => day(scanned, moves)).pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([pinBranchOf('example-dashboards')]);
    expect(openPins(repo)[0]?.title).toBe('chore(pin): move ../../main to 13.7.2');
    expect(repo.refs.get('main')).toBe(scanned);
  });
});

describe('the pin watch, as review found it', () => {
  it('opens nothing for a lockfile’s move in a lane it writes until the scan has made it, a major’s among them', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const lockfile = factoryMoves().find((m) => m.lockfile) as ReadMove;
    const w = harness(repo, () => day(scanned, [{ ...lockfile, lane: 'worker', major: true }]));
    await w.pass();
    expect(writes(w.sent)).toEqual([]);
  });

  it('opens again an issue it closed itself when the same move comes back to it', async () => {
    const repo = new FakeRepo({
      ...FILES,
      'deploy/base/telemetry/dashboards.yaml': 'targetRevision: 13.2.7 # was 13.2.7\n',
    });
    const scanned = repo.main;
    const unwritable = factoryMoves()
      .filter((m) => m.name === 'example-dashboards')
      .map((m) => ({ ...m, pins: [{ file: 'deploy/base/telemetry/dashboards.yaml', line: 1 }] }));
    let moves = unwritable;
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    moves = [];
    await w.pass();
    expect(repo.issues[0]?.state).toBe('closed');
    moves = unwritable;
    await w.pass();
    expect(repo.issues).toHaveLength(1);
    expect(repo.issues[0]?.state).toBe('open');
  });

  it('moves a move that gains a pin in another file to the pull request of both files, and closes the first', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const one = factoryMoves().map((m) =>
      m.name === 'example/sidecar' ? { ...m, pins: [{ file: 'deploy/base/telemetry/values/logs.yaml', line: 4 }] } : m,
    );
    let moves = one;
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const first = branchOf(one.find((m) => m.name === 'example/sidecar') as ReadMove);
    expect(changed(repo, first)).toHaveLength(1);
    moves = factoryMoves();
    await w.pass();
    expect(changed(repo, pinBranchOf('example/sidecar'))).toHaveLength(2);
    expect(
      appPulls(repo)
        .filter((p) => p.head === first)
        .map((p) => p.state),
    ).toEqual(['closed']);
    expect(openPins(repo).filter((p) => p.title === 'chore(pin): move example/sidecar to 2.14.3')).toHaveLength(1);
  });

  it('records a dry run’s pull requests and issues once, however many passes it makes', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const w = harness(repo, () => day(scanned, factoryMoves()), { dryRun: true });
    await w.pass();
    await w.pass();
    await w.pass();
    const actions = w.records().map((r) => r.action);
    expect(actions.filter((a) => a === 'openPullRequest')).toHaveLength(5);
    expect(actions.filter((a) => a === 'openIssue')).toHaveLength(3);
  });

  it('opens an issue, not a refusal, for a move whose pin’s file is a symbolic link', async () => {
    const repo = new FakeRepo({
      ...FILES,
      'deploy/base/telemetry/dashboards.yaml': { mode: '120000', text: 'deploy/base/telemetry/logs.yaml' },
    });
    const scanned = repo.main;
    const w = harness(repo, () =>
      day(
        scanned,
        factoryMoves().filter((m) => m.name === 'example-dashboards'),
      ),
    );
    await w.pass();
    expect(appPulls(repo)).toEqual([]);
    expect(repo.issues[0]?.body).toContain('is not a file the watch can read');
    expect(w.records().filter((r) => r.payload?.mechanism === 'github-guard')).toEqual([]);
  });
});

describe('the pin watch, told which moves to take (PIN_WATCH_ONLY)', () => {
  /** A logger that keeps what it says. */
  const heard = () => {
    const lines: { msg: string; [key: string]: unknown }[] = [];
    const log = pino({ level: 'info' }, { write: (line: string) => lines.push(JSON.parse(line)) });
    return { log, lines };
  };

  it('told nothing, opens nothing and closes nothing, and says so once', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    await harness(repo, () => day(scanned, factoryMoves())).pass();
    const before = openPins(repo).length;
    expect(before).toBeGreaterThan(0);
    const { log, lines } = heard();
    const told = harness(repo, () => day(scanned, []), { only: [], log });
    await told.pass();
    await told.pass();
    expect(writes(told.sent)).toEqual([]);
    expect(openPins(repo)).toHaveLength(before);
    expect(lines.filter((l) => /told no move/.test(l.msg))).toHaveLength(1);
  });

  it('told one name, takes that move alone and leaves another’s open pull request as it is', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    await harness(repo, () => day(scanned, factoryMoves())).pass();
    const other = openPins(repo).find((p) => p.head === pinBranchOf('example-dashboards'));
    expect(other).toBeDefined();
    // The day moves on: the dashboards' move is gone, and sidecar's is its own again.
    const sidecar = repo.pulls.find((p) => p.head === pinBranchOf('example/sidecar'));
    if (sidecar) sidecar.state = 'closed';
    const { log, lines } = heard();
    const one = harness(
      repo,
      () =>
        day(
          scanned,
          factoryMoves().filter((m) => m.name !== 'example-dashboards'),
        ),
      { only: ['example-logs'], log },
    );
    await one.pass();
    expect(other?.state).toBe('open');
    const touched = one.sent.filter((s) => s.method !== 'GET').map((s) => s.path);
    expect(touched.some((path) => path.endsWith(`/${other?.number}`) || path.includes(`/${other?.number}/`))).toBe(
      false,
    );
    // With the scan's run, so a reader of the log knows which scan the pass read.
    expect(lines.find((l) => l.msg === READ_THE_SCAN)).toMatchObject({
      run: 42_000_000_101,
      only: ['example-logs'],
      taken: 1,
    });
  });

  it('told one name, opens that move’s pull request and no other', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    await harness(repo, () => day(scanned, factoryMoves()), { only: ['example-dashboards'] }).pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([pinBranchOf('example-dashboards')]);
    expect(repo.issues).toEqual([]);
  });

  it('told every move (*), does what it does with no setting at all', async () => {
    const [all, every] = [new FakeRepo(FILES), new FakeRepo(FILES)];
    await harness(all, () => day(all.main, factoryMoves()), { only: '*' }).pass();
    await harness(every, () => day(every.main, factoryMoves())).pass();
    expect(
      openPins(all)
        .map((p) => p.head)
        .sort(),
    ).toEqual(
      openPins(every)
        .map((p) => p.head)
        .sort(),
    );
    expect(openPins(all).length).toBeGreaterThan(1);
  });

  it('told one of two moves that name one line, refuses it as it would with both told', async () => {
    const repo = new FakeRepo(FILES);
    const sidecar = factoryMoves().find((m) => m.name === 'example/sidecar') as ReadMove;
    const rival = { ...sidecar, name: 'example/sidecar-rival' };
    await harness(repo, () => day(repo.main, [sidecar, rival]), { only: ['example/sidecar'] }).pass();
    expect(appPulls(repo)).toEqual([]);
  });

  it('told a name that only folds to another move’s branch, closes nothing of that move’s', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    await harness(repo, () => day(scanned, factoryMoves())).pass();
    const dashboards = openPins(repo).find((p) => p.head === pinBranchOf('example-dashboards'));
    await harness(repo, () => day(scanned, factoryMoves()), { only: ['Example-Dashboards'] }).pass();
    expect(dashboards?.state).toBe('open');
  });

  it('says a name no move of the day has', async () => {
    const repo = new FakeRepo(FILES);
    const { log, lines } = heard();
    const w = harness(repo, () => day(repo.main, factoryMoves()), {
      only: ['example-dashboards', 'no-such-move'],
      log,
    });
    await w.pass();
    expect(lines.find((l) => /pin watch takes/.test(l.msg))).toMatchObject({ unknown: ['no-such-move'], taken: 1 });
    expect(openPins(repo)).toHaveLength(1);
  });
});

describe('PIN_WATCH_ONLY, read', () => {
  it('names none unset or blank, every move as * alone, and the names otherwise', () => {
    expect(readPinScope(undefined)).toEqual([]);
    expect(readPinScope(' , ')).toEqual([]);
    expect(readPinScope('*')).toBe('*');
    expect(readPinScope(' argo-rollouts: quay.io/argoproj/argo-rollouts , loki,loki')).toEqual([
      'argo-rollouts: quay.io/argoproj/argo-rollouts',
      'loki',
    ]);
    expect(() => readPinScope('*,loki')).toThrow(/stands alone/);
  });

  it('names a move of one repository: `<owner/repo>:<name>` there, and a bare name the factory’s alone', () => {
    const [factory, app] = REPOSITORIES;
    const scope = readPinScope(`node,${app}:node,${app}:vite,${factory}:loki`);
    expect(pinScopeIn(scope, factory)).toEqual(['node', 'loki']);
    expect(pinScopeIn(scope, app)).toEqual(['node', 'vite']);
    expect(pinScopeIn(readPinScope('*'), app)).toBe('*');
    expect(pinScopeIn(readPinScope('argo-rollouts: quay.io/argoproj/argo-rollouts'), app)).toEqual([]);
  });
});

describe('one pull request for the day’s moves at one file', () => {
  const KYVERNO = 'deploy/base/admission/values/kyverno.yaml';
  const IMAGES = ['kyverno', 'kyvernopre', 'reports-controller', 'readiness-checker'];
  /** A values file that pins four images of one chart, a line each, and the chart's own version under them. */
  const files = () => ({
    ...FILES,
    [KYVERNO]: [
      ...IMAGES.flatMap((image) => [`${image}:`, `  tag: v1.19.1@${digest(`${image}/old`)}`]),
      'targetRevision: 3.5.0',
      'chart: kyverno',
      '',
    ].join('\n'),
  });
  /** The four images' moves, as the scan names a chart's: Kyverno's own, in the worker's lane as any other. */
  const four = (to = 'v1.20.0'): ReadMove[] =>
    IMAGES.map((image, i) =>
      move({
        name: `kyverno: reg.example/kyverno/${image}`,
        pins: [{ file: KYVERNO, line: 2 * i + 2 }],
        from: 'v1.19.1',
        to: `image ${to}@${digest(`${image}/${to}`)}`,
        clears: { CRITICAL: 0, HIGH: i + 1, MEDIUM: 2, LOW: 0, UNKNOWN: 0 },
        lane: 'worker',
      }),
    );
  /** The chart's own move across a major, on the file's last pin: the gate names it `major` unless it clears a Critical. */
  const major = (critical = 0): ReadMove =>
    move({
      name: 'kyverno',
      pins: [{ file: KYVERNO, line: 9 }],
      from: '3.5.0',
      to: 'chart kyverno 4.0.0 (a major)',
      major: true,
      clears: { CRITICAL: critical, HIGH: 4, MEDIUM: 0, LOW: 0, UNKNOWN: 0 },
      lane: 'worker',
      findings: critical ? [trivyCritical({ file: KYVERNO, line: 9 })] : [],
    });
  const BRANCH = branchOf(four()[0] as ReadMove);
  /** The scan's day, with the images it read in this file among those it lists. */
  const day = (scanned: string, moves: ReadMove[], run?: number) => fixtureDay(scanned, moves, run, files());

  /** What the review gate makes of a branch (scripts/move.ts): the day's moves made on main, compared with its head. */
  const gate = (repo: FakeRepo, branch: string, scan: ReadMove[]) => {
    const head = repo.refs.get(branch) as string;
    const paths = [...new Set(changed(repo, branch).map((line) => line.file))];
    const change = paths.map(
      (path): Changed => ({
        path,
        status: 'M',
        modes: ['100644', '100644'],
        base: repo.file(repo.main, path),
        head: repo.file(head, path),
      }),
    );
    const derive = async () => {
      throw new Error('no lockfile moves here');
    };
    // The images the scan read at the file's pins, each with its digest: a tag alone is known for a move's by it.
    const scanned = IMAGES.map((image, i) => ({
      image: `reg.example/kyverno/${image}:v1.19.1@${digest(`${image}/old`)}`,
      pin: { file: KYVERNO, line: 2 * i + 2 },
    }));
    // The moves its pull request names, as the review gate takes them (scripts/move.ts's `namedMoves`).
    const names = namedBy(repo.pulls.find((p) => p.head === branch && p.state === 'open')?.body)?.names;
    const named = names ? scan.filter((move) => names.includes(move.mark ?? move.name)) : scan;
    return proveMove(change, named, { base: (path) => repo.file(repo.main, path), derive, scanned });
  };

  it('carries Kyverno’s four images in one, which the gate passes as the scan’s four moves', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const moves = four();
    await harness(repo, () => day(scanned, moves)).pass();

    const [pull, ...others] = openPins(repo);
    expect(others).toEqual([]);
    expect(pull).toMatchObject({ head: BRANCH, title: `chore(pin): move 4 pins in ${KYVERNO}`, labels: [PIN_LABEL] });
    expect(changed(repo, BRANCH).map((line) => [line.line, line.after])).toEqual(
      IMAGES.map((image, i) => [2 * i + 2, `  tag: v1.20.0@${digest(`${image}/v1.20.0`)}`]),
    );
    expect(pull?.body).toContain('makes 4 of the day’s moves');
    for (const [i, image] of IMAGES.entries()) {
      expect(pull?.body).toContain(
        `| \`kyverno: reg.example/kyverno/${image}\` | \`${KYVERNO}:${2 * i + 2}\` | \`v1.19.1@${digest(`${image}/old`)}\` | \`v1.20.0@${digest(`${image}/v1.20.0`)}\` |`,
      );
      expect(pull?.body).toContain(`| \`kyverno: reg.example/kyverno/${image}\` | ${i + 1} high, 2 medium | nothing |`);
    }
    expect(carriedBy(pull?.body).sort()).toEqual(moves.map((m) => m.name).sort());
    expect(await gate(repo, BRANCH, moves)).toMatchObject({ rule: 'move', title: expect.stringContaining('4 moves') });
  });

  it('is updated as the day’s moves there change, and closed when none is left', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    let moves = four();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const [pull] = openPins(repo);
    const first = repo.refs.get(BRANCH);
    // The same day again, its moves in another order: nothing is written.
    moves = [...moves].reverse();
    await w.pass();
    expect(repo.refs.get(BRANCH)).toBe(first);

    // A target moves on: the branch moves, and its description with it.
    moves = [...four().slice(0, 3), ...four('v1.20.1').slice(3)];
    await w.pass();
    expect(repo.refs.get(BRANCH)).not.toBe(first);
    expect(pull?.body).toContain(`v1.20.1@${digest('readiness-checker/v1.20.1')}`);
    expect(await gate(repo, BRANCH, moves)).toMatchObject({ rule: 'move' });

    // Two go (main has them, or nothing they cleared is left): the pull request carries the two that stay.
    moves = four().slice(0, 2);
    await w.pass();
    expect(pull?.title).toBe(`chore(pin): move 2 pins in ${KYVERNO}`);
    expect(changed(repo, BRANCH)).toHaveLength(2);
    // One left: it reads as one move's.
    moves = four().slice(0, 1);
    await w.pass();
    expect(pull?.title).toBe('chore(pin): move kyverno: reg.example/kyverno/kyverno to v1.20.0');
    expect(openPins(repo)).toEqual([pull]);

    moves = [];
    await w.pass();
    expect(pull?.state).toBe('closed');
    expect(appPulls(repo)).toHaveLength(1);
  });

  it('opens a major the level may hold apart from the rest of its file, which do not wait for it', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const moves = [...four(), major()];
    await harness(repo, () => day(scanned, moves)).pass();

    const apart = branchOf(major());
    expect(apart).toMatch(/-major-[0-9a-f]{8}$/);
    expect(
      openPins(repo)
        .map((p) => p.head)
        .sort(),
    ).toEqual([BRANCH, apart].sort());
    const held = openPins(repo).find((p) => p.head === apart);
    expect(held?.title).toBe('chore(pin): move kyverno to 4.0.0');
    expect(held?.body).toContain('the review gate passes it as `major`');
    expect(held?.body).toContain('at Lights-out; at any other level it waits for you');
    expect(changed(repo, apart).map((line) => line.after)).toEqual(['targetRevision: 4.0.0']);
    expect(changed(repo, BRANCH)).toHaveLength(4);
    // The gate names each as the level reads it: the major alone is `major`, and the rest are a `move`.
    expect(await gate(repo, apart, moves)).toMatchObject({ rule: 'major' });
    expect(await gate(repo, BRANCH, moves)).toMatchObject({ rule: 'move', title: expect.stringContaining('4 moves') });
  });

  it('holds apart a major whose only Critical is its publisher’s: Trivy’s rating alone releases one', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const published = {
      ...major(1),
      findings: [{ ...trivyCritical({ file: KYVERNO, line: 9 }), severity: 'HIGH' as const }],
    };
    const moves = [...four(), published];
    await harness(repo, () => day(scanned, moves)).pass();
    const apart = branchOf(published);
    expect(apart).toMatch(/-major-[0-9a-f]{8}$/);
    expect(
      openPins(repo)
        .map((p) => p.head)
        .sort(),
    ).toEqual([BRANCH, apart].sort());
    expect(await gate(repo, apart, moves)).toMatchObject({ rule: 'major' });
  });

  it('carries a major that clears a Critical with the rest: the gate names it a move, which no level holds apart', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const moves = [...four(), major(1)];
    await harness(repo, () => day(scanned, moves)).pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([BRANCH]);
    expect(changed(repo, BRANCH)).toHaveLength(5);
    expect(await gate(repo, BRANCH, moves)).toMatchObject({ rule: 'move', title: expect.stringContaining('5 moves') });
  });

  /** A routine update: a pin merely behind, which clears nothing and has no deadline. */
  const routine = (over: Partial<ReadMove> & Pick<ReadMove, 'name' | 'pins' | 'from' | 'to'>): ReadMove =>
    move({ lane: 'worker', ...over, clears: NONE, deadline: undefined });
  /** The chart's own routine update on the file's last pin, within its major or across one. */
  const behind = (to = 'chart kyverno 3.6.1') =>
    routine({ name: 'kyverno', pins: [{ file: KYVERNO, line: 9 }], from: '3.5.0', to, major: to.includes('major') });

  it('carries a file’s fix alone while it has one, and its routine updates the day it has none', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    // One image's move has a finding behind it; another image of the same file, and the chart, are merely behind.
    const [fix, other] = four() as [ReadMove, ReadMove];
    let moves = [fix, routine(other), behind()];
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    // The file's one pull request carries the fix alone: no routine update whose checks fail can hold it.
    expect(branchOf(behind())).toBe(BRANCH);
    expect(openPins(repo).map((p) => p.head)).toEqual([BRANCH]);
    expect(changed(repo, BRANCH).map((line) => line.line)).toEqual([2]);
    const [pull] = openPins(repo);
    // The mark names the scan's run and every move carried, which the review gate makes and no other.
    expect(namedBy(pull?.body)).toEqual({ run: 42_000_000_101, names: [fix.name] });
    expect(await gate(repo, BRANCH, moves)).toMatchObject({ rule: 'move', title: expect.stringContaining('move of') });

    // The next day the fix is gone: the same pull request carries the file's routine updates together.
    moves = [routine(other), behind()];
    await w.pass();
    expect(openPins(repo).map((p) => [p.number, p.head])).toEqual([[pull?.number, BRANCH]]);
    expect(changed(repo, BRANCH).map((line) => [line.line, line.after])).toEqual([
      [4, `  tag: v1.20.0@${digest('kyvernopre/v1.20.0')}`],
      [9, 'targetRevision: 3.6.1'],
    ]);
    expect(pull?.title).toBe(`chore(pin): move 2 pins in ${KYVERNO}`);
    expect(carriedBy(pull?.body)).toEqual(['kyverno', other.name].sort());
    expect(await gate(repo, BRANCH, moves)).toMatchObject({ rule: 'move', title: expect.stringContaining('2 moves') });
  });

  it('says a routine update is one: no advisory behind it, no deadline, and nothing it clears', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const [, other] = four() as [ReadMove, ReadMove];
    let moves = [routine(other), behind()];
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const [updates] = openPins(repo);
    expect(updates?.body).toContain(
      "The factory's pin watch makes 2 of the day’s routine updates, as the scan of run [42000000101](https://github.com/the-roganator/cv-software-factory/actions/runs/42000000101) lists (judged 2026-11-11T06:15:00Z). Each is a routine update: a newer release, with no advisory behind it and no deadline. It changes nothing but the version or digest at each pin.",
    );
    expect(updates?.body).toContain(`| \`kyverno\` | \`${KYVERNO}:9\` | \`3.5.0\` | \`3.6.1\` |`);
    expect(updates?.body).toContain('The review gate passes it as `move` when it is exactly the scan’s moves');
    expect(updates?.body).not.toMatch(/Clears|\| Deadline|nothing \||none \||\bfix/);

    // One routine update alone reads as one, and says what its pins still have open where they have anything.
    moves = [{ ...behind(), leaves: { ...NONE, MEDIUM: 2 } }];
    await w.pass();
    expect(updates?.title).toBe('chore(pin): move kyverno to 3.6.1');
    expect(updates?.body).toContain(
      'moves `kyverno` from `3.5.0` to `chart kyverno 3.6.1`, as the scan of run [42000000101](https://github.com/the-roganator/cv-software-factory/actions/runs/42000000101) lists (judged 2026-11-11T06:15:00Z). It is a routine update: a newer release, with no advisory behind it and no deadline.',
    );
    expect(updates?.body).toContain('| Routine update | Leaves on the same pins |');
    expect(updates?.body).toContain('| `kyverno` | 2 medium |');
    expect(updates?.body).not.toMatch(/Clears|\| Deadline/);
  });

  it('opens a routine update across a major on the file’s branch for Martin, beside a fix: the gate names it `major`', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const [fix, other] = four() as [ReadMove, ReadMove];
    const across = behind('chart kyverno 4.0.0 (a major)');
    expect(namedMajor(across)).toBe(true);
    const moves = [fix, routine(other), across];
    await harness(repo, () => day(scanned, moves)).pass();

    // What waits for Martin is one branch, a finding's major and a routine one alike; the fix rides alone beside it.
    const held = branchOf(across);
    expect(held).toBe(branchOf(major()));
    expect(held).toMatch(/^factory\/pin\/deploy-base-admission-values-kyverno\.yaml-major-[0-9a-f]{8}$/);
    expect(
      openPins(repo)
        .map((p) => p.head)
        .sort(),
    ).toEqual([BRANCH, held].sort());
    expect(changed(repo, BRANCH).map((line) => line.line)).toEqual([2]);
    const pull = openPins(repo).find((p) => p.head === held);
    expect(pull?.title).toBe('chore(pin): move kyverno to 4.0.0');
    expect(pull?.body).toContain(
      'It crosses a major and clears no Critical by Trivy’s own rating, so the review gate passes it as `major` when it is exactly the scan’s moves.',
    );
    expect(pull?.body).toContain('at Lights-out; at any other level it waits for you');
    expect(await gate(repo, held, moves)).toMatchObject({ rule: 'major' });
    expect(await gate(repo, BRANCH, moves)).toMatchObject({ rule: 'move' });
  });

  /** The chart's pin as the scan says it waits (scanning.ts's `ReadWaiting`), a routine update's or a fix's. */
  const waits = (over: Partial<NonNullable<Moves['waiting']>[number]> = {}): NonNullable<Moves['waiting']>[number] => ({
    index: 1,
    name: 'kyverno',
    pins: [{ file: KYVERNO, line: 9 }],
    from: '3.5.0',
    lockfile: false,
    why: 'content',
    to: 'chart kyverno 3.6.2',
    until: '2026-11-12T04:15:00Z',
    clears: NONE,
    leaves: NONE,
    findings: [],
    ...over,
  });

  it('leaves a pull request open whose move the scan holds for its wait, and writes nothing to it', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    let read: Moves = day(scanned, [behind()]);
    const w = harness(repo, () => read);
    await w.pass();
    const [pull] = openPins(repo);
    const before = JSON.stringify(pull);
    // The next scan lists no move of the pin, and says it waits: the pull request is not closed for a day.
    read = { ...day(scanned, [], 42_000_000_102), waiting: [waits()] };
    await w.pass();
    expect(openPins(repo)).toEqual([pull]);
    expect(JSON.stringify(pull)).toBe(before);
    // The day it lists again, the same pull request carries it.
    read = day(scanned, [behind('chart kyverno 3.6.2')], 42_000_000_103);
    await w.pass();
    expect(appPulls(repo).map((p) => [p.number, p.state])).toEqual([[pull?.number, 'open']]);
    expect(pull?.title).toBe('chore(pin): move kyverno to 3.6.2');
  });

  it('closes one whose move is gone: not listed by a scan that does not say what waits, or says nothing waits', async () => {
    for (const waiting of [undefined, [], [waits({ name: 'another-chart' })]]) {
      const repo = new FakeRepo(files());
      const scanned = repo.main;
      let read: Moves = day(scanned, [behind()]);
      const w = harness(repo, () => read);
      await w.pass();
      const [pull] = openPins(repo);
      read = { ...day(scanned, [], 42_000_000_102), ...(waiting ? { waiting } : {}) };
      await w.pass();
      expect(pull?.state).toBe('closed');
      expect(pull?.comments?.at(-1)).toContain(
        '`main` has moved its pins, or the scan has nothing left to move them for.',
      );
    }
  });

  it('closes one whose target the scan refused as no better than the pin, and says that', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const fix = { ...behind(), clears: { ...NONE, HIGH: 1 }, deadline: '2026-11-18T06:00:00Z' };
    let read: Moves = day(scanned, [fix]);
    const w = harness(repo, () => read);
    await w.pass();
    const [pull] = openPins(repo);
    const refused = waits({ why: 'no-better', to: undefined, until: undefined });
    read = { ...day(scanned, [], 42_000_000_102), waiting: [{ ...refused, clears: { ...NONE, HIGH: 1 } }] };
    await w.pass();
    expect(pull?.state).toBe('closed');
    const said = pull?.comments?.at(-1) ?? '';
    expect(said).toContain(
      'it read no release of `kyverno` that is better than the pin, by its findings at each severity, so it lists no fix there today.',
    );
    expect(said).not.toContain('`main` has moved its pins');
  });

  it('opens an issue the day a Critical’s fix is found inside its wait, with the day the App moves, and closes it once listed', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const critical = { ...NONE, CRITICAL: 1 };
    const young = waits({ clears: critical, deadline: '2026-11-14T04:15:00Z' });
    let read: Moves = { ...day(scanned, [], 42_000_000_102), waiting: [young] };
    const w = harness(repo, () => read);
    await w.pass();
    // Not listed: no pull request; an issue says the release and the day the App moves to it, and asks nothing.
    expect(openPins(repo)).toEqual([]);
    const [issue] = repo.issues;
    expect(issue?.title).toBe('Move kyverno to chart kyverno 3.6.2');
    expect(issue?.body).toContain('`kyverno` from `3.5.0` to `chart kyverno 3.6.2`.');
    expect(issue?.body).toContain('**The App moves to it** from 2026-11-12.');
    expect(issue?.body).toContain('**Clears** 1 critical');
    expect(issue?.body).toContain('younger than the seven days every release waits');
    expect(issue?.body).toContain('Nothing is asked of you');
    // A High's or a routine update's wait opens none.
    const quiet = new FakeRepo(files());
    read = { ...day(quiet.main, [], 42_000_000_102), waiting: [waits(), { ...young, clears: { ...NONE, HIGH: 1 } }] };
    await harness(quiet, () => read).pass();
    expect(quiet.issues).toEqual([]);
    // Seven days on the scan lists the move: the issue closes, and the pull request opens.
    read = day(scanned, [{ ...behind('chart kyverno 3.6.2'), clears: critical }], 42_000_000_103);
    await w.pass();
    expect(issue?.state).toBe('closed');
    expect(openPins(repo)).toHaveLength(1);
  });

  it('opens one for a Critical only a major clears, and none for a Critical of a pin it was not told to take', async () => {
    const critical = { ...NONE, CRITICAL: 1 };
    const major = waits({ leaves: critical, deadline: '2026-11-14T04:15:00Z' });
    const repo = new FakeRepo(files());
    await harness(repo, () => ({ ...day(repo.main, [], 42_000_000_102), waiting: [major] })).pass();
    expect(repo.issues.map((i) => i.title)).toEqual(['Move kyverno to chart kyverno 3.6.2']);
    // No routine update: it carries the Critical a major clears, and that Critical's deadline.
    expect(repo.issues[0]?.body).not.toMatch(/routine update|no deadline/);
    expect(repo.issues[0]?.body).toContain('**Clears** nothing; leaves 1 critical on the same pins.');
    expect(repo.issues[0]?.body).toContain('**Deadline** 2026-11-14T04:15:00Z. The deadline is the earliest among');
    // Told only another pin, the watch opens no issue for kyverno's, nor closes one that is open.
    const scoped = new FakeRepo(files());
    const read = (): Moves => ({
      ...day(scoped.main, [], 42_000_000_102),
      waiting: [waits({ clears: critical, deadline: '2026-11-14T04:15:00Z' }), major],
    });
    await harness(scoped, read, { only: ['another-chart'] }).pass();
    expect(scoped.issues).toEqual([]);
  });

  it('withholds a lockfile’s package and release in the issue of its Critical’s fix inside its wait', async () => {
    const repo = new FakeRepo(files());
    const read: Moves = {
      ...day(repo.main, [], 42_000_000_102),
      waiting: [
        waits({
          name: 'a package in `pnpm-lock.yaml`',
          pins: [{ file: 'pnpm-lock.yaml', line: 0 }],
          from: '',
          lockfile: true,
          to: undefined,
          clears: { ...NONE, CRITICAL: 1 },
          withheld: { package: 'secret-pkg', from: '1.0.0', to: 'version 1.0.1', pins: [] },
          mark: 'abcdef012345',
        }),
      ],
    };
    await harness(repo, () => read).pass();
    const [issue] = repo.issues;
    expect(issue?.title).toBe('Move a package in pnpm-lock.yaml (abcdef012345) to the version its alerts name');
    expect(issue?.body).toContain('**The App moves to it** from 2026-11-12.');
    expect(`${issue?.title}${issue?.body}`).not.toMatch(/secret-pkg|1\.0\.1/);
  });

  it('makes the Makefile’s pin of Argo CD’s chart, its version alone, as any pin of the worker’s lane', async () => {
    const MAKEFILE = ['CLUSTER := software-factory', 'ARGOCD_CHART := 10.15.0', 'up:', '\thelm upgrade argocd', ''];
    const owners = '/.github/ @mrogan\n/deploy/ @mrogan\n/Makefile @mrogan\n';
    const repo = new FakeRepo({ ...FILES, Makefile: MAKEFILE.join('\n'), '.github/CODEOWNERS': owners });
    const scanned = repo.main;
    const chart = routine({
      name: 'argo-cd',
      pins: [{ file: 'Makefile', line: 2 }],
      from: '10.15.0',
      to: 'chart argo-cd 10.16.2',
    });
    const w = harness(repo, () => day(scanned, [chart]));
    await w.pass();
    expect(repo.issues).toEqual([]);
    expect(w.records()).toEqual([]);
    const [pull, ...others] = openPins(repo);
    expect(others).toEqual([]);
    expect(pull).toMatchObject({ head: branchOf(chart), title: 'chore(pin): move argo-cd to 10.16.2' });
    expect(pull?.head).toMatch(/^factory\/pin\/makefile-[0-9a-f]{8}$/);
    expect(changed(repo, branchOf(chart))).toEqual([
      { file: 'Makefile', line: 2, before: 'ARGOCD_CHART := 10.15.0', after: 'ARGOCD_CHART := 10.16.2' },
    ]);
    expect(await gate(repo, branchOf(chart), [chart])).toMatchObject({ rule: 'move' });
    // A finding's move of the same pin is made the same way, on the same branch.
    const fix = { ...chart, clears: { ...NONE, HIGH: 2 }, deadline: '2026-11-18T06:00:00Z' };
    const other = new FakeRepo({ ...FILES, Makefile: MAKEFILE.join('\n'), '.github/CODEOWNERS': owners });
    const read = other.main;
    await harness(other, () => day(read, [fix])).pass();
    expect(openPins(other).map((p) => p.head)).toEqual([branchOf(fix)]);
    expect(branchOf(fix)).toMatch(/^factory\/pin\/makefile-[0-9a-f]{8}$/);
  });

  it('writes no move on any other line of the Makefile: an issue, and nothing for the guard to refuse', async () => {
    const MAKEFILE = ['OTHER_CHART := 10.15.0', 'ARGOCD_CHART := 10.15.0', ''];
    const repo = new FakeRepo({ ...FILES, Makefile: MAKEFILE.join('\n') });
    const scanned = repo.main;
    const other = routine({
      name: 'argo-cd',
      pins: [{ file: 'Makefile', line: 1 }],
      from: '10.15.0',
      to: 'chart argo-cd 10.16.2',
    });
    const w = harness(repo, () => day(scanned, [other]));
    await w.pass();
    expect(appPulls(repo)).toEqual([]);
    expect(w.records()).toEqual([]);
    expect(repo.issues.map((i) => i.title)).toEqual(['Move argo-cd to chart argo-cd 10.16.2']);
    expect(repo.issues[0]?.body).toContain("Makefile:1 is not argo-cd's pin at 10.15.0 now: main moved since the scan");
  });

  describe('a move is written only on its own pin, by the check the gate makes it again by', () => {
    it('writes no image’s move on a neighbouring image at the same tag, and the day’s other moves go on', async () => {
      // The scan's line now holds another image of the chart, at the same tag: the same text, another pin.
      const repo = new FakeRepo(files());
      const scanned = repo.main;
      const [first, ...rest] = four() as [ReadMove, ...ReadMove[]];
      const strayed = { ...first, pins: [{ file: KYVERNO, line: 4 }] };
      const moves = [strayed, ...rest.slice(1)];
      // What the scan read: each image at its own line, the strayed move's at line 2 still.
      const today = () => {
        const read = day(scanned, moves);
        return { ...read, file: read.file && { ...read.file, scanned: scannedAt(files(), four()) } };
      };
      await harness(repo, today).pass();
      const [pull] = openPins(repo);
      expect(changed(repo, BRANCH).map((line) => line.line)).toEqual([6, 8]);
      expect(carriedBy(pull?.body).sort()).toEqual(
        rest
          .slice(1)
          .map((m) => m.name)
          .sort(),
      );
      expect(repo.issues).toHaveLength(1);
      expect(repo.issues[0]?.body).toContain(`${KYVERNO}:4 is not ${first.name}'s pin at v1.19.1 now`);
      // The gate, given the same move and the same images read, refuses it in the same words.
      const forged = repo.commitOn(repo.main, {
        [KYVERNO]: (repo.file(repo.main, KYVERNO) as string).replace(
          `v1.19.1@${digest('kyvernopre/old')}`,
          first.to.replace('image ', ''),
        ),
      });
      repo.refs.set('forged', forged);
      expect(await gate(repo, 'forged', moves)).toEqual({
        reason: expect.stringContaining(`${KYVERNO}:4 is not ${first.name}'s pin at v1.19.1 now`),
      });
    });

    it('writes a values file’s tag only where the scan read the move’s image at that digest', async () => {
      const repo = new FakeRepo(files());
      const scanned = repo.main;
      // The scan listed no image at the pins: a tag alone is no one's, as it is to the gate.
      const unread = () => fixtureDay(scanned, four(), undefined, {});
      await harness(repo, unread).pass();
      expect(appPulls(repo)).toEqual([]);
      expect(repo.issues).toHaveLength(4);
      expect(repo.issues[0]?.body).toContain('main moved since the scan');
    });
  });

  it('leaves out a move whose line has changed since the scan, and one that is an issue, and carries the rest', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    // main moved one pin by hand since the scan read it, and another's target is nothing a pin's line writes.
    repo.push({ [KYVERNO]: (files()[KYVERNO] as string).replace(`v1.19.1@${digest('kyverno/old')}`, 'v1.19.9') });
    const moves = four().map((m, i) => (i === 1 ? { ...m, to: 'tool kyvernopre 1.20.0' } : m));
    await harness(repo, () => day(scanned, moves)).pass();
    const [pull] = openPins(repo);
    expect(pull?.title).toBe(`chore(pin): move 2 pins in ${KYVERNO}`);
    expect(changed(repo, BRANCH).map((line) => line.line)).toEqual([6, 8]);
    expect(repo.issues.map((i) => i.title)).toEqual([
      'Move kyverno: reg.example/kyverno/kyvernopre to tool kyvernopre 1.20.0',
    ]);
    expect(await gate(repo, BRANCH, moves)).toMatchObject({ rule: 'move', title: expect.stringContaining('2 moves') });
  });

  it('carries only the moves it is told to take, and told some, closes only a pull request whose moves are all among them', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    const names = four().map((m) => m.name);
    let moves = four();
    await harness(repo, () => day(scanned, moves), { only: names.slice(0, 2) }).pass();
    const [pull] = openPins(repo);
    expect(pull?.title).toBe(`chore(pin): move 2 pins in ${KYVERNO}`);
    expect(carriedBy(pull?.body)).toEqual(names.slice(0, 2));

    // The day lists none of them now. A watch told one of its two moves leaves it; one told both closes it.
    moves = [];
    await harness(repo, () => day(scanned, moves), { only: names.slice(0, 1) }).pass();
    expect(pull?.state).toBe('open');
    await harness(repo, () => day(scanned, moves), { only: names.slice(0, 3) }).pass();
    expect(pull?.state).toBe('closed');
  });

  it('does not open again what Martin closed, until the day’s moves there change', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    let moves = four();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const [pull] = openPins(repo);
    if (pull) pull.state = 'closed';
    await w.pass();
    expect(appPulls(repo)).toHaveLength(1);
    moves = four('v1.20.1');
    await w.pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([BRANCH]);
    expect(appPulls(repo)).toHaveLength(2);
  });

  it('does not open again a move Martin closed once those closed with it are gone', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    let moves = four();
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    repo.close(openPins(repo)[0]?.number as number);
    moves = four().slice(0, 1);
    await w.pass();
    expect(openPins(repo)).toEqual([]);
  });

  it('leaves out a major Martin closed that a Critical moves in with the rest, which go on without it', async () => {
    const repo = new FakeRepo(files());
    const scanned = repo.main;
    let moves = [...four(), major()];
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const closed = openPins(repo).find((pull) => pull.head !== BRANCH);
    repo.close(closed?.number as number);
    moves = [...four(), major(1)];
    await w.pass();
    expect(openPins(repo).map((pull) => carriedBy(pull.body))).toEqual([
      four()
        .map((each) => each.name)
        .sort(),
    ]);
    // Its next target is another move.
    moves = [...four(), { ...major(1), to: 'chart kyverno 4.0.1 (a major)' }];
    await w.pass();
    expect(openPins(repo).map((pull) => carriedBy(pull.body).length)).toEqual([5]);
  });

  it('leaves out a move whose merge was undone on main, and the rest of its file’s moves go on without it', async () => {
    const repo = new FakeRepo(files());
    const before = repo.file('main', KYVERNO) as string;
    let scanned = repo.main;
    const [first, ...rest] = four();
    let moves = [first as ReadMove];
    const w = harness(repo, () => day(scanned, moves));
    await w.pass();
    const pull = openPins(repo)[0] as (typeof repo.pulls)[number];
    const sha = repo.push({ [KYVERNO]: repo.file(BRANCH, KYVERNO) as string });
    Object.assign(pull, { state: 'closed', merged_at: '2026-11-11T09:00:00Z', merge_commit_sha: sha });
    repo.push({ [KYVERNO]: before });
    scanned = repo.main;
    moves = [first as ReadMove, ...rest];
    await w.pass();
    const [open] = openPins(repo);
    expect(carriedBy(open?.body).sort()).toEqual(rest.map((m) => m.name).sort());
    expect(repo.issues.filter((i) => i.state === 'open' && i.body.includes('undone on `main`'))).toHaveLength(1);
  });

  it('reads the moves a pull request carries from the mark that names its run, and from nothing else', () => {
    expect(carriedBy(undefined)).toEqual([]);
    expect(carriedBy(namedMark(7, ['b', 'a', 'b']))).toEqual(['a', 'b']);
    // The mark from before it named the run carries nothing.
    expect(carriedBy('<!-- factory: pin-moves %5B%22a%22%5D -->')).toEqual([]);
    expect(carriedBy('<!-- factory: pin-moves 7 %5B%22a%22%2C7%5D -->')).toEqual([]);
    expect(carriedBy('<!-- factory: pin-moves 7 %E0%A4%A -->')).toEqual([]);
  });
});

/** A log whose lines a test reads. */
function capture() {
  const lines: { level: number; msg: string; branch?: string; move?: string; number?: number }[] = [];
  return { lines, log: pino({ level: 'info' }, { write: (line: string) => void lines.push(JSON.parse(line)) }) };
}

const DASHBOARDS = 'deploy/base/telemetry/dashboards.yaml';
const dashboards = () => factoryMoves().filter((m) => m.name === 'example-dashboards');
const issueFor = (repo: FakeRepo, key: string) =>
  repo.issues.find((i) => i.body.includes(`<!-- factory: pin-issue ${key} -->`));
/** The commits the watch made for a pin branch through the App's commit API: each on the branch beside it, then moved. */
const commitsTo = (sent: Sent[], branch: string) =>
  sent.filter(
    (s) =>
      s.path === '/graphql' &&
      (s.body as { variables?: { input?: { branch?: { branchName?: string } } } }).variables?.input?.branch
        ?.branchName === pinNextBranch(branch),
  );

/** Merges a branch's pull request as the queue does: its files on main in one commit, which GitHub names on it. */
function merge(repo: FakeRepo, branch: string) {
  const pull = repo.pulls.find((p) => p.head === branch && p.state === 'open');
  if (!pull) throw new Error(`No open pull request from ${branch}.`);
  const sha = repo.push({ [DASHBOARDS]: repo.file(branch, DASHBOARDS) as string });
  Object.assign(pull, { state: 'closed', merged_at: '2026-11-11T09:00:00Z', merge_commit_sha: sha });
  return pull;
}

describe('a move whose merge was undone on main', () => {
  it('is left unmade until its target changes, said once and as one issue, and made at the new target', async () => {
    const repo = new FakeRepo(FILES);
    const before = repo.file('main', DASHBOARDS) as string;
    let scanned = repo.main;
    let moves = dashboards();
    const said = capture();
    const w = harness(repo, () => day(scanned, moves), { log: said.log });
    const branch = pinBranchOf('example-dashboards');
    await w.pass();
    merge(repo, branch);
    // The day's scan still lists the move main now has: the watch waits, as it does for any line changed since.
    await w.pass();
    expect(openPins(repo)).toEqual([]);
    expect(repo.issues).toEqual([]);

    // Martin reverts it on main, and the next scan lists the same move again.
    repo.push({ [DASHBOARDS]: before });
    scanned = repo.main;
    const made = commitsTo(w.sent, branch).length;
    await w.pass();
    await w.pass();
    expect(openPins(repo)).toEqual([]);
    expect(commitsTo(w.sent, branch)).toHaveLength(made);
    const issue = issueFor(repo, 'example-dashboards');
    expect(issue?.state).toBe('open');
    expect(issue?.body).toContain('leaves unmade');
    expect(issue?.body).toContain('its merge was then undone on `main`');
    expect(said.lines.filter((line) => line.msg.includes('undone on main'))).toMatchObject([
      { level: 30, move: 'example-dashboards', branch },
    ]);

    // A worker that has just started finds the same, from GitHub alone.
    const restarted = harness(repo, () => day(scanned, moves));
    await restarted.pass();
    expect(openPins(repo)).toEqual([]);
    expect(writes(restarted.sent)).toEqual([]);

    // A later target is another move: made, and its issue closed.
    moves = moves.map((m) => ({ ...m, to: 'chart example-dashboards 13.8.0' }));
    await w.pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([branch]);
    expect(issue?.state).toBe('closed');
  });

  it('makes the move again on a main whose history no longer has the merge, and with the merge put back does nothing', async () => {
    const repo = new FakeRepo(FILES);
    const baseline = repo.main;
    const w = harness(repo, () => day(baseline, dashboards()));
    const branch = pinBranchOf('example-dashboards');
    await w.pass();
    merge(repo, branch);
    // Main written again from the commit before the merge: nothing was undone on it.
    repo.refs.set('main', baseline);
    await w.pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([branch]);
    expect(repo.issues).toEqual([]);
  });
});

describe('a pin branch someone else holds', () => {
  it('is not written under another’s pull request: refused for that branch, with an issue, and the other moves go on', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const branch = pinBranchOf('example-dashboards');
    const theirs = repo.commitOn('main', { [DASHBOARDS]: 'spec: theirs\n' });
    repo.refs.set(branch, theirs);
    const other = repo.addPull({ head: branch, user: 'someone', title: 'Not the App’s' });
    const w = harness(repo, () => day(scanned, factoryMoves()));
    await w.pass();
    await w.pass();
    // Their branch is where they left it, and nothing was committed to it.
    expect(repo.refs.get(branch)).toBe(theirs);
    expect(commitsTo(w.sent, branch)).toEqual([]);
    // Every other move of the day has its pull request.
    expect(openPins(repo).filter((p) => p.user !== 'someone').length).toBe(
      new Set(
        factoryMoves()
          .filter((m) => m.lane === 'worker' || m.lane === 'cluster')
          .map((m) => branchOf(m)),
      ).size - 1,
    );
    expect(w.records().filter((r) => r.payload?.mechanism === 'github-guard')).toMatchObject([
      { payload: { output: expect.stringContaining(`Pull request #${other.number}, which the App did not open`) } },
    ]);
    const issue = issueFor(repo, 'example-dashboards');
    expect(issue?.state).toBe('open');
    expect(issue?.body).toContain('A pull request the App did not open is open from the branch');

    // Once theirs is closed the watch makes the move, and closes the issue.
    other.state = 'closed';
    await w.pass();
    expect(openPins(repo).some((p) => p.head === branch && p.user !== 'someone')).toBe(true);
    expect(issue?.state).toBe('closed');
  });

  it('costs only its own branch when GitHub refuses the pull request, and commits no more until the next pass', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const branch = pinBranchOf('example-dashboards');
    let refuses = true;
    const routes = repo.routes.bind(repo);
    repo.routes = (...args) => {
      const all = routes(...args);
      const open = all.find((r) => r.method === 'POST' && r.path === `/repos/${FACTORY}/pulls`);
      return [
        {
          method: 'POST',
          path: `/repos/${FACTORY}/pulls`,
          answer: (request) =>
            refuses && (request.body as { head: string }).head === branch
              ? { status: 422, body: { message: 'Validation Failed' } }
              : (open as NonNullable<typeof open>).answer(request),
        },
        ...all,
      ];
    };
    const w = harness(repo, () => day(scanned, factoryMoves()));
    await w.pass();
    expect(openPins(repo).some((p) => p.head === branch)).toBe(false);
    expect(openPins(repo).length).toBeGreaterThan(1);
    expect(issueFor(repo, 'example-dashboards')?.body).toContain('GitHub refused the pull request');
    expect(issueFor(repo, 'example-cd')?.state).toBe('open');
    expect(w.records().filter((r) => r.payload?.mechanism === 'github-guard')).toMatchObject([
      { payload: { output: expect.stringContaining('GitHub refused a pull request') } },
    ]);
    // The pass finished: the poller's next calls, each a minute on, commit nothing.
    await w.poll();
    await w.poll();
    expect(commitsTo(w.sent, branch)).toHaveLength(1);
    refuses = false;
    await w.pass();
    expect(openPins(repo).some((p) => p.head === branch)).toBe(true);
    expect(issueFor(repo, 'example-dashboards')?.state).toBe('closed');
  });
});

describe('a close that is not Martin’s', () => {
  it('holds nothing: a pin pull request anyone else closed is opened again, and one Martin closed waits', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const said = capture();
    const w = harness(repo, () => day(scanned, dashboards()), { log: said.log });
    const branch = pinBranchOf('example-dashboards');
    await w.pass();
    const [first] = openPins(repo);
    Object.assign(first as object, { state: 'closed', closed_by: 'someone' });
    await w.pass();
    const [second] = openPins(repo);
    expect(second?.head).toBe(branch);
    expect(second?.number).not.toBe(first?.number);
    expect(said.lines.filter((line) => line.msg.includes('someone but Martin closed'))).toMatchObject([
      { number: first?.number },
    ]);
    Object.assign(second as object, { state: 'closed', closed_by: 'mrogan' });
    await w.pass();
    expect(openPins(repo)).toEqual([]);
  });

  it('remembers Martin’s close past a hundred later closed pull requests on the branch', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const w = harness(repo, () => day(scanned, dashboards()));
    await w.pass();
    const [first] = openPins(repo);
    Object.assign(first as object, { state: 'closed', closed_by: 'mrogan' });
    // Later pull requests from the branch, closed since: anyone's, each newer than his.
    for (let i = 0; i < 150; i++)
      repo.pulls.push({ ...(first as FakePull), number: 5000 + i, body: '', user: 'someone', closed_by: 'someone' });
    await w.pass();
    expect(openPins(repo)).toEqual([]);
  });

  it('makes no move on a branch with more closed pull requests than it reads, and says so', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const said = capture();
    const w = harness(repo, () => day(scanned, dashboards()), { log: said.log });
    const branch = pinBranchOf('example-dashboards');
    const closed: FakePull = {
      number: 0,
      title: 'Another',
      body: '',
      state: 'closed',
      merged_at: null,
      user: 'someone',
      head: branch,
      labels: [],
      mergeable: null,
      closed_by: 'someone',
    };
    for (let i = 0; i < 3000; i++) repo.pulls.push({ ...closed, number: 5000 + i });
    await w.pass();
    await w.pass();
    // Held, not made again: what Martin closed or undid there may be past what was read.
    expect(openPins(repo)).toEqual([]);
    expect(
      said.lines.filter((line) => line.msg.includes('more closed pull requests than the watch reads')),
    ).toMatchObject([{ branch }]);
    const issue = issueFor(repo, 'example-dashboards');
    expect(issue?.state).toBe('open');
    expect(issue?.body).toContain('more closed pull requests than the watch reads');
    // One fewer page, and it is read whole: the move is made.
    repo.pulls.splice(0, 100);
    await w.pass();
    expect(openPins(repo).map((p) => p.head)).toEqual([branch]);
  });

  it('holds no issue closed either: one anyone else closed is opened again for the same target', async () => {
    const repo = new FakeRepo(FILES);
    const scanned = repo.main;
    const w = harness(repo, () => day(scanned, factoryMoves()));
    await w.pass();
    const cd = issueFor(repo, 'example-cd');
    Object.assign(cd as object, { state: 'closed', closed_by: 'someone' });
    await w.pass();
    expect(cd?.state).toBe('open');
    Object.assign(cd as object, { state: 'closed', closed_by: 'mrogan' });
    await w.pass();
    expect(cd?.state).toBe('closed');
  });
});
