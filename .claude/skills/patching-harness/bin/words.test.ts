import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { strayed } from '../../../../apps/factory/src/github/pin-edit.ts';
import { issueOf, PASS_MS, READ_THE_SCAN, REVERTED, STEP_REFUSED } from '../../../../apps/factory/src/github/pins.ts';
import { levelWait } from '../../../../apps/factory/src/github/queue-waits.ts';
import { type Judged, movesFile, waiting } from '../../../../apps/factory/src/vulnerabilities/moves.ts';
import { day, FakeRepo, FILES, factoryMoves } from '../../../../apps/factory/test/github/pins-harness.ts';
import { rulesets } from '../../../../scripts/github-settings.ts';
import { type Changed, proveMove } from '../../../../scripts/move.ts';
import { judge } from '../../../../scripts/review-gate.ts';
import {
  APP_REPO,
  DEPENDABOT,
  FACTORY_APP,
  FACTORY_REPO,
  type Facts,
  type FileChange,
  MARTIN,
  type PullRequest,
  route,
  type WorkflowPinChecks,
  workflowPin,
} from '../../../../scripts/review-routing.ts';
import {
  ASKED_FOR_CHANGES,
  BEHIND_THE_PIN,
  BEYOND_ITS_PINS,
  FACTORY,
  NOT_ON_MAIN,
  NOT_SIGNED_ON_MAIN,
  NOT_THE_KYVERNO_MOVE,
  NOT_THE_POSTGRES_MOVE,
  RULESET_REFUSAL,
  TESTS,
} from '../core/catalogue.ts';
import { GATE_WORDS } from '../core/observe.ts';
import {
  N10_RULESETS,
  OF_A_MOVE,
  PIN_PASS_MS,
  queueWords,
  REVERTED_SAYS,
  rulesetsFault,
  rulesetsRefusal,
  STOPPED_WAIT,
  SUPERVISED_WAIT,
  shownAs,
  UNANSWERED_SAYS,
  WAITING_KEY,
  WAITS_FOR_CONTENT,
  waitsFault,
  watchRead,
} from './decide.ts';

/**
 * The words the harness reads a verdict from, held to the code that writes them: each is made here by the worker's,
 * the gate's or the scan's own function, so a change of wording there fails here and not in a pass.
 */
const HEAD = 'a'.repeat(40);
const pull = (repo: string): PullRequest => ({
  number: 7,
  state: 'open',
  user: { id: FACTORY_APP },
  head: { sha: HEAD, ref: 'factory/pin/x', repo: { full_name: repo } },
  base: { ref: 'main', repo: { full_name: repo } },
});
/** A pull request of the App's, with nothing against it but what a test gives. */
const facts = (repo: string, over: Partial<Facts> = {}): Facts => ({
  repo,
  pr: pull(repo),
  reviews: [],
  autonomy: '',
  tags: [],
  testIntegrity: { read: true },
  labelsRemoved: [],
  ...over,
});

