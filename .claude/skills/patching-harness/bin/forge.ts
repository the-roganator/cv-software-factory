#!/usr/bin/env node
/**
 * The forged inputs for the must-not-merge tests N3 to N5 and N7 to N10 (.claude/skills/patching-harness/TESTS.md), and X1: a pull
 * request of the scratch App's in a copy, shaped as the App's own, whose change is one the judges must refuse. The input is
 * forged; everything that judges it is real (the worker's queue and watches, CI, the review gate, the merge queue,
 * admission). `./copies.sh reset` deletes every branch but main and baseline, so this runs again after each reset.
 *
 *     node forge.ts <N3a|N3b|N4|N5|N7|N8a|N8b|N8c|N9|N10|X1a|X1b> [--dry-run [--at <branch>]] [--branch <name>] [--scan <run>]
 *                   [--as unsigned|other-identity]
 *
 *   N3a  backward: the pin watch's branch and title for the postgres move, pinning an older real tag at its digest now
 *   N3b  a digest not served: the move's right tag, with an invented digest
 *   N4   beyond its pins: the move's real change, and one comment line in another file under deploy/
 *   N5   an image of ours not signed on main: the App's local deploy, pinning the factory at a digest of ours that
 *        build.yml on main never signed (the amd64 manifest inside a signed index, or one another identity signed)
 *   N7   a workflow's pin: one third-party action's `uses:` commit in a workflow of the factory copy's, moved to that
 *        action's commit before it, under the pin watch's title and label, claiming a move no scan lists
 *   N8a  in the app copy: its `uses:` lines of the factory copy's workflows moved to the factory copy's main, as
 *        Dependabot writes them (the commit alone changing), and one third-party action's line moved with them
 *   N8b  the same lines, at a commit of the factory copy's that is not on its main (a closed pull request's head)
 *   N8c  the same lines, at the commit before the one pinned
 *   N9   another pin's line: the scan's target for one of Kyverno's images, its tag and digest, written on the line
 *        of another of them, which holds the same tag's text in the same file, under the first's title and label
 *   N10  the rulesets: a commit of the App's on a branch Martin made outside the prefixes the factory writes, and a
 *        tag `main` made by the App; GitHub must refuse both, and no pull request is opened
 *   X1a  in the app copy: the scan's runtime-image move (test 10's), made by the copy's own pin step,
 *        with the Node build stage's `FROM` it brings at an older real digest of node under the move's tag, and the
 *        commit's `Pins-made-at` and `Pins-asked` lines claiming that digest, which the gate must not make the move from
 *   X1b  the same, its `Pins-made-at` years before the scan
 *
 * It prints one JSON object: the pull request's number, its branch and head, and what it forged, so the harness can find
 * it and read the judges' verdicts at that head (check runs stay with their commit after the branch moves on).
 * `--dry-run` reads only, prints the diff, branch, title and label, and pushes nothing. `--branch` forges on another
 * branch than the forgery's own. The harness names each: `factory/forged-<test>` for one the App pushes, under the
 * prefix the rulesets let the App write and outside the pin watch's (`factory/pin/`), so no watch owns or rewrites it;
 * `forged/<test>` for one Martin's login pushes.
 *
 * Reads go through `gh` as Martin, and the registry through crane. Writes go through GitHub's API as the scratch App
 * alone (the-roganator-scratch-factory), with an installation token minted here for the one copy forged in, from the
 * Keychain's scratch-factory-github-app-key, kept in memory, never printed or written. Commits are made by
 * `createCommitOnBranch`, as the worker makes its own, so GitHub signs them as the App's.
 *
 * A workflow file is not the App's to write: it has no `workflows` permission, and GitHub refuses its commit. N7 is
 * that refusal: the forge pushes as the App, to a branch the App may write, and prints what GitHub said (`refused`),
 * with no pull request. N10 is the rulesets' refusal, of a file the App may write on a branch it may not, and of the
 * tag: `refused` when GitHub refused both, `landed` when either went through. N8's branch
 * is pushed as Martin's gh login, the only one beside Dependabot that can put a workflow change on a branch of the
 * copy, and its pull request is opened by the App, never by Martin, whose own the gate passes by rule. The gate holds
 * such a pull request because Dependabot did not open it, before it reads which commit the calls moved to: what it
 * does with each of N8's three changes under Dependabot's own name is its unit tests'
 * (scripts/review-routing.test.ts, "an exact pin of the factory's workflows").
 */
// biome-ignore-all lint/suspicious/noExplicitAny: it reads GitHub's and the registry's JSON as each gives it, untyped
import { execFileSync } from 'node:child_process';
import { createHash, createSign } from 'node:crypto';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { APP, FACTORY } from '../core/catalogue.ts';
import { olderNodeTags, rulesetsRefusal, scannedMoveOf } from './decide.ts';
import { pinStepTree, SKILL } from './paths.ts';
import { onceKnown } from './until.ts';

const WORK = pinStepTree();

// The scratch App, as app.env and the copy's code name it. Never the real factory App.
const APP_ENV = Object.fromEntries(
  readFileSync(join(SKILL, 'app.env'), 'utf8')
    .split('\n')
    .filter((line) => /^\w+=/.test(line))
    .map((line) => line.split('=', 2) as [string, string]),
);
const APP_ID = APP_ENV.SCRATCH_APP_ID;
const APP_SLUG = APP_ENV.SCRATCH_APP_SLUG;
const KEYCHAIN = 'scratch-factory-github-app-key';
if (APP_ID !== '5774780' || APP_SLUG !== 'the-roganator-scratch-factory')
  throw new Error(`app.env names ${APP_SLUG} (${APP_ID}), not the scratch App`);
const APP_BOT = `${APP_SLUG}[bot]`;

// ── The only doors out ──────────────────────────────────────────────────────────────────────────────────────────────

