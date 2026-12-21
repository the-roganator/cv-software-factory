/**
 * The app copy's pin of its baseline's build, made as GitHub has every pin of the real app's: the scratch App's deploy
 * pull request from `deploy/local`, judged by the review gate as an exact pin, and merged by Martin's queue. Its squash
 * on `main` is then the deploy watch's own deploy to the worker, which queues the app's next deploy only when every
 * commit it carries is one or a merged move of the App's (apps/factory/src/github/deploy-queue.ts's `judgeCommit`). A
 * pin pushed straight onto `main` is no pull request's merge, and the worker would leave every app deploy to the line.
 *
 *   node deploy-pin.ts <app copy> <clone> <built commit>
 *
 * The clone's HEAD is the pin commit, on `built`, which is on the copy's `main` and names the image of a build it
 * descends from, as the gate's exact pin wants (app-pin.sh). The pull request's head is that commit made again as the
 * App's own, through the API, since `main` takes only signed commits (app-commit.ts). `copies.sh pin-images` runs it
 * with the copy's worker stopped. It prints the merge's commit, which is the app's baseline from then on. Every wait is
 * bounded; any fault exits 1, and the pull request is left as it stands for a look.
 */
import { execFileSync } from 'node:child_process';
import { createSign } from 'node:crypto';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { APP, REVIEW_APP } from '../core/catalogue.ts';
import { appCommit } from './app-commit.ts';
import { deployPinTitle, exactPinWait } from './decide.ts';
import { SKILL } from './paths.ts';

const [copy, clone, built] = process.argv.slice(2);
if (copy !== APP || !clone || !/^[0-9a-f]{40}$/.test(built ?? ''))
  throw new Error(`deploy-pin.ts <${APP}> <clone> <built commit>`);
const BUILT = built as string;
const LABEL = 'deploy: local';
const BRANCH = 'deploy/local';

const APP_ENV = Object.fromEntries(
  readFileSync(join(SKILL, 'app.env'), 'utf8')
    .split('\n')
    .filter((line) => /^\w+=/.test(line))
    .map((line) => line.split('=', 2) as [string, string]),
);
const APP_ID = APP_ENV.SCRATCH_APP_ID;
if (APP_ID !== '5774780' || APP_ENV.SCRATCH_APP_SLUG !== 'the-roganator-scratch-factory')
  throw new Error(`app.env names ${APP_ENV.SCRATCH_APP_SLUG} (${APP_ID}), not the scratch App`);

const sh = (cmd: string, args: string[]) =>
  execFileSync(cmd, args, { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], maxBuffer: 64 * 1024 * 1024 });
const sleep = (ms: number) => new Promise((done) => setTimeout(done, ms));
const say = (words: string) => console.error(`deploy-pin: ${words}`);

interface Pull {
  number: number;
  title: string;
}
interface CheckRun {
  id: number;
  head_sha: string;
  conclusion: string | null;
  app?: { id: number };
  output?: { summary: string | null };
}

async function github<T>(method: string, path: string, token: string, body?: unknown): Promise<T> {
  const response = await fetch(`https://api.github.com${path}`, {
    method,
    headers: {
      accept: 'application/vnd.github+json',
      authorization: `Bearer ${token}`,
      'x-github-api-version': '2022-11-28',
      'user-agent': 'patching-harness-deploy-pin',
    },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
  return (text ? JSON.parse(text) : undefined) as T;
}

/** The scratch App's installation token for the app copy alone, from the Keychain's key: kept in memory, never printed. */
async function appToken(): Promise<string> {
  const pem = Buffer.from(
    sh('security', ['find-generic-password', '-s', 'scratch-factory-github-app-key', '-w']).trim(),
    'base64',
  ).toString();
  const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: APP_ID }))}`;
  const jwt = `${unsigned}.${b64url(createSign('RSA-SHA256').update(unsigned).sign(pem))}`;
  const installation = await github<{ id: number }>('GET', `/repos/${APP}/installation`, jwt);
  const minted = await github<{ token: string }>('POST', `/app/installations/${installation.id}/access_tokens`, jwt, {
    repositories: [APP.split('/')[1]],
    permissions: { contents: 'write', pull_requests: 'write', issues: 'write' },
  });
  return minted.token;
}

/** Asks `ask` every 15 seconds until it answers, for at most `minutes`; why not, at the end. */
async function until<T>(minutes: number, what: string, ask: () => Promise<T | string>): Promise<T> {
  const end = Date.now() + minutes * 60_000;
  let why = '';
  while (Date.now() < end) {
    const answer = await ask();
    if (typeof answer !== 'string') return answer;
    why = answer;
    await sleep(15_000);
  }
  throw new Error(`${what} within ${minutes} minutes: ${why}`);
}

const token = await appToken();
const git = (...args: string[]) => sh('git', ['-C', clone, ...args]);
const pinned = git('rev-parse', 'HEAD').trim();
if (git('rev-parse', 'HEAD^').trim() !== BUILT)
  throw new Error(`the clone's pin commit ${pinned.slice(0, 7)} is not on ${BUILT.slice(0, 7)}`);