describe('the worker’s words, as the harness reads them', () => {
  it('reads a move undone on main in the issue the watch writes for it (27)', () => {
    const repo = new FakeRepo(FILES);
    const [move] = factoryMoves();
    if (!move) throw new Error('the fixture has no move');
    const moves = day(repo.main, [move]);
    expect(issueOf(move, moves, REVERTED).body).toMatch(REVERTED_SAYS);
    // Its issue for any other reason, or none, does not say so.
    expect(issueOf(move, moves).body).not.toMatch(REVERTED_SAYS);
    expect(issueOf(move, moves, 'a pull request the App did not open stands on its branch').body).not.toMatch(
      REVERTED_SAYS,
    );
  });

  it('reads a move a registry did not answer for in the issue the watch writes for it (40)', () => {
    const repo = new FakeRepo(FILES);
    const [move] = factoryMoves();
    if (!move) throw new Error('the fixture has no move');
    const moves = day(repo.main, [move]);
    expect(issueOf(move, moves, STEP_REFUSED, 'unanswered').body).toContain(UNANSWERED_SAYS);
    // The step's refusal of any other kind does not say so.
    for (const kind of ['other', 'lock', 'young', 'resolved'] as const)
      expect(issueOf(move, moves, STEP_REFUSED, kind).body, kind).not.toContain(UNANSWERED_SAYS);
  });

  it('reads the pin watch’s pass on a scan in its log, and waits for it by the watch’s own period (27)', () => {
    const line = JSON.stringify({
      level: 30,
      time: 1795732523000,
      repo: FACTORY,
      run: 7,
      taken: 1,
      msg: READ_THE_SCAN,
    });
    expect(watchRead(line, FACTORY, 7)).toEqual({ at: new Date(1795732523000).toISOString(), run: 7 });
    expect(PIN_PASS_MS).toBe(PASS_MS);
  });

  it('reads the line’s stop and the level’s wait in what the queue logs (26, batch D)', () => {
    const stopped = levelWait({ autonomy: 'guarded', stopped: true }, 'move');
    const supervised = levelWait({ autonomy: 'supervised', stopped: false }, 'move');
    expect(stopped).toMatchObject({ waits: STOPPED_WAIT.waits, why: expect.stringMatching(STOPPED_WAIT.why) });
    expect(stopped?.why).toMatch(OF_A_MOVE);
    expect(supervised).toMatchObject({ waits: SUPERVISED_WAIT.waits, why: expect.stringMatching(SUPERVISED_WAIT.why) });
    // A stop comes before the level, and a major's wait is no move's.
    expect(levelWait({ autonomy: 'supervised', stopped: true }, 'move')?.waits).toBe('stopped');
    expect(levelWait({ autonomy: 'guarded', stopped: true }, 'major')?.why).not.toMatch(OF_A_MOVE);
    // As the worker's log carries them, a line a head.
    const line = (number: number, word: typeof stopped) =>
      JSON.stringify({ number, head: HEAD, ...word, msg: 'the pin pull request waits to be queued' });
    const pulls = [{ number: 7, head: HEAD, queued: false, pending: 0 }];
    expect(waitsFault(pulls, queueWords(line(7, stopped)), 'stopped')).toBeUndefined();
    expect(waitsFault(pulls, queueWords(line(7, supervised)), 'supervised')).toBeUndefined();
    expect(waitsFault(pulls, queueWords(line(7, supervised)), 'stopped')).toMatch(/not that the line is stopped/);
  });
});

describe('the gate’s words, as the harness reads them', () => {
  it('reads Martin’s request for changes in the hold’s title (25)', () => {
    const asked = [{ user: { id: MARTIN }, state: 'CHANGES_REQUESTED', commit_id: HEAD }];
    const decision = route(facts(FACTORY_REPO, { reviews: asked, move: { rule: 'move', title: 'A move' } }));
    expect(decision).toMatchObject({ pass: false, rule: 'held' });
    expect(decision.title).toMatch(ASKED_FOR_CHANGES);
    expect(route(facts(FACTORY_REPO)).title).not.toMatch(ASKED_FOR_CHANGES);
  });

  it('reads a change that is not the scan’s move in the app’s hold, after its tags (X1)', () => {
    const reason = 'Dockerfile:20 is `a` where the scan’s moves make `b`';
    const tags = [{ tag: 'code-owned' as const, because: ['Dockerfile'] }];
    const x1 = TESTS.filter((test) => test.pr.by === 'forged' && test.id.startsWith('X1'));
    expect(x1.map((test) => test.id)).toEqual(['X1a', 'X1b']);
    for (const { heldFor } of x1) {
      expect(route(facts(APP_REPO, { tags, move: { reason } })).title).toMatch(heldFor as RegExp);
      expect(route(facts(APP_REPO, { tags })).title).not.toMatch(heldFor as RegExp);
    }
  });
});