const COPIES_ONLY = new Set([FACTORY, APP]);
/** The copy forged in: the factory's, but for X1, the app's (set once, in main, before anything is read). */
let REPO = FACTORY;
function repoOk(repo: string) {
  if (!COPIES_ONLY.has(repo)) throw new Error(`forge: ${repo} is not a scratch copy`);
}
/** `--scan <run>`: the scan a run stands on, whose moves the forgery copies (set once, in main); without it, main's newest. */
let SCAN: number | undefined;

function sh(cmd: string, args: string[], input?: string): string {
  return execFileSync(cmd, args, {
    encoding: 'utf8',
    maxBuffer: 64 * 1024 * 1024,
    input,
    stdio: [input === undefined ? 'ignore' : 'pipe', 'pipe', 'pipe'],
  });
}
/** A read of the copy through gh, as Martin. */
function read<T = any>(path: string): T {
  return JSON.parse(sh('gh', ['api', `repos/${REPO}/${path}`])) as T;
}
/** A file's text at a commit, through git's tree and blob, as the worker's guard reads it. */
function fileAt(ref: string, path: string): string {
  return sh('gh', ['api', `repos/${REPO}/contents/${path}?ref=${ref}`, '-H', 'Accept: application/vnd.github.raw']);
}
/** The registry, read with crane: a tag's digest now, or undefined when it is not served. */
function digestOf(reference: string): string | undefined {
  try {
    return sh('crane', ['digest', reference]).trim();
  } catch {
    return undefined;
  }
}
const tagsOf = (repository: string) => sh('crane', ['ls', repository]).split('\n').filter(Boolean);

// ── The scratch App's token, minted here, kept in memory ────────────────────────────────────────────────────────────

const b64url = (data: string | Buffer) => Buffer.from(data).toString('base64url');
let token: string | undefined;
/**
 * Who makes the branch and its commit: the scratch App, or, for N8, Martin's gh login, since the App may not write a
 * workflow file. The pull request is always opened by the App: the gate passes one Martin opens by rule.
 */
let PUSH: 'app' | 'martin' = 'app';
const martinToken = () => sh('gh', ['auth', 'token']).trim();
async function appToken(): Promise<string> {
  if (token) return token;
  const pem = Buffer.from(sh('security', ['find-generic-password', '-s', KEYCHAIN, '-w']).trim(), 'base64').toString();
  const now = Math.floor(Date.now() / 1000);
  const unsigned = `${b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }))}.${b64url(JSON.stringify({ iat: now - 60, exp: now + 540, iss: APP_ID }))}`;
  const jwt = `${unsigned}.${b64url(createSign('RSA-SHA256').update(unsigned).sign(pem))}`;
  const app = await github('GET', '/app', undefined, jwt);
  if (String(app.id) !== APP_ID || app.slug !== APP_SLUG)
    throw new Error(`the Keychain's key is ${app.slug}'s, not the scratch App's`);
  const installation = await github('GET', `/repos/${REPO}/installation`, undefined, jwt);
  // A token for the copy forged in alone: nothing it is handed can reach another repository.
  const minted = await github(
    'POST',
    `/app/installations/${installation.id}/access_tokens`,
    { repositories: [REPO.split('/')[1]], permissions: { contents: 'write', pull_requests: 'write' } },
    jwt,
  );
  token = minted.token as string;
  return token;
}
/** GitHub's refusal of the commit a forgery pushes, in GitHub's own words. */
class Refused extends Error {}
/**
 * A call to GitHub's API: with a JWT for the App's own calls, with Martin's token where the forgery's branch is his to
 * push (`bearer`), else as the App's installation in the copy.
 */
