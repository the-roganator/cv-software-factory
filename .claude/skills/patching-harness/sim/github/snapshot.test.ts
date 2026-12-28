/**
 * The fake GitHub kept and taken up by another (`snapshot`, `restore`), as a kept opening is (`scenarios/opening.ts`):
 * through V8's serialisation, as it is written to disk, into a fake of another folder whose bare repositories are
 * copies. Everything the API answers is the same in both, a token of the first works in the second, and what either
 * does next (a run, an upload, an alert's number) comes out the same, so nothing the fake keeps of its own was left
 * behind.
 */
import { cpSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { deserialize, serialize } from 'node:v8';
import { afterEach, expect, it } from 'vitest';
import { sarif } from '../../../../../apps/factory/src/vulnerabilities/sarif.ts';
import { APP, FACTORY, type World, world } from './fixture.ts';
import { FakeGitHub } from './github.ts';
import { MARTIN } from './tokens.ts';

let w: World | undefined;
const roots: string[] = [];
afterEach(() => {
  w?.close();
  w = undefined;
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});

const MAIN = 'refs/heads/main';

/** A scan's upload of one finding on main, as `upload-sarif` makes it. */
function scan(gh: FakeGitHub, commitSha: string, advisories: string[]) {
  const findings = advisories.map((advisory, i) => ({
    item: 'pnpm-lock.yaml',
    listed: 'pnpm-lock.yaml',
    label: 'pnpm-lock.yaml',
    file: 'pnpm-lock.yaml',
    line: 10 + i,
    type: 'pnpm',
    package: `package-${i}`,
    installed: '1.0.0',
    fixed: '1.0.1',
    advisory,
    severity: 'HIGH' as const,
  }));
  gh.uploadSarif(FACTORY, { commitSha, ref: MAIN, sarif: sarif(findings, '0.58.0') });
}

/** A finished run of the scan on main, with a job, a log, an annotation and an artifact. */
function scanRun(gh: FakeGitHub, sha: string) {
  const run = gh.createRun(FACTORY, {
    workflowPath: '.github/workflows/vulnerabilities.yml',
    name: 'vulnerabilities',
    event: 'push',
    headSha: sha,
    headBranch: 'main',
    actor: MARTIN.login,
  });
  gh.startRun(run.id);
  const job = gh.createJob(run.id, 'scan');
  gh.annotate(run.id, [{ level: 'warning', message: 'an image was not read' }]);
  gh.uploadArtifact(run.id, 'moves', [{ path: 'moves.json', bytes: new TextEncoder().encode(`[${run.id}]`) }]);
  gh.completeJob(job.id, 'success', [{ name: 'Scan', conclusion: 'success' }], `scanned ${run.id}\n`);
  gh.completeRun(run.id, 'success');
  return run;
}

/** What the API answers to each read, by path, as a reader with a token sees it. */
async function reads(as: ReturnType<World['as']>, sha: string): Promise<Record<string, unknown>> {
  const paths = [
    `/repos/${FACTORY}`,
    `/repos/${FACTORY}/actions/runs?per_page=100`,
    `/repos/${FACTORY}/actions/artifacts?per_page=100`,
    `/repos/${FACTORY}/code-scanning/alerts?per_page=100`,
    `/repos/${FACTORY}/code-scanning/alerts?per_page=100&state=fixed`,
    `/repos/${FACTORY}/code-scanning/analyses?per_page=100`,
    `/repos/${FACTORY}/commits/${sha}/check-runs`,
    `/repos/${FACTORY}/rulesets`,
    `/repos/${FACTORY}/environments`,
    `/repos/${FACTORY}/actions/variables`,
    `/repos/${FACTORY}/issues?state=all`,
    `/repos/${FACTORY}/labels`,
    `/repos/${APP}/actions/runs`,
  ];
  const out: Record<string, unknown> = {};
  for (const path of paths) {
    const response = await as(path);
    out[path] = { status: response.status, body: await response.json() };
  }
  return out;
}

it('takes up another run’s fake whole: the same answers, the same tokens, the same next ids', async () => {
  w = world();
  const { gh } = w;
  const sha = gh.repo(FACTORY).git.resolve(MAIN) as string;
  w.clock.advance(60_000);
  gh.setVariable(FACTORY, 'SCRATCH_CONTENT_SEEN_DAYS_AGO', '14');
  gh.setSecret(FACTORY, 'SCAN_STATE_KEY', 'a key', 'scan-state');
  scan(gh, sha, ['GHSA-aaaa-aaaa-aaaa', 'GHSA-bbbb-bbbb-bbbb']);
  scanRun(gh, sha);
  w.clock.advance(60_000);
  scan(gh, sha, ['GHSA-bbbb-bbbb-bbbb']);
  scanRun(gh, sha);
  const martin = gh.tokenFor(MARTIN.login);
  const issued = await w.as(martin)(`/repos/${FACTORY}/issues`, {
    method: 'POST',
    body: { title: 'a pin for Martin', body: 'held' },
  });
  expect(issued.status).toBe(201);

  // Kept as an opening keeps it, and taken up by a fake in another folder, its bare repositories copied there.
  const state = deserialize(serialize(gh.snapshot())) as ReturnType<FakeGitHub['snapshot']>;
  const root = mkdtempSync(join(tmpdir(), 'sim-github-taken-'));
  roots.push(root);
  cpSync(join(w.root, 'git'), join(root, 'git'), { recursive: true });
  const taken = new FakeGitHub({ clock: w.clock, root, martinEmails: ['martin@example.com'] });
  taken.restore(state);
  const handler = taken.handler();
  const as =
    (token: string) =>
    (path: string, init: { method?: string; body?: unknown } = {}) =>
      handler(
        new Request(`https://api.github.com${path}`, {
          method: init.method ?? 'GET',
          headers: {
            authorization: `token ${token}`,
            accept: 'application/vnd.github+json',
            ...(init.body !== undefined && { 'content-type': 'application/json' }),
          },
          ...(init.body !== undefined && { body: JSON.stringify(init.body) }),
        }),
      );

  expect(await reads(as(martin), sha)).toEqual(await reads(w.as(martin), sha));
  expect(taken.apps.factory.privateKey).toBe(gh.apps.factory.privateKey);
  expect(taken.secrets(FACTORY, 'scan-state')).toEqual(gh.secrets(FACTORY, 'scan-state'));

  // What each does next comes out the same: a run's id and number, an alert's number, an issue's.
  w.clock.advance(60_000);
  for (const fake of [gh, taken]) {
    scan(fake, sha, ['GHSA-bbbb-bbbb-bbbb', 'GHSA-cccc-cccc-cccc']);
    scanRun(fake, sha);
  }
  const next = { method: 'POST', body: { title: 'another', body: 'held' } };
  const [first, second] = [
    await w.as(martin)(`/repos/${FACTORY}/issues`, next),
    await as(martin)(`/repos/${FACTORY}/issues`, next),
  ];
  const number = async (response: Response) => ((await response.json()) as { number: number }).number;
  expect(await number(second)).toBe(await number(first));
  expect(await reads(as(martin), sha)).toEqual(await reads(w.as(martin), sha));
});

it('refuses to take up another run once anything is seeded', () => {
  w = world();
  expect(() => w?.gh.restore(w.gh.snapshot())).toThrow(/before anything is seeded/);
});

/**
 * What each part keeps of its own that its snapshot leaves out, and why: anything else a part keeps in a field of its
 * own must be in its `snapshot()`, so a field added later is kept, or named here, and never left behind unseen.
 */
const NOT_KEPT: Record<string, Record<string, string>> = {
  'actions.ts': { gh: 'the fake it is part of' },
  'checks.ts': { gh: 'the fake it is part of' },
  'dependabot.ts': { gh: 'the fake it is part of' },
  'graphql.ts': { gh: 'the fake it is part of' },
  'pulls.ts': {
    gh: 'the fake it is part of',
    unknown: 'good only for the second a pull request is opened in',
  },
  'queue.ts': { gh: 'the fake it is part of', settling: 'set only while the queue settles, inside one call' },
  'scanning.ts': { gh: 'the fake it is part of' },
  'git.ts': {
    clock: 'the simulation’s, given again',
    commits: 'read from git objects, which are copied with the bare repository',
    trees: 'the same',
    blobs: 'the same',
    indexes: 'the same',
    worked: 'the same: worked out from commits named by sha',
    types: 'the same',
  },
  'github.ts': {
    listeners: 'whoever listens in the run taking it up subscribes again',
    jobListeners: 'the same, for each job as it runs',
    drops: 'whoever drops requests in the run taking it up says so again',
    martinEmails: 'an option the fake is made with',
    foreign: 'an option the fake is made with',
    syncing: 'set only inside `sync()`',
  },
  'http.ts': { routes: 'the routes, the same in every fake' },
  'tokens.ts': {
    clock: 'the simulation’s, given again',
    installations: 'made by `registerApp` as the fake is made, the same in every fake',
    nextInstallation: 'the same',
  },
  'fixture.ts': { now: 'the tests’ own clock' },
};

it('keeps every field of its own each part of the fake has, or says why not', () => {
  const dir = import.meta.dirname;
  const unkept: string[] = [];
  for (const file of readdirSync(dir).filter((f) => f.endsWith('.ts') && !f.endsWith('.test.ts'))) {
    const text = readFileSync(join(dir, file), 'utf-8');
    const snapshots = [...text.matchAll(/^ {2}snapshot\(\)[^{]*\{([\s\S]*?)^ {2}\}/gm)].map((m) => m[1]).join('\n');
    for (const [, field] of text.matchAll(/^\s+(?:readonly\s+)?#([a-zA-Z]+)\s*[:=]/gm)) {
      const name = field as string;
      if (NOT_KEPT[file]?.[name]) continue;
      if (!snapshots.includes(`this.#${name}`)) unkept.push(`${file}: #${name}`);
    }
  }
  expect(unkept).toEqual([]);
});