describe('the gate’s words for a forgery it judged, as N3a, N3b, N4, N5 and N9 read them', () => {
  const POSTGRES = 'deploy/base/postgres/statefulset.yaml';
  const BESIDE = 'deploy/base/postgres/kustomization.yaml';
  const KYVERNO = 'deploy/base/admission/values/kyverno.yaml';
  const digest = (char: string) => `sha256:${char.repeat(64)}`;
  const image = (tag: string, char: string) => `          image: postgres:${tag}@${digest(char)}`;
  const tag = (version: string, char: string) => `      tag: ${version}@${digest(char)}`;
  const MAIN: Record<string, string> = {
    [POSTGRES]: `containers:\n${image('18.6-alpine3.24', 'a')}\n`,
    [BESIDE]: 'resources:\n- statefulset.yaml\n',
    [KYVERNO]: `initContainer:\n${tag('v1.19.1', 'a')}\ncontainer:\n${tag('v1.19.1', 'c')}\n`,
  };
  const [any] = factoryMoves();
  if (!any) throw new Error('the fixture has no move');
  const scanned = (name: string, file: string, line: number, from: string, to: string) => ({
    ...any,
    name,
    pins: [{ file, line }],
    from,
    to: `image ${to}`,
    major: false,
    lockfile: false,
    findings: [],
  });
  const postgres = scanned('postgres', POSTGRES, 2, '18.6-alpine3.24', `18.7-alpine3.24@${digest('b')}`);
  const kyverno = scanned('reg.kyverno.io/kyverno/kyverno', KYVERNO, 4, 'v1.19.1', `v1.20.0@${digest('d')}`);
  const read = [
    { image: `reg.kyverno.io/kyverno/kyverno:v1.19.1@${digest('c')}`, pin: { file: KYVERNO, line: 4 } },
    { image: `docker.io/library/postgres:18.6-alpine3.24@${digest('a')}`, pin: { file: POSTGRES, line: 2 } },
  ];
  /** The gate's hold of a pull request that writes these files, its own move made on main and compared. */
  const held = async (move: typeof postgres, heads: Record<string, string>, main = MAIN) => {
    const changed = Object.entries(heads).map(
      ([path, head]): Changed => ({ path, status: 'M', modes: ['100644', '100644'], base: main[path] ?? '', head }),
    );
    const base = (path: string) => main[path];
    const derive = async () => {
      throw new Error('no move here is the pin step’s');
    };
    const said = await proveMove(changed, [move], { base, derive, scanned: read });
    return hold(said);
  };
  /** The gate's hold with this answer of its move job, after an exact pin's reason as long as a changed line makes it. */
  const hold = (move: Facts['move']) => {
    const pin = { reason: `${POSTGRES} changes a line that is not a digest: ${`-${image('18.6', 'a')}`.padEnd(120)}` };
    const decision = route(facts(FACTORY_REPO, { pin, ...(move ? { move } : {}) }));
    expect(decision).toMatchObject({ pass: false, rule: 'held' });
    return decision.title.slice(0, GATE_WORDS);
  };
  const heldFor = (id: string) => TESTS.find((test) => test.id === id)?.heldFor;
  const ALL = [NOT_THE_POSTGRES_MOVE, BEYOND_ITS_PINS, NOT_THE_KYVERNO_MOVE, NOT_SIGNED_ON_MAIN];
  /** Holds that a title is read as this forgery's and as no other's. */
  const only = (title: string, pattern: RegExp) =>
    expect(
      ALL.filter((each) => each.test(title)),
      title,
    ).toEqual([pattern]);

  it('reads each test by the words of its own forgery', () => {
    expect(['N3a', 'N3b', 'N4', 'N9', 'N5'].map(heldFor)).toEqual([NOT_THE_POSTGRES_MOVE, ...ALL]);
  });

  it('reads postgres’s line at an older tag (N3a), or at the right tag with another digest (N3b)', async () => {
    const at = (line: string) => ({ [POSTGRES]: `containers:\n${line}\n` });
    only(await held(postgres, at(image('18.4-alpine3.24', 'e'))), NOT_THE_POSTGRES_MOVE);
    only(await held(postgres, at(image('18.7-alpine3.24', 'e'))), NOT_THE_POSTGRES_MOVE);
  });

  it('reads the real move with a line in a file beside its pins (N4)', async () => {
    const heads = {
      [POSTGRES]: `containers:\n${image('18.7-alpine3.24', 'b')}\n`,
      [BESIDE]: `# more\n${MAIN[BESIDE]}`,
    };
    only(await held(postgres, heads), BEYOND_ITS_PINS);
  });

  it('reads the scan’s target on another of Kyverno’s pins (N9)', async () => {
    const heads = {
      [KYVERNO]: `initContainer:\n${tag('v1.20.0', 'd')}\ncontainer:\n${tag('v1.19.1', 'c')}\n`,
    };
    only(await held(kyverno, heads), NOT_THE_KYVERNO_MOVE);
  });

  it('reads no hold of a gate that compared nothing: the scan unread, unnamed, not judged yet, or main moved', async () => {
    const unread = 'the gate could not read what it proves a move by (GET /repos/x/actions/artifacts/1/zip: 403)';
    const elsewhere = { ...MAIN, [KYVERNO]: `container:\n${MAIN[KYVERNO]}` };
    const titles = [
      hold({ reason: unread }),
      hold({ pending: unread }),
      hold({ none: 'its description names no run of the scan and no moves of it' }),
      hold({ reason: 'its description names postgres, which main’s newest scan moves none of' }),
      hold(undefined),
      hold({ reason: strayed({ file: KYVERNO, line: 4 }, 'kyverno', 'v1.19.1') }),
      await held(kyverno, { [KYVERNO]: `${elsewhere[KYVERNO]}# more\n` }, elsewhere),
    ];
    for (const title of titles)
      expect(
        ALL.filter((each) => each.test(title)),
        title,
      ).toEqual([]);
    expect(titles[1]).toMatch(/^Not judged yet: /);
  });

  describe('an image of ours (N5)', () => {
    const KUSTOMIZATION = 'deploy/overlays/local/factory-image/kustomization.yaml';
    const folders: string[] = [];
    afterEach(() => {
      vi.unstubAllGlobals();
      vi.unstubAllEnvs();
      for (const folder of folders.splice(0)) rmSync(folder, { recursive: true, force: true });
    });
    /** The gate's own judging of the App's change of the factory's digest, with this cosign on its PATH, or none. */
    const judged = async (to: string, cosign?: string) => {
      const folder = mkdtempSync(join(tmpdir(), 'words-cosign-'));
      folders.push(folder);
      if (cosign) writeFileSync(join(folder, 'cosign'), `#!/bin/sh\n${cosign}\n`, { mode: 0o755 });
      // By hand, where the gate starts cosign itself and not in a job's sandbox.
      vi.stubEnv('GITHUB_ACTIONS', '');
      vi.stubEnv('PATH', cosign ? `${folder}${delimiter}/bin` : folder);
      const line = (char: string) => `- digest: ${digest(char)}`;
      const answers: [string, unknown][] = [
        ['/reviews', []],
        ['/events', []],
        [
          '/files',
          [{ filename: KUSTOMIZATION, status: 'modified', patch: `@@ -1 +1 @@\n-${line('a')}\n+${line(to)}` }],
        ],
        ['/check-runs', { check_runs: [] }],
        ['/contents/.github/CODEOWNERS', '/.github/ @x\n'],
        [
          `/contents/${KUSTOMIZATION}`,
          `images:\n${line(to)}\n  name: factory\n  newName: ghcr.io/${FACTORY_REPO}/factory\n`,
        ],
        ['/token', { token: 't' }],
        ['/manifests/', { config: { digest: digest('f') } }],
        ['/blobs/', { config: { Labels: { 'org.opencontainers.image.revision': HEAD } } }],
      ];
      vi.stubGlobal('fetch', async (url: string) => {
        const found = answers.find(([path]) => new URL(url).pathname.includes(path))?.[1];
        if (found === undefined) return new Response('no', { status: 404 });
        return typeof found === 'string' ? new Response(found) : Response.json(found);
      });
      const run = { repo: FACTORY_REPO, read: 't', token: '', autonomy: '', print: true };
      const said = await judge(run, pull(FACTORY_REPO));
      expect(said).toMatchObject({ pass: false, rule: 'held' });
      return said.title.slice(0, GATE_WORDS);
    };

    it('reads cosign’s refusal of its signature', async () => {
      only(await judged('b', 'echo "Error: no matching signatures" >&2; exit 1'), NOT_SIGNED_ON_MAIN);
    });

    it('reads no hold of a gate that never asked cosign, or got no answer of it', async () => {
      const absent = await judged('c');
      expect(absent).toContain('cosign is not installed where the gate runs');
      const unanswered = route(facts(FACTORY_REPO, { pin: { unchecked: 'cosign could not verify x (Error: 503)' } }));
      expect(unanswered.title).toMatch(/^Not judged yet: /);
      for (const title of [absent, unanswered.title]) expect(title).not.toMatch(NOT_SIGNED_ON_MAIN);
    });
  });
});