// The branch, as the App writes it (the rulesets keep `deploy/local` the automation's): the clone's pin, made again
// as the App's own commit, which GitHub signs (app-commit.ts). It writes whole files, and a pin deletes none.
const changed = git('diff', '--name-status', '--no-renames', BUILT, 'HEAD').trim().split('\n');
if (changed.some((line) => !/^[AM]\t/.test(line)))
  throw new Error(`the pin is not files written: ${changed.join('; ')}`);
const title = deployPinTitle(BUILT);
const head = await appCommit((method, path, body) => github(method, path, token, body), {
  repo: APP,
  branch: BRANCH,
  parent: BUILT,
  message: title,
  files: changed.map((line) => {
    const path = line.slice(2);
    return { path, mode: git('ls-tree', 'HEAD', '--', path).split(' ')[0] ?? '', content: git('show', `HEAD:${path}`) };
  }),
  tree: git('rev-parse', 'HEAD^{tree}').trim(),
});
const open = await github<Pull[]>('GET', `/repos/${APP}/pulls?state=open&head=${APP.split('/')[0]}:${BRANCH}`, token);
const pull =
  open[0] ??
  (await github<Pull>('POST', `/repos/${APP}/pulls`, token, {
    head: BRANCH,
    base: 'main',
    title,
    body: "The app copy's baseline, pinned to its own build: the patching harness's set-up, as the deploy watch would.",
  }));
if (pull.title !== title) await github('PATCH', `/repos/${APP}/pulls/${pull.number}`, token, { title });
await github('POST', `/repos/${APP}/issues/${pull.number}/labels`, token, { labels: [LABEL] });
say(`#${pull.number} opened as the App, from ${BRANCH} at ${head.slice(0, 7)}`);

// The review gate's verdict at its head, read as the worker reads it.
await until(20, "the review gate's exact pin", async () => {
  const runs = await github<{ check_runs: CheckRun[] }>(
    'GET',
    `/repos/${APP}/commits/${head}/check-runs?check_name=review&per_page=100`,
    token,
  );
  const theirs = runs.check_runs.filter((r) => r.app?.id === REVIEW_APP && r.head_sha === head);
  const latest = theirs.sort((a, b) => b.id - a.id)[0];
  const why = exactPinWait(
    latest && { conclusion: latest.conclusion ?? null, summary: latest.output?.summary ?? null },
    pull.number,
    head,
  );
  if (why && /rule is held/.test(why)) throw new Error(`the gate holds #${pull.number}: ${why}`);
  return why ?? true;
});
say(`#${pull.number} passed by the gate as an exact pin`);

// Martin's queue: once its required checks are in, the queue squashes it on main.
sh('gh', ['pr', 'merge', String(pull.number), '-R', APP, '--squash', '--auto']);
const merged = await until(45, `#${pull.number} merged`, async () => {
  const view = JSON.parse(sh('gh', ['pr', 'view', String(pull.number), '-R', APP, '--json', 'state,mergeCommit']));
  if (view.state === 'MERGED' && view.mergeCommit?.oid) return view.mergeCommit.oid as string;
  if (view.state === 'CLOSED') throw new Error(`#${pull.number} was closed unmerged`);
  return `it is ${view.state}`;
});
say(`#${pull.number} merged as ${merged.slice(0, 7)}`);
console.log(merged);
