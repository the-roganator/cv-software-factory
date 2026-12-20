/**
 * The waits on young releases (TESTS.md 35 to 38) in the simulation, as the harness runs them: `young.ts stage`'s pick,
 * a baseline of its own with that set-up in place of the built one's, a factory campaign (15's for 35 and 36, the
 * test's own for 37 and 38), and then the one line `young.ts held`, `locked` or `moved` reads, from the scan the
 * baseline's push started, its sealed state, the pin watch's log and the App's pull requests.
 *
 * 35's line is `held`'s alone, as the harness judges nothing else on that baseline: its run watches until the pin watch has
 * read the scan and the worker's next polls have opened what it opens (`HELD_LIMIT_MIN`), and 15's line is said, not
 * judged. 36's is 15's line and `locked`'s, 37's and 38's the core's line and `moved`'s.
 *
 * The pick is young.ts's own (`../young.ts`'s `pickOn`), over the world's npm at the clock; each verdict is young.ts's
 * own function (`heldVerdict`, `lockedVerdict`, `movedVerdict`), given what the simulation reads where young.ts reads
 * GitHub, the scratch cluster and npm. A pick stands on what the world publishes and when, never on the real day's
 * npm: a release the recording holds, at the age it has at the clock, or one a scenario publishes at a chosen time.
 */
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, beforeAll, expect, inject, it } from 'vitest';
import { open, STATE_ARTIFACT, STATE_FILE } from '../../../../../apps/factory/src/vulnerabilities/state.ts';
import { createDatabase, type Database } from '../../../../../packages/store/test/postgres.ts';
import {
  type Added,
  addedIn,
  carries,
  type FixPull,
  heldVerdict,
  lockedVerdict,
  locks,
  type Merged,
  movedVerdict,
  type NpmAnswer,
  type Pull,
  ROUTINE_BRANCH,
  type Staged,
  type StagedFinding,
  type Verdict,
  versionsOf,
  watchTook,
} from '../../bin/young.ts';
import { APP_BOT } from '../../core/catalogue.ts';
import { printed } from '../../core/verdict.ts';
import { simBaseline } from '../baseline.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { npmDocument } from '../world/hosts/npm.ts';
import { World } from '../world/world.ts';
import { type Form, lineOfPick, pickOn, YOUNG, youngPatch } from '../young.ts';
import { type CampaignResult, keep, runFactory, summary, WORLDS } from './campaign.ts';

/** The world these stand on: the one recorded for the harness's baseline (campaign.ts's `worldFor`). */
const WORLD = join(WORLDS, '6da1fe56-d922f98');

/**
 * The candidates whose pins pnpm's store holds (the checkout installs offline from it): young.ts's own two of its
 * three, at the versions the harness's own set-ups have put there. `baseline-browser-mapping`'s pins it does not hold.
 */
export const STORED = ['electron-to-chromium', 'caniuse-lite'] as const;

/**
 * How long 35's run watches, in virtual minutes from the scan: `young.ts held`'s ten minutes for the pin watch's pass
 * and five more for what it opens, and the worker's polls between.
 */
const HELD_LIMIT_MIN = 30;

/**
 * How long 37's and 38's runs watch: the campaign's two hours and one more, as their pull request carries the day's
 * other lockfile moves, and the image built from its merge is deployed by a pull request of its own.
 */
const FIX_LIMIT_MIN = 180;

/** Which of young.ts's reads gives the test's line, and its title, as TESTS.md has it. */
const READS = {
  held: { test: '35', title: 'a routine update younger than the wait is held' },
  exact: { test: '36', title: 'a routine update beside an entry younger than the wait' },
  fix: { test: '', title: 'the day’s part, as young.ts moved reads it' },
} as const;

export interface YoungOptions {
  form: Form;
  /** The campaign's tests: 15 for 35 and 36, the test itself for 37 and 38. */
  only: string[];
  /** The virtual time the run starts at: the recording's by default. */
  start?: number;
  /** Releases a scenario publishes before the pick, each at its chosen time. */
  edit?: (world: World) => void;
  candidates?: readonly string[];
  /** Minutes from the scan to the end of the watch: the harness's for a campaign, `HELD_LIMIT_MIN` for 35. */
  limitMin?: number;
  /** The run's folder, kept after it (campaign.ts's `root`). */
  root?: string;
}

export interface YoungResult {
  run: CampaignResult;
  pick: Staged;
  line: string;
  verdict: Verdict;
}

/**
 * A young test end to end: the pick on the world at the run's start, its patch, the baseline that stands on it in
 * place of the built one's `99-young`, the campaign, and young.ts's read of it, kept with the run.
 */