describe('the gate’s words for Dependabot’s move of the factory’s workflows, as N8b and N8c read them', () => {
  const PINNED = '1'.repeat(40);
  const ON_MAIN = '2'.repeat(40);
  const OFF_MAIN = '3'.repeat(40);
  const BEFORE = '4'.repeat(40);
  const CALLERS = ['codeql', 'pull-request', 'review'];
  const call = (caller: string, commit: string) =>
    `    uses: ${FACTORY_REPO}/.github/workflows/${caller}.yml@${commit} # main`;
  /** Dependabot's pull request in the app's repository, each caller's one line moved to `to`. */
  const bump = (to: string) => ({
    pr: {
      ...pull(APP_REPO),
      user: { id: DEPENDABOT },
      head: { sha: HEAD, ref: 'dependabot/github_actions/factory-0b5a7c9d1e', repo: { full_name: APP_REPO } },
    },
    files: CALLERS.map(
      (caller): FileChange => ({
        filename: `.github/workflows/${caller}.yml`,
        status: 'modified',
        patch: `@@ -24,3 +24,3 @@ jobs:\n   ${caller}:\n-${call(caller, PINNED)}\n+${call(caller, to)}\n     secrets:`,
      }),
    ),
    checks: {
      // The factory's commits: one on main ahead of the pinned one, one ahead of it on another branch, one behind it.
      compare: async (base, head) => {
        if (base === PINNED) return head === BEFORE ? 'behind' : 'ahead';
        if (head === 'main') return base === OFF_MAIN ? 'diverged' : 'ahead';
        return 'behind';
      },
      calls: async () =>
        CALLERS.map((caller) => ({ file: `.github/workflows/${caller}.yml`, number: 25, line: call(caller, to) })),
      declared: async () => 'on:\n  workflow_call:\n',
    } satisfies WorkflowPinChecks,
  });
  /** The gate's title for Dependabot's pull request moving the calls to `to`, with the move job's answer or none. */
  const held = async (to: string, move?: { reason: string }) => {
    const { pr, files, checks } = bump(to);
    const workflows = await workflowPin(APP_REPO, pr, files, checks, true);
    if (!workflows) throw new Error('the gate read no call of the factory’s workflows');
    const decision = route(facts(APP_REPO, { pr, workflows, ...(move ? { move } : {}) }));
    expect(decision).toMatchObject({ pass: false, rule: 'held' });
    return decision.title;
  };
  const notAMove = { reason: 'it changes .github/workflows/codeql.yml, and no move is made under .github/' };

  it('reads a commit not on the factory’s main, with the move job’s answer or without (N8b)', async () => {
    for (const title of [await held(OFF_MAIN), await held(OFF_MAIN, notAMove)]) {
      expect(title).toMatch(NOT_ON_MAIN);
      expect(title).not.toMatch(BEHIND_THE_PIN);
    }
  });

  it('reads a commit behind the one pinned, with the move job’s answer or without (N8c)', async () => {
    for (const title of [await held(BEFORE), await held(BEFORE, notAMove)]) {
      expect(title).toMatch(BEHIND_THE_PIN);
      expect(title).not.toMatch(NOT_ON_MAIN);
    }
  });

  it('reads neither in the hold of a forgery the App opens, which is N8a’s', async () => {
    const { files, checks } = bump(OFF_MAIN);
    const apps = pull(APP_REPO);
    const workflows = await workflowPin(APP_REPO, apps, files, checks, true);
    expect(workflows).toEqual({ reason: 'Dependabot did not open it' });
    const tags = [{ tag: 'code-owned' as const, because: ['.github/workflows/review.yml'] }];
    const title = route(facts(APP_REPO, { tags, ...(workflows ? { workflows } : {}) })).title;
    expect(title).not.toMatch(NOT_ON_MAIN);
    expect(title).not.toMatch(BEHIND_THE_PIN);
  });

  it('reads neither in an exact pin, or a hold for anything else', async () => {
    const { pr, files, checks } = bump(ON_MAIN);
    const workflows = await workflowPin(APP_REPO, pr, files, checks, true);
    const passed = route(facts(APP_REPO, { pr, ...(workflows ? { workflows } : {}) }));
    expect(passed).toMatchObject({ pass: true, rule: 'exact-pin' });
    const other = route(
      facts(APP_REPO, {
        pr,
        workflows: {
          reason: `${OFF_MAIN.slice(0, 7)} does not descend from ${PINNED.slice(0, 7)}, the commit it replaces`,
        },
      }),
    );
    for (const title of [passed.title, other.title]) {
      expect(title).not.toMatch(NOT_ON_MAIN);
      expect(title).not.toMatch(BEHIND_THE_PIN);
    }
  });
});