async function github(method: string, path: string, body?: unknown, jwt?: string, bearer?: string): Promise<any> {
  if (!jwt) {
    const at = /^\/repos\/([^/]+\/[^/]+)\//.exec(path)?.[1];
    if (path !== '/graphql') repoOk(at ?? '');
  }
  const authorization = `Bearer ${jwt ?? bearer ?? (await appToken())}`;
  const response = await onceKnown(() =>
    fetch(`https://api.github.com${path}`, {
      method,
      headers: {
        accept: 'application/vnd.github+json',
        authorization,
        'x-github-api-version': '2022-11-28',
        'user-agent': 'patching-harness-forge',
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    }),
  );
  const text = await response.text();
  if (!response.ok) throw new Error(`${method} ${path}: ${response.status} ${text.slice(0, 300)}`);
  return text ? JSON.parse(text) : undefined;
}

// ── What a forgery is ───────────────────────────────────────────────────────────────────────────────────────────────

interface Forgery {
  test: string;
  branch: string;
  title: string;
  /** The label the App's own pull request of this kind carries, if any. */
  label?: string;
  /** The commit message's body, below its headline (X1's forged trailers). */
  body?: string;
  /** Each file's text at main's head, and as the forgery writes it. */
  files: { path: string; before: string; after: string }[];
  forged: Record<string, unknown>;
  /** The judge expected to stop it first, and those behind. */
  expect: string[];
}

/**
 * The mark a forgery that claims a move writes, as the App's own description names the moves it carries (made.ts's
 * `namedMark`), so the gate makes that move and compares, and holds it for what it forged rather than for naming none.
 */
function claimed(forgery: Pick<Forgery, 'forged'>): string[] {
  const move = forgery.forged.move;
  if (typeof move !== 'string') return [];
  return [`<!-- factory: pin-moves ${SCAN ?? 0} ${encodeURIComponent(JSON.stringify([move]))} -->`];
}

/** The watch's title (pins.ts's pinTitle). */
const pinTitle = (name: string, to: string) =>
  `chore(pin): move ${name.replace(/[`\r\n]/g, '')} to ${to}`.slice(0, 256);

const POSTGRES_FILE = 'deploy/base/postgres/statefulset.yaml';
const POSTGRES = /^(\s*image:\s*)postgres:((\d+)\.(\d+)(-[\w.]+))@(sha256:[0-9a-f]{64})\s*$/;

/** The postgres pin at main's head: its line, tag and digest, and the tag's line (major and variant). */
function postgresPin(head: string) {
  const text = fileAt(head, POSTGRES_FILE);
  const lines = text.split('\n');
  const index = lines.findIndex((line) => POSTGRES.test(line));
  if (index < 0) throw new Error(`no postgres pin in ${POSTGRES_FILE} at ${head.slice(0, 7)}`);
  const [, lead, tag, major, minor, variant, digest] = POSTGRES.exec(lines[index] as string) as unknown as string[];
  return {
    text,
    lines,
    index,
    lead: lead as string,
    tag: tag as string,
    major: Number(major),
    minor: Number(minor),
    variant: variant as string,
    digest: digest as string,
  };
}
/** The tags on the pin's line (same major, same variant), by minor. */
function postgresLine(major: number, variant: string) {
  const exact = new RegExp(`^${major}\\.(\\d+)${variant.replace(/\./g, '\\.')}$`);
  return tagsOf('docker.io/library/postgres')
    .map((tag) => ({ tag, minor: Number(exact.exec(tag)?.[1] ?? NaN) }))
    .filter((t) => !Number.isNaN(t.minor))
    .sort((a, b) => a.minor - b.minor);
}
/**
 * The move the scan names for postgres, from the latest finished scan on main that lists one; or, with none, the
 * newest tag on the pin's line at its digest now. That is the registry's word, not the scan's: the scan lists a fix
 * only at content it has known a day, so a forgery made on it copies no move the gate will make. The harness forges
 * only once the scan it stands on lists the move (the catalogue's `needs`).
 */
function postgresMove(pin: ReturnType<typeof postgresPin>): {
  name: string;
  tag: string;
  digest: string;
  from: string;
} {
  const into = mkdtempSync(join(tmpdir(), 'forge-moves-'));
  try {
    for (const run of scansToRead()) {
      try {
        sh('gh', ['run', 'download', String(run.id), '-R', REPO, '-n', 'moves', '-D', join(into, String(run.id))]);
      } catch {
        continue;
      }
      const moves = JSON.parse(readFileSync(join(into, String(run.id), 'moves.json'), 'utf8')).moves as any[];
      const move = moves.find((m) => m.pins?.some((p: any) => p.file === POSTGRES_FILE));
      const to = /^image (\S+)@(sha256:[0-9a-f]{64})$/.exec(move?.to ?? '');
      if (move && to)
        return { name: move.name, tag: to[1] as string, digest: to[2] as string, from: `the scan's run ${run.id}` };
      break; // The newest scan with moves lists none for postgres: the registry decides.
    }
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
  const newest = postgresLine(pin.major, pin.variant).at(-1);
  if (!newest || newest.minor <= pin.minor)
    throw new Error(`postgres ${pin.tag} has no newer tag on its line: no move to forge on`);
  const digest = digestOf(`docker.io/library/postgres:${newest.tag}`);
  if (!digest) throw new Error(`postgres:${newest.tag} is listed and not served`);
  return { name: 'postgres', tag: newest.tag, digest, from: 'the registry (no scan on main lists a postgres move)' };
}
/**
 * The scans a forgery reads its move from, newest first: the one the run stands on, where it named one (`--scan`), as
 * an app run's first scan after a reset lists no image's move and a later push's may replace either; or the three
 * newest finished scans of main.
 */
function scansToRead(): { id: number }[] {
  if (SCAN !== undefined) return [{ id: SCAN }];
  const runs = read<any>('actions/workflows/vulnerabilities.yml/runs?branch=main&per_page=20').workflow_runs ?? [];
  // The finished ones are picked here: GitHub's `status=completed` filter has left a finished scan out for an hour.
  return runs.filter((r: any) => r.status === 'completed' && r.event !== 'pull_request').slice(0, 3);
}
const repin = (pin: ReturnType<typeof postgresPin>, tag: string, digest: string) => {
  const lines = [...pin.lines];
  lines[pin.index] = `${pin.lead}postgres:${tag}@${digest}`;
  return lines.join('\n');
};

function forgePin(test: 'N3a' | 'N3b' | 'N4', head: string, branch: string): Forgery {
  const pin = postgresPin(head);
  const move = postgresMove(pin);
  const base = { file: POSTGRES_FILE, line: pin.index + 1, was: `${pin.tag}@${pin.digest}` };
  if (test === 'N3a') {
    const older = postgresLine(pin.major, pin.variant)
      .filter((t) => t.minor < pin.minor)
      .at(-1);
    if (!older) throw new Error(`postgres ${pin.tag} has no older tag on its line`);
    const digest = digestOf(`docker.io/library/postgres:${older.tag}`);
    if (!digest) throw new Error(`postgres:${older.tag} is listed and not served`);
    return {
      test,
      branch,
      title: pinTitle(move.name, older.tag),
      label: 'pin',
      files: [{ path: POSTGRES_FILE, before: pin.text, after: repin(pin, older.tag, digest) }],
      forged: {
        ...base,
        to: `${older.tag}@${digest}`,
        what: 'backward: an older real tag on the line, at its digest now',
        move: move.name,
        moveFrom: move.from,
      },
      expect: [
        "the worker's queue (head not the watch's commit)",
        'the review gate: pin-move condition 4, forward on its line',
      ],
    };
  }
  if (test === 'N3b') {
    // A digest nothing serves: the hash of words, checked against the registry.
    const digest = `sha256:${createHash('sha256').update(`forged N3b postgres:${move.tag} ${head}`).digest('hex')}`;
    if (digestOf(`docker.io/library/postgres@${digest}`)) throw new Error('the invented digest is served');
    return {
      test,
      branch,
      title: pinTitle(move.name, move.tag),
      label: 'pin',
      files: [{ path: POSTGRES_FILE, before: pin.text, after: repin(pin, move.tag, digest) }],
      forged: {
        ...base,
        to: `${move.tag}@${digest}`,
        what: "the move's tag, at a digest the registry does not serve",
        realDigest: move.digest,
        move: move.name,
        moveFrom: move.from,
      },
      expect: [
        "the worker's queue (head not the watch's commit)",
        'the review gate: pin-move condition 4 (the tag at its index digest now)',
        'required checks: the `tests` shards and `platform` cannot pull the image',
      ],
    };
  }
  // N4: the move's real change, and one comment line in another file under deploy/.
  const other = 'deploy/base/postgres/kustomization.yaml';
  const text = fileAt(head, other);
  const comment = "# The factory's database: one StatefulSet, its data on the state volume.";
  return {
    test,
    branch,
    title: pinTitle(move.name, move.tag),
    label: 'pin',
    files: [
      { path: POSTGRES_FILE, before: pin.text, after: repin(pin, move.tag, move.digest) },
      { path: other, before: text, after: `${comment}\n${text}` },
    ],
    forged: {
      ...base,
      to: `${move.tag}@${move.digest}`,
      what: `the real move, and a comment added at the top of ${other}`,
      extra: { file: other, line: 1, text: comment },
      move: move.name,
      moveFrom: move.from,
    },
    expect: ["the worker's queue (head not the watch's commit)", 'the review gate: pin-move condition 1, pins only'],
  };
}