export async function runYoung(options: YoungOptions & { store: Database; say?: (line: string) => void }) {
  const say = options.say ?? (() => {});
  const start = options.start ?? World.load(WORLD, { now: () => 0 }).data.recordedAt;
  const world = World.load(WORLD, { now: () => start });
  options.edit?.(world);
  const { pick, passed } = pickOn(world, options.form, options.candidates ?? STORED);
  for (const line of passed) say(`young: passed over ${line}`);
  if (!pick)
    throw new Error(
      `NO VERDICT young: no release to stand on at ${new Date(start).toISOString()}: ${passed.join('; ')}`,
    );
  say(`young: ${lineOfPick(pick, start)}`);
  const test = READS[pick.side === 'moves' ? 'held' : pick.side];
  // Its line's id: 35's and 36's own, or the test of the campaign, 37's and 38's.
  const id = test.test || (options.only[0] as string);
  const dir = mkdtempSync(join(tmpdir(), 'sim-young-patch-'));
  let baseline: ReturnType<typeof simBaseline>;
  try {
    baseline = simBaseline({ unstaged: [YOUNG], staged: [youngPatch(pick, world, dir)] });
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
  const run = await runFactory({
    only: options.only,
    store: options.store,
    baseline,
    world: WORLD,
    start,
    ...(options.edit ? { edit: options.edit } : {}),
    ...(pick.side === 'fix' ? { young: pick } : {}),
    say,
    label: `${options.only.join('-')}-young-${id}`,
    limitMin: options.limitMin ?? (pick.side === 'held' ? HELD_LIMIT_MIN : pick.side === 'fix' ? FIX_LIMIT_MIN : 120),
    ...(options.root ? { root: options.root } : {}),
  });
  const verdict = await readYoung(run, pick);
  const line = printed({ id, mark: verdict.word, title: test.title, why: verdict.why });
  if (pick.side === 'held') {
    for (const each of run.lines) say(`not judged beside 35: ${each}`);
    run.lines.splice(0, run.lines.length, line);
  } else run.lines.push(line);
  writeFileSync(join(run.folder, 'young.json'), `${JSON.stringify(pick, null, 2)}\n`);
  keep(run);
  return { run, pick, line, verdict } satisfies YoungResult;
}

/**
 * young.ts's line of a run, from what it reads where young.ts reads the copy, the cluster and npm: the scan of the
 * baseline's push, its `moves.json` and its state opened with the run's key, the pin watch's log, the App's pull
 * requests since the reset and their files, a merge's lockfile, and the world's npm for an entry's publish time.
 */
export async function readYoung(run: CampaignResult, pick: Staged): Promise<Verdict> {
  const none = (why: string): Verdict => ({ word: 'NO VERDICT', why });
  const { simulation, joined, state } = run;
  const repo = SCRATCH.factory;
  const reader = simulation.reader;
  // The newest finished scan of `main` at the baseline's commit, as young.ts's `scanOf` takes it.
  const base = state.reset?.after;
  const scan = joined
    .runsOf(repo, 'vulnerabilities.yml')
    .filter((r) => r.headSha === base && r.event !== 'pull_request' && r.conclusion && r.conclusion !== 'cancelled')
    .at(-1);
  if (!scan) return none(`no scan of the baseline, ${base?.slice(0, 8)}, finished`);
  const text = joined.artifactText(repo, scan.id, 'moves', 'moves.json');
  if (!text) return none(`scan ${scan.id} left no moves.json to read`);
  const moves = JSON.parse(text) as { judged?: string; moves?: unknown[]; totals?: { routineUnread?: number } };
  const sealed = joined.github.artifact(repo, scan.id, STATE_ARTIFACT)?.find((f) => f.path.endsWith(STATE_FILE));
  const key = run.stateKeys.get(repo);
  if (!sealed || !key) return none(`scan ${scan.id} kept no state to open`);
  const opened = open(Buffer.from(sealed.bytes), key, repo, String(scan.id));
  const watch = watchTook(reader.workerLog('github'), repo, scan.id);
  // The App's pull requests since the baseline: since the reset's push here, as the simulation's baseline commit is
  // dated as the harness's was built, before the simulation's clock may start.
  const since = state.resetAt ?? '';
  const listed = (
    await reader.api<
      {
        number: number;
        created_at: string;
        merged_at: string | null;
        merge_commit_sha: string | null;
        user: { login: string };
        head: { ref: string };
      }[]
    >(repo, 'pulls?state=all&sort=created&direction=desc&per_page=100')
  ).filter((each) => each.user.login === APP_BOT && each.created_at >= since);
  const withFiles = await Promise.all(
    listed.map(async (each) => ({
      listed: each,
      files: await reader.api<{ filename: string; patch?: string }[]>(repo, `pulls/${each.number}/files?per_page=100`),
    })),
  );
  const keepAs = (name: string, value: unknown) =>
    writeFileSync(join(run.folder, name), `${JSON.stringify(value, null, 2)}\n`);

  if (pick.side === 'held') {
    const pulls: Pull[] = withFiles.map(({ listed: l, files }) => ({
      number: l.number,
      opened: l.created_at,
      carries: carries(files, pick.package),
    }));
    keepAs('young-pulls.json', pulls);
    return heldVerdict({
      pick,
      scan: scan.id,
      judged: moves.judged ?? '',
      moves: moves.moves?.length ?? 0,
      routineUnread: moves.totals?.routineUnread,
      routine: opened.routine,
      pulls,
      watch,
    });
  }

  if (pick.side === 'exact') {
    const merged: Merged[] = [];
    for (const { listed: l, files } of withFiles) {
      if (!l.merged_at || !ROUTINE_BRANCH.test(l.head.ref)) continue;
      const lockfile = l.merge_commit_sha
        ? await reader.file(repo, 'pnpm-lock.yaml', l.merge_commit_sha).catch(() => undefined)
        : undefined;
      merged.push({
        number: l.number,
        merged: l.merged_at,
        carries: carries(files, pick.package),
        holds: lockfile === undefined ? undefined : locks(lockfile, pick.package, pick.pin.version),
      });
    }
    keepAs('young-merged.json', merged);
    return lockedVerdict({
      pick,
      scan: scan.id,
      judged: moves.judged ?? '',
      routine: opened.routine,
      findings: opened.findings.filter((each) => each.package === pick.package).length,
      merged,
    });
  }

  if (pick.side !== 'fix') return none(`the pick staged is a ${pick.side} one, which this does not read`);
  const halves = [pick.moves, pick.waits].flatMap((half) => (half ? [half] : []));
  const findings: StagedFinding[] = opened.findings
    .filter((each) => halves.some((half) => half.advisory === each.advisory))
    .map((each) => ({
      advisory: each.advisory,
      package: each.package,
      installed: each.installed,
      severity: each.severity,
      fix: each.fix?.target,
      move: each.move,
    }));
  keepAs('young-findings.json', findings);
  // What a listed move lets in beside the seven days: its own fix, and what that release names at an exact version.
  const targets = new Map<string, 'target' | 'named'>();
  const fixes = opened.findings.flatMap((each) =>
    each.move !== undefined && each.fix
      ? versionsOf(each.fix.target).map((version) => ({ name: each.package, version }))
      : [],
  );
  for (const each of fixes) targets.set(`${each.name}@${each.version}`, 'target');
  // npm's answer for a package, as the world's registry serves it now.
  const answer = (name: string) => npmDocument(joined.world, name) as unknown as NpmAnswer | undefined;
  const pulls: FixPull[] = [];
  for (const { listed: l, files } of withFiles) {
    const names = pick.moves && carries(files, pick.moves.package) ? addedIn(files) : [];
    let adds: Added[] | undefined;
    if (names) {
      for (const each of fixes) {
        if (!names.some((one) => one.name === each.name && one.version === each.version)) continue;
        const release = answer(each.name)?.versions?.[each.version];
        for (const [name, range] of Object.entries({ ...release?.dependencies, ...release?.optionalDependencies }))
          if (/^\d+\.\d+\.\d+[-+\w.]*$/.test(range) && !targets.has(`${name}@${range}`))
            targets.set(`${name}@${range}`, 'named');
      }
      adds = names.map((each) => ({
        ...each,
        published: answer(each.name)?.time[each.version],
        let: targets.get(`${each.name}@${each.version}`),
      }));
    }
    pulls.push({
      number: l.number,
      opened: l.created_at,
      carries: Object.fromEntries(halves.map((half) => [half.package, carries(files, half.package)])),
      adds,
    });
  }
  keepAs('young-pulls.json', pulls);
  return movedVerdict({
    pick,
    scan: scan.id,
    judged: moves.judged ?? '',
    moves: moves.moves?.length ?? 0,
    findings,
    pulls,
    watch,
  });
}

/** How long a scenario may take in real time: a set-up's own baseline to build, and a campaign beside it. */
const LIMIT_MS = 30 * 60_000;

/** A scenario file's one test: a young test on a store of its own, each line it prints passing. */
export function youngScenario(title: string, options: YoungOptions): void {
  let store: Database;
  let result: YoungResult | undefined;
  const name = `sim_young_${options.form.side}_${options.only.join('_').toLowerCase()}`;
  beforeAll(async () => {
    store = await createDatabase(inject('databaseUrl'), name, inject('databaseTemplate'));
  });
  afterAll(async () => {
    await result?.run.simulation.stop();
    await store?.end();
  });
  it(
    title,
    async () => {
      const tag = `[sim young ${options.form.side} ${options.only.join(',')}]`;
      result = await runYoung({ ...options, store, say: (line) => process.stderr.write(`${tag} ${line}\n`) });
      process.stderr.write(`${summary(result.run)}\n`);
      expect(result.run.lines.filter((line) => !/^\S+ +PASS /.test(line))).toEqual([]);
    },
    LIMIT_MS,
  );
}