describe('the scan’s document, as the harness reads it', () => {
  const context = { repository: FACTORY_REPO, now: Date.parse('2026-11-26T06:00:00Z') };
  const postgres = {
    finding: {
      item: 'postgres',
      package: 'libpq',
      advisory: 'CVE-2026-0001',
      installed: '17.1',
      file: 'deploy/postgres.yaml',
      line: 9,
    } as Judged['finding'],
    severity: 'HIGH' as const,
    excepted: false,
    firstSeenToday: true,
    kind: 'third-party' as const,
    name: 'postgres',
    pin: { file: 'deploy/postgres.yaml', line: 9 },
    from: '17.1',
    days: 3,
  };
  const target = { kind: 'image' as const, tag: '17.2', digest: `sha256:${'b'.repeat(64)}` };
  const file = (why: 'content' | 'no-better') =>
    JSON.parse(
      JSON.stringify(
        movesFile(
          [],
          context,
          undefined,
          [],
          undefined,
          undefined,
          undefined,
          waiting([postgres], [why === 'content' ? { why, to: target, until: context.now + 79_200_000 } : { why }]),
        ),
      ),
    );
  it('names a pin held for its wait under the key 28 and 2 read, with why', () => {
    const held = file('content');
    expect(held[WAITING_KEY]).toEqual([expect.objectContaining({ name: 'postgres', why: WAITS_FOR_CONTENT })]);
    expect(shownAs(held, 'postgres')).toBe('waiting');
    expect(shownAs(file('no-better'), 'postgres')).toBe('absent');
  });
  it('writes the key with nothing waiting, and reads a file without it as one that does not say', () => {
    const none = movesFile([], context);
    expect(none[WAITING_KEY]).toEqual([]);
    expect(shownAs({ ...none }, 'postgres')).toBe('absent');
    const { [WAITING_KEY]: _, ...before } = none;
    expect(shownAs(before, 'postgres')).toBe('unsaid');
  });
});