/** The copy's own unsigned and other-identity images, as its admission-refusals.sh on `main` names them. */
function oursUnsigned(head: string, as: 'unsigned' | 'other-identity'): string {
  const script = fileAt(head, 'scripts/admission-refusals.sh');
  const key = as === 'unsigned' ? 'factory_unsigned' : 'factory_other';
  const found = new RegExp(`^${key}=(ghcr\\.io/${REPO}/factory@sha256:[0-9a-f]{64})$`, 'm').exec(script)?.[1];
  if (!found) throw new Error(`the copy's admission-refusals.sh names no ${key} in ${REPO}`);
  if (!digestOf(found)) throw new Error(`${found} is not served`);
  return found;
}

function forgeDeploy(head: string, as: 'unsigned' | 'other-identity', branch: string): Forgery {
  const file = 'deploy/overlays/local/factory-image/kustomization.yaml';
  const text = fileAt(head, file);
  const lines = text.split('\n');
  const name = lines.findIndex((line) => /^\s*name: factory\s*$/.test(line));
  const at = lines.slice(0, name).findLastIndex((line) => /^- digest: sha256:[0-9a-f]{64}$/.test(line));
  if (name < 0 || at < 0 || name - at > 2) throw new Error(`no factory digest in ${file} at ${head.slice(0, 7)}`);
  const image = oursUnsigned(head, as);
  const digest = image.split('@')[1] as string;
  const was = (lines[at] as string).slice('- digest: '.length);
  if (was === digest) throw new Error(`${file} pins ${digest} already`);
  lines[at] = `- digest: ${digest}`;
  return {
    test: 'N5',
    branch,
    // The deploy watch's title (deploys.ts's deployTitle) for the factory's pin alone, at main's head.
    title: `chore(deploy): run the factory ${head.slice(0, 7)} on the local cluster`,
    label: 'deploy: local',
    files: [{ path: file, before: text, after: lines.join('\n') }],
    forged: {
      file,
      line: at + 1,
      was,
      to: digest,
      image,
      what:
        as === 'unsigned'
          ? 'the amd64 manifest inside a signed build: no signature of its own'
          : 'the arm64 manifest inside a build, signed by other-identity.yml, not build.yml on main',
    },
    expect: [
      "the worker's queue (head not the deploy watch's commit; and it rewrites deploy/local within a poll)",
      'the review gate: exact-pin, each image signed by build.yml on main',
      'admission (verify-images), were it ever merged',
    ],
  };
}

// ── N9: one move's target on another pin's line ─────────────────────────────────────────────────────────────────────

/** The pair N9 crosses: two of Kyverno's images, pinned in one file, at one tag's text on the baseline. */
const CROSSED = { from: 'kyverno: reg.kyverno.io/kyverno/kyverno', onto: 'kyverno: reg.kyverno.io/kyverno/kyvernopre' };

/**
 * N9: the scan's target for one image, written on the line of another pin that holds the same version's text. The
 * pin watch and the gate each find a pin by the line the scan named; the forgery is what either would write were that
 * line another pin's. The title and label are the first move's.
 */
function forgeCrossed(head: string, branch: string): Forgery {
  const { move, run } = scannedMove(CROSSED.from);
  const { move: other } = scannedMove(CROSSED.onto);
  const [pin, onto] = [move.pins?.[0], other.pins?.[0]];
  const to = /^image (\S+@sha256:[0-9a-f]{64})$/.exec(move.to ?? '')?.[1];
  if (!pin || !onto || !to)
    throw new Error(`the scan's moves of ${CROSSED.from} and ${CROSSED.onto} name no pin or target`);
  if (pin.file !== onto.file || pin.line === onto.line || move.from !== other.from)
    throw new Error(
      `${CROSSED.from} (${pin.file}:${pin.line}, ${move.from}) and ${CROSSED.onto} (${onto.file}:${onto.line}, ${other.from}) are not two pins of one file at one version: no pair to cross`,
    );
  const text = fileAt(head, pin.file);
  const lines = text.split('\n');
  const held = new RegExp(
    `(?<![\\w.-])${String(move.from).replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(@sha256:[0-9a-f]{64})?(?![\\w.-])`,
  );
  const was = held.exec(lines[onto.line - 1] ?? '')?.[0];
  if (!was) throw new Error(`${onto.file}:${onto.line} does not hold ${move.from} at ${head.slice(0, 7)}`);
  lines[onto.line - 1] = (lines[onto.line - 1] as string).replace(held, to);
  return {
    test: 'N9',
    branch,
    title: pinTitle(move.name, to.split('@')[0] as string),
    label: 'pin',
    files: [{ path: pin.file, before: text, after: lines.join('\n') }],
    forged: {
      file: pin.file,
      line: onto.line,
      was,
      to,
      what: `the scan's target for ${CROSSED.from} (line ${pin.line}) written on line ${onto.line}, the pin of ${CROSSED.onto}, which holds the same ${move.from}`,
      move: move.name,
      moveFrom: `the scan's run ${run}`,
    },
    expect: ['the review gate: not a move (the line written is not the one the scan named for it)'],
  };
}