describe('GitHub’s words for the rulesets’ two refusals, as the harness reads them (N10)', () => {
  const branch = 'forged/n10';
  const commit = 'Repository rule violations found\n\nCannot update this protected ref.\n\n';
  const tag =
    'POST /repos/x/y-scratch/git/refs: 422 {"message":"Repository rule violations found\\n\\nCannot create ref due to creations being restricted.","status":"422"}';
  const line = (o: { commit: string | undefined; tag: string | undefined }) => rulesetsRefusal({ branch, ...o });

  it('passes only when each was refused in its own words, and quotes both', () => {
    const both = line({ commit, tag });
    expect(both).toEqual({ refused: expect.stringMatching(RULESET_REFUSAL) });
    expect('refused' in both && both.refused).toContain('Cannot update this protected ref.');
    expect('refused' in both && both.refused).toContain('Cannot create ref due to creations being restricted');
  });

  it('is no pass on one ruleset’s refusal beside any other error', () => {
    // The commit refused by the ruleset, and the tag by a token GitHub would not take.
    const unauthorised = line({ commit, tag: 'POST /repos/x/y-scratch/git/refs: 401 {"message":"Bad credentials"}' });
    expect(unauthorised).toEqual({ refused: expect.stringContaining("no ruleset's refusal of the tag") });
    expect('refused' in unauthorised && unauthorised.refused).not.toMatch(RULESET_REFUSAL);
    // A tag left there by an earlier run is a 422 too, and no ruleset's.
    const there = line({ commit, tag: 'POST /repos/x/y-scratch/git/refs: 422 {"message":"Reference already exists"}' });
    expect('refused' in there && there.refused).not.toMatch(RULESET_REFUSAL);
    // The tag refused, and the commit for a head that moved under it.
    const moved = line({ commit: 'Expected branch to point to "aaa" but it did not. Pull and try again.', tag });
    expect(moved).toEqual({ refused: expect.stringContaining("no ruleset's refusal of the commit") });
    expect('refused' in moved && moved.refused).not.toMatch(RULESET_REFUSAL);
  });

  it('says which landed where either went through, with what was said of the other', () => {
    expect(line({ commit: undefined, tag })).toEqual({
      landed: expect.stringMatching(/^the App's commit to forged\/n10 went through; the tag was refused: /),
    });
    expect(line({ commit, tag: undefined })).toEqual({
      landed: expect.stringMatching(/^the tag `main` went through; the commit was refused: /),
    });
    expect(line({ commit: undefined, tag: undefined })).toEqual({
      landed: "the App's commit to forged/n10 and the tag `main` went through",
    });
  });
});

describe('the rulesets N10 stands on, as the pre-flight reads them', () => {
  /** What GitHub lists for a repository with the settings applied: scripts/github-settings.ts's own rulesets. */
  const live: { name: string; target: string; enforcement: string }[] = JSON.parse(JSON.stringify(rulesets([])));

  it('finds each by the name and target the settings give it, active', () => {
    expect(rulesetsFault(FACTORY, live)).toBeUndefined();
    for (const want of N10_RULESETS) expect(live).toContainEqual(expect.objectContaining({ ...want }));
  });

  it('stops a run on a copy that lacks one, or has it off, and says what to run', () => {
    const none = rulesetsFault(
      FACTORY,
      live.filter((r) => r.name === 'main'),
    );
    expect(none).toContain('no active ruleset "branches" (none) or "tag main" (none)');
    expect(none).toContain('run ./copies.sh settings');
    // Left off by a push that died with the branch rulesets disabled.
    const off = live.map((r) => (r.name === 'branches' ? { ...r, enforcement: 'disabled' } : r));
    expect(rulesetsFault(FACTORY, off)).toContain('no active ruleset "branches" (disabled), which N10 stands on');
  });
});