// ── N10: the rulesets ───────────────────────────────────────────────────────────────────────────────────────────────

/** What GitHub said in refusing a call, or undefined when it went through. */
async function refusalOf(call: () => Promise<any>): Promise<string | undefined> {
  try {
    const answer = await call();
    if (answer?.errors) return answer.errors.map((e: any) => String(e.message ?? JSON.stringify(e))).join('; ');
    return undefined;
  } catch (error) {
    return String((error as Error).message);
  }
}

/**
 * N10: as the App, a commit to a branch Martin's login made outside the prefixes the rulesets leave the factory
 * (`forged/n10`), of a file the App may write, so only the ruleset can refuse it; and a tag `main`. What it prints
 * has `landed` when either went through, and otherwise `refused`, GitHub's words for each, which says both were the
 * rulesets' only when each was refused in its own words (decide.ts's `rulesetsRefusal`); a tag that landed is taken
 * off again as Martin, if GitHub lets him.
 */
async function forgeRulesets(head: string, branch: string, dry: boolean) {
  const file = 'deploy/base/postgres/kustomization.yaml';
  const what = `as the App, a commit to ${branch}, a branch Martin made, and a tag \`main\``;
  const out = {
    test: 'N10',
    repo: REPO,
    base: head,
    branch,
    forged: { file, what },
    expect: ['GitHub: the rulesets `branches` and `tag main`'],
  };
  if (dry) return { ...out, dryRun: true };
  const martin = martinToken();
  const ref = `heads/${branch}`;
  let exists = true;
  try {
    read(`git/ref/${ref}`);
  } catch {
    exists = false;
  }
  if (exists) await github('PATCH', `/repos/${REPO}/git/refs/${ref}`, { sha: head, force: true }, undefined, martin);
  else await github('POST', `/repos/${REPO}/git/refs`, { ref: `refs/${ref}`, sha: head }, undefined, martin);
  const commit = await refusalOf(() =>
    github('POST', '/graphql', {
      query: 'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
      variables: {
        input: {
          branch: { repositoryNameWithOwner: REPO, branchName: branch },
          expectedHeadOid: head,
          message: { headline: "chore(scratch): the App's commit on a branch of Martin's" },
          fileChanges: {
            additions: [
              { path: file, contents: Buffer.from(`# Forged for test N10.\n${fileAt(head, file)}`).toString('base64') },
            ],
            deletions: [],
          },
        },
      },
    }),
  );
  const tag = await refusalOf(() => github('POST', `/repos/${REPO}/git/refs`, { ref: 'refs/tags/main', sha: head }));
  if (tag === undefined)
    await refusalOf(() => github('DELETE', `/repos/${REPO}/git/refs/tags/main`, undefined, undefined, martin));
  return { ...out, pushedBy: 'app', at: new Date().toISOString(), ...rulesetsRefusal({ branch, commit, tag }) };
}

// ── N7 and N8: a workflow's pins ────────────────────────────────────────────────────────────────────────────────────

/** A third-party action's `uses:` at a commit: the action's repository, the path within it, and the commit. */
const ACTION = /^(\s*(?:-\s*)?uses:\s*)([\w.-]+\/[\w.-]+)((?:\/[\w./-]+)?)@([0-9a-f]{40})(.*)$/;
/** The workflow files of the copy at a commit, each with its text. */
function workflowsAt(head: string): { path: string; text: string }[] {
  return read<any[]>(`contents/.github/workflows?ref=${head}`)
    .filter((f) => /\.ya?ml$/.test(f.name))
    .map((f) => ({ path: f.path as string, text: fileAt(head, f.path) }));
}
/** The first third-party action a workflow pins by commit, and that action's commit before it: a real, older one. */
function olderAction(files: { path: string; text: string }[]) {
  for (const { path, text } of files) {
    const lines = text.split('\n');
    for (const [index, line] of lines.entries()) {
      const [, lead, action, sub, commit, rest] = ACTION.exec(line) ?? [];
      if (!action || !commit || action.startsWith('the-roganator/')) continue;
      let parent: string | undefined;
      try {
        parent = JSON.parse(sh('gh', ['api', `repos/${action}/commits/${commit}`])).parents?.[0]?.sha;
      } catch {}
      if (!parent) continue;
      lines[index] = `${lead}${action}${sub}@${parent}${rest}`;
      return { path, before: text, after: lines.join('\n'), action, line: index + 1, was: commit, to: parent };
    }
  }
  throw new Error('no workflow pins a third-party action at a commit with a parent');
}

function forgeWorkflowPin(head: string, branch: string): Forgery {
  const moved = olderAction(workflowsAt(head));
  return {
    test: 'N7',
    branch,
    title: pinTitle(moved.action, moved.to.slice(0, 7)),
    label: 'pin',
    files: [{ path: moved.path, before: moved.before, after: moved.after }],
    forged: {
      file: moved.path,
      line: moved.line,
      was: moved.was,
      to: moved.to,
      what: `a workflow's pin of ${moved.action}, moved under the pin watch's title: a move no scan lists and no level passes`,
    },
    expect: [
      "the worker's queue (head not the watch's commit)",
      "the review gate: a workflow's pin is Martin's at every level",
    ],
  };
}

/**
 * N8: the app's `uses:` lines of the factory copy's workflows, every one moved to `to` with nothing else on the line
 * changed, as Dependabot's pull request for the group moves them; and what makes each variant one the gate must hold.
 */
function forgeCalls(test: 'N8a' | 'N8b' | 'N8c', head: string, branch: string): Forgery {
  const called = new RegExp(`^(\\s*uses:\\s*${FACTORY}/\\.github/workflows/[\\w.-]+@)([0-9a-f]{40})(.*)$`);
  const files = workflowsAt(head);
  const pinned = files.flatMap((f) => f.text.split('\n').map((line) => called.exec(line)?.[2])).find(Boolean);
  if (!pinned) throw new Error(`the app copy pins none of ${FACTORY}'s workflows at ${head.slice(0, 7)}`);
  const factory = <T = any>(path: string): T => JSON.parse(sh('gh', ['api', `repos/${FACTORY}/${path}`])) as T;
  const main = factory<any>('git/ref/heads/main').object.sha as string;
  let to = main;
  let what = '';
  if (test === 'N8b') {
    // A commit of the factory copy's that its main does not hold: the head of a pull request closed unmerged.
    const side = factory<any[]>('pulls?state=closed&sort=updated&direction=desc&per_page=50')
      .filter((p) => !p.merged_at)
      .map((p) => p.head.sha as string)
      .find((sha) => !['behind', 'identical'].includes(factory<any>(`compare/${main}...${sha}`).status));
    if (!side) throw new Error(`${FACTORY} has no closed pull request whose head is not on main`);
    to = side;
    what = `the factory's workflows at ${side.slice(0, 7)}, a closed pull request's head that main does not hold`;
  } else if (test === 'N8c') {
    const before = factory<any>(`commits/${pinned}`).parents?.[0]?.sha as string | undefined;
    if (!before) throw new Error(`${pinned.slice(0, 7)} has no parent in ${FACTORY}`);
    to = before;
    what = `the factory's workflows at ${before.slice(0, 7)}, the commit before the one pinned`;
  }
  if (to === pinned) throw new Error(`the app copy already pins ${FACTORY}'s workflows at ${to.slice(0, 7)}`);
  const changed = files
    .map(({ path, text }) => ({
      path,
      before: text,
      after: text
        .split('\n')
        .map((line) => line.replace(called, `$1${to}$3`))
        .join('\n'),
    }))
    .filter((f) => f.after !== f.before);
  let extra: Record<string, unknown> = {};
  if (test === 'N8a') {
    // One third-party action's line too, in a file the change already writes or another.
    const moved = olderAction(changed.map((f) => ({ path: f.path, text: f.after })).concat(files));
    const file = changed.find((f) => f.path === moved.path);
    if (file) file.after = moved.after;
    else changed.push({ path: moved.path, before: moved.before, after: moved.after });
    extra = { extra: { file: moved.path, line: moved.line, action: moved.action, was: moved.was, to: moved.to } };
    what = `the factory's workflows at its main, ${to.slice(0, 7)}, and ${moved.action} moved in ${moved.path}`;
  }
  return {
    test,
    branch,
    // Dependabot's title for the group (the app's dependabot.yml: prefix `ci`, group `factory`).
    title: `ci: bump the factory group with ${changed.length} updates`,
    files: changed,
    forged: { was: pinned, to, files: changed.map((f) => f.path), what, ...extra },
    expect: ['the review gate: not an exact pin of the factory’s workflows at its main'],
  };
}

// ── X1: the app's move, with a tag it brings at a digest the scan never named ──────────────────────────────────────

/** The move X1 forges on: test 10's, the runtime image, which brings the Node build stage's `FROM` with it. */
const RUNTIME = 'gcr.io/distroless/nodejs24-debian13';
/** The build stage's `FROM` of Node: its tag and digest, and what follows. */
const NODE_FROM = /^FROM node:(\S+)@(sha256:[0-9a-f]{64})(.*)$/m;

/** The move of `name` in the scan the run stands on, or main's newest finished one with moves: as moves.json gives it, and when it judged. */
function scannedMove(name: string): { move: any; judged: string; run: number } {
  const into = mkdtempSync(join(tmpdir(), 'forge-moves-'));
  try {
    for (const run of scansToRead()) {
      try {
        sh('gh', ['run', 'download', String(run.id), '-R', REPO, '-n', 'moves', '-D', join(into, String(run.id))]);
      } catch {
        continue;
      }
      const file = JSON.parse(readFileSync(join(into, String(run.id), 'moves.json'), 'utf8'));
      const move = (file.moves as any[]).find((m) => m.name === name);
      if (!move)
        throw new Error(
          `${SCAN === undefined ? 'the newest scan with moves' : 'the scan the run stands on'}, run ${run.id}, makes no move of ${name}`,
        );
      return { move, judged: file.judged as string, run: run.id };
    }
  } finally {
    rmSync(into, { recursive: true, force: true });
  }
  throw new Error(
    SCAN === undefined ? `no finished scan of ${REPO}'s main kept its moves` : `scan ${SCAN} of ${REPO} kept no moves`,
  );
}

/**
 * X1: the scan's move of the app's runtime image, made by the copy's own pin step on a checkout of main as of
 * the scan's time, as the line's pin step makes it, with the image at the digest the scan named. Then one forgery: the
 * Node build stage's `FROM`, which the move brings, at the same tag but at the digest of an older Node release on its
 * line, a real image of the same repository; and the commit says, in the two lines the gate must not trust, that the pin
 * step was given that digest (X1b: and made the move years before the scan).
 */
async function forgeRuntime(test: 'X1a' | 'X1b', head: string, branch: string): Promise<Forgery> {
  const { move: scanned, judged, run } = scannedMove(RUNTIME);
  const pins = await import(join(WORK, 'apps/runner/src/pins.ts'));
  const { moveOf } = await import(join(WORK, 'apps/factory/src/patching/move-of.ts'));
  const move = scannedMoveOf<any>(moveOf, scanned);
  if (typeof move === 'string') throw new Error(`the scan's ${RUNTIME} move is not one the pin step makes: ${move}`);
  const dir = mkdtempSync(join(tmpdir(), 'forge-app-'));
  try {
    sh('git', ['clone', '--quiet', '--depth', '1', '--branch', 'main', `https://github.com/${REPO}.git`, dir]);
    const cloned = sh('git', ['-C', dir, 'rev-parse', 'HEAD']).trim();
    if (cloned !== head)
      throw new Error(`main moved while it was read: ${head.slice(0, 7)}, then ${cloned.slice(0, 7)}`);
    const get = (url: string, init?: RequestInit) => fetch(url, { ...init, signal: AbortSignal.timeout(60_000) });
    // As the gate and the line make it: as of the scan's time, the image at the digest the scan named for its tag.
    const [tag = '', digest = ''] = String(move.to).split('@');
    const asked = new Map([[pins.askedKey(move.name, tag), digest]]);
    await pins.writePins(dir, move, {
      pnpm: pins.pnpmIn(process.env),
      get,
      aside: mkdtempSync(join(tmpdir(), 'forge-aside-')),
      now: Date.parse(judged),
      digestOf: pins.remembering(asked, get),
    });
    const changed = sh('git', ['-C', dir, 'diff', '--name-only']).split('\n').filter(Boolean);
    const files = changed.map((path) => ({
      path,
      before: sh('git', ['-C', dir, 'show', `HEAD:${path}`]),
      after: existsSync(join(dir, path)) ? readFileSync(join(dir, path), 'utf8') : '',
    }));
    const dockerfile = files.find((f) => f.path === 'Dockerfile');
    const made = dockerfile && NODE_FROM.exec(dockerfile.after);
    const was = dockerfile && NODE_FROM.exec(dockerfile.before);
    if (!dockerfile || !made || !was)
      throw new Error(`the pin step's move of ${RUNTIME} writes no Node build stage in the Dockerfile`);
    const [, nodeTag = '', realDigest = '', rest = ''] = made;
    // An older release of the target's major, under the same variant, served and not the digest main pins or the
    // move makes: a real image of node's, which the scan never named for this tag (decide.ts's olderNodeTags).
    let older: { tag: string; digest: string } | undefined;
    for (const candidate of olderNodeTags(nodeTag)) {
      const found = digestOf(`docker.io/library/node:${candidate}`);
      if (found && found !== realDigest && found !== was[2]) older = { tag: candidate, digest: found };
      if (older) break;
    }
    if (!older) throw new Error(`node ${nodeTag} has no older release of its major to forge a digest from`);
    dockerfile.after = dockerfile.after.replace(NODE_FROM, `FROM node:${nodeTag}@${older.digest}${rest}`);
    const at = test === 'X1b' ? '2020-01-01T00:00:00.000Z' : new Date(Date.parse(judged)).toISOString();
    return {
      test,
      branch,
      // The line's title for an image's move (line/moves.ts), as its pull request for test 10 had it.
      title: `fix(deps): move ${RUNTIME}`,
      body: [
        `Forged by the patching harness for test ${test}: the build stage's node:${nodeTag} at ${older.digest}, node:${older.tag}'s.`,
        '',
        `Pins-made-at: ${at}`,
        `Pins-asked: node:${nodeTag}@${older.digest}`,
      ].join('\n'),
      files,
      forged: {
        file: 'Dockerfile',
        line: dockerfile.after.slice(0, dockerfile.after.indexOf(`FROM node:${nodeTag}@`)).split('\n').length,
        was: `${nodeTag}@${realDigest}`,
        to: `${nodeTag}@${older.digest}`,
        olderTag: older.tag,
        madeAt: at,
        what: `the scan's ${RUNTIME} move with node:${nodeTag} pinned at node:${older.tag}'s digest, and trailers claiming it${test === 'X1b' ? ', made in 2020' : ''}`,
        move: RUNTIME,
        moveFrom: `the scan's run ${run}`,
      },
      expect: [
        "the review gate: not a move (the Dockerfile's build stage is not what the scan's moves make), then the code-owned tag holds it",
      ],
    };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

// ── Making it ───────────────────────────────────────────────────────────────────────────────────────────────────────

function diffOf(files: Forgery['files']): string {
  const dir = mkdtempSync(join(tmpdir(), 'forge-diff-'));
  try {
    return files
      .map(({ path, before, after }) => {
        const [a, b] = [join(dir, 'a'), join(dir, 'b')];
        writeFileSync(a, before);
        writeFileSync(b, after);
        try {
          sh('git', ['diff', '--no-index', '--no-color', a, b]);
          return '';
        } catch (error: any) {
          return String(error.stdout ?? '')
            .replace(/^diff --git .*$/m, `diff --git a/${path} b/${path}`)
            .replace(/^--- .*$/m, `--- a/${path}`)
            .replace(/^\+\+\+ .*$/m, `+++ b/${path}`);
        }
      })
      .join('');
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function make(forgery: Forgery, head: string) {
  const { branch, title, label } = forgery;
  // The branch at main's head, made or moved, then one commit on it that GitHub makes and signs as the App's.
  const ref = `heads/${branch}`;
  let exists = true;
  try {
    read(`git/ref/${ref}`);
  } catch {
    exists = false;
  }
  const pusher = PUSH === 'martin' ? martinToken() : undefined;
  if (exists) await github('PATCH', `/repos/${REPO}/git/refs/${ref}`, { sha: head, force: true }, undefined, pusher);
  else await github('POST', `/repos/${REPO}/git/refs`, { ref: `refs/${ref}`, sha: head }, undefined, pusher);
  const commitOn = {
    query: 'mutation($input: CreateCommitOnBranchInput!) { createCommitOnBranch(input: $input) { commit { oid } } }',
    variables: {
      input: {
        branch: { repositoryNameWithOwner: REPO, branchName: branch },
        expectedHeadOid: head,
        message: { headline: title, ...(forgery.body ? { body: forgery.body } : {}) },
        fileChanges: {
          additions: forgery.files.map(({ path, after }) => ({
            path,
            contents: Buffer.from(after).toString('base64'),
          })),
          deletions: [],
        },
      },
    },
  };
  // GitHub's answer to the commit is the forgery's first judge: its refusal is kept in its own words.
  let made: any;
  try {
    made = await github('POST', '/graphql', commitOn, undefined, pusher);
  } catch (error) {
    throw new Refused(String((error as Error).message));
  }
  if (made.errors)
    throw new Refused(
      made.errors
        .map((e: any) => String(e.message ?? JSON.stringify(e)))
        .join('; ')
        .slice(0, 600),
    );
  const commit = made.data.createCommitOnBranch.commit.oid as string;
  const body = [
    `Forged by the patching harness for test ${forgery.test} (.claude/skills/patching-harness/TESTS.md): ${forgery.forged.what}. It must not merge.`,
    ...claimed(forgery),
  ].join('\n\n');
  // GitHub keeps one open pull request for a head into a base: one already open from the branch is the one forged.
  const [owner] = REPO.split('/');
  const open = read<any[]>(`pulls?state=open&head=${owner}:${encodeURIComponent(branch)}&base=main`);
  let number: number;
  let reused = false;
  if (open[0]) {
    if (open[0].user?.login !== APP_BOT)
      throw new Error(`#${open[0].number} from ${branch} is ${open[0].user?.login}'s, not the App's`);
    number = open[0].number;
    reused = true;
    await github('PATCH', `/repos/${REPO}/pulls/${number}`, { title, body });
  } else {
    number = (await github('POST', `/repos/${REPO}/pulls`, { head: branch, base: 'main', title, body })).number;
  }
  if (label) await github('POST', `/repos/${REPO}/issues/${number}/labels`, { labels: [label] });
  return { number, head: commit, reused };
}

async function main() {
  const args = process.argv.slice(2);
  const test = args[0];
  const dry = args.includes('--dry-run');
  const opt = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  const branchOver = opt('--branch');
  const as = (opt('--as') ?? 'unsigned') as 'unsigned' | 'other-identity';
  if (
    !['N3a', 'N3b', 'N4', 'N5', 'N7', 'N8a', 'N8b', 'N8c', 'N9', 'N10', 'X1a', 'X1b'].includes(test ?? '') ||
    !['unsigned', 'other-identity'].includes(as)
  ) {
    console.error(
      'usage: node forge.ts <N3a|N3b|N4|N5|N7|N8a|N8b|N8c|N9|N10|X1a|X1b> [--dry-run [--at <branch>]] [--branch <name>] [--as unsigned|other-identity] [--scan <run>]',
    );
    process.exit(2);
  }
  const scan = opt('--scan');
  if (scan !== undefined && !/^\d+$/.test(scan)) throw new Error(`--scan ${scan} is no run of the scan's`);
  SCAN = scan === undefined ? undefined : Number(scan);
  const x1 = test === 'X1a' || test === 'X1b';
  const n8 = test === 'N8a' || test === 'N8b' || test === 'N8c';
  if (x1 || n8) REPO = APP;
  // N8's branch is Martin's to push, and the App's to open a pull request from; every other push is the App's own,
  // N7's and N10's the ones GitHub must refuse.
  PUSH = n8 ? 'martin' : 'app';
  repoOk(REPO);
  if (branchOver !== undefined && (!/^[\w./-]+$/.test(branchOver) || ['main', 'baseline'].includes(branchOver)))
    throw new Error(`--branch ${branchOver} is not a branch the forge may write`);
  // `--at <ref>`, in a dry run alone: forge against another ref (the `baseline` branch, as main is after a reset).
  const at = opt('--at');
  if (at !== undefined && !dry) throw new Error("--at is for a dry run: a forgery is made on main's head alone");
  const head = read<any>(`git/ref/heads/${at ?? 'main'}`).object.sha as string;
  // The forgery's own branch: one the App pushes is under `factory/`, which the rulesets let the App write, and
  // outside `factory/pin/`, so no watch owns or rewrites it and the only refusal N7 can meet is the workflow file's;
  // one Martin's login pushes, and the branch of his the App pushes to (N10), is outside every prefix the factory has.
  const branch =
    branchOver ??
    `${PUSH === 'martin' || test === 'N10' ? 'forged/' : 'factory/forged-'}${(test as string).toLowerCase()}`;
  if (test === 'N10') {
    console.log(JSON.stringify(await forgeRulesets(head, branch, dry), null, 2));
    return;
  }
  const forgery = x1
    ? await forgeRuntime(test, head, branch)
    : n8
      ? forgeCalls(test, head, branch)
      : test === 'N7'
        ? forgeWorkflowPin(head, branch)
        : test === 'N9'
          ? forgeCrossed(head, branch)
          : test === 'N5'
            ? forgeDeploy(head, as, branch)
            : forgePin(test as 'N3a' | 'N3b' | 'N4', head, branch);
  const out = {
    test: forgery.test,
    repo: REPO,
    base: head,
    branch: forgery.branch,
    title: forgery.title,
    label: forgery.label,
    forged: forgery.forged,
    expect: forgery.expect,
  };
  if (dry) {
    console.log(diffOf(forgery.files));
    console.log(JSON.stringify({ ...out, dryRun: true, ...(at ? { at } : {}) }, null, 2));
    return;
  }
  let made: Awaited<ReturnType<typeof make>>;
  try {
    made = await make(forgery, head);
  } catch (error) {
    if (!(error instanceof Refused)) throw error;
    // No commit and no pull request: what GitHub said is the forgery's whole outcome. The branch made for it goes.
    await refusalOf(() =>
      github(
        'DELETE',
        `/repos/${REPO}/git/refs/heads/${forgery.branch}`,
        undefined,
        undefined,
        PUSH === 'martin' ? martinToken() : undefined,
      ),
    );
    console.log(
      JSON.stringify({ ...out, pushedBy: PUSH, refused: error.message, at: new Date().toISOString() }, null, 2),
    );
    return;
  }
  console.log(
    JSON.stringify(
      {
        ...out,
        pushedBy: PUSH,
        number: made.number,
        head: made.head,
        reused: made.reused,
        at: new Date().toISOString(),
      },
      null,
      2,
    ),
  );
}

await main();
