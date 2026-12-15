/**
 * Each open finding's deadline, worked out on every run from what the scan read, the registries and the days the last
 * run kept; and the run's verdict on them. With `--state <default branch>`, a run that writes reads those days from the
 * state the newest earlier run kept, sealed, as its artifact (state.ts, ADR 0026), and seals the next beside what it
 * uploads; any other run, and one that finds no state it can open, reads them from code scanning's alerts, which hold
 * the same. With `--memo`, the registries' and the releases' answers are asked once a day and kept in that file for the
 * day's other runs (memo.ts); Trivy on the scan's database is read every run.
 *
 *     node apps/factory/src/vulnerabilities/deadlines.ts <scan's out dir> --checkout <dir> --trivy-pin <Dockerfile>
 *       (--write [--state <default branch>] | --prove) [--memo <file> [--memo-day <YYYY-MM-DD>]]
 *
 * `--state` takes the key from SCAN_STATE_KEY and the run from GITHUB_RUN_ID, and fails before it reads anything
 * without them.
 *
 * - **Severity** is the higher of Trivy's and the publisher's (`Finding.publisher`: Trivy's `VendorSeverity` for the
 *   advisory's own source, or Node's own rating for Node's).
 * - **A fix waits its days** (`waited`; policy/vulnerabilities.ts's `WAITS`): those of the worst finding its release
 *   is the fix of on its pin, by Trivy's own rating, a Critical's 1, a High's 3, anything else 7, and 14 across a
 *   major that clears no Critical. A kind of pin differs only in the day the count starts from.
 * - **The fix is installable** once the first fixed version has waited its days from its publish time in npm's
 *   registry, and never inside the scanned repository's `minimumReleaseAge` (pnpm's default of a day where it sets
 *   none), for an npm package of ours: a lockfile's, or one in an image of ours that a lockfile of ours resolves at
 *   that version. For Node, once the first patched release in Node's release index has waited its days, where
 *   `mise.toml` pins Node. For a tool mise pins, once a release in its range without the finding has: the newest that
 *   has waited, or the oldest where none has (`byAge`). For anything else in an
 *   image (an operating system's package, a binary it ships), from the creation of the newest image on the line of the pin that brings it (the runtime stage of its Dockerfile, for an
 *   image of ours), found as `scripts/ci-images.sh`'s `newest` finds it, or the tag's current image for a tag that is
 *   not a version, once that image no longer has the finding and is better than the pin (`fewer`: fewer at the worst
 *   severity where their counts differ, the excepted left out of both), or of the newest below it on the line that is, three
 *   tried at most; an image that runs Node only once the Node it runs is the release `mise.toml` pins, or a later one
 *   that has waited the image's days from its own release, as the pin step moves Node with it. k3s's node image is
 *   fixed by a release, not a tag: a published one after the pin on its Kubernetes minor (`k3sLine`) whose image is
 *   such a fix, its days counted from its publication, chosen by age as a tool's is. An image that arrives only with
 *   a k3s release is installable once the first k3s release after the pin on its Kubernetes minor (its node image's
 *   tags) whose `k3s-images.txt` lists a copy without the finding has waited its days from its publication. In an image of ours, only what its runtime stage's image
 *   has comes that way; anything else its Dockerfile adds, but an npm package, has no fix to count from. A package in
 *   several versions is installable once every copy's fix is, and Node's fix is a release on the major installed. Only
 *   an image with such a finding that Trivy says is fixed has its line's newest scanned, each once, and nothing is
 *   uploaded for it; a newest that gives no time it was made (a reproducible build says 1970) is installable from the
 *   day the scan first saw it without the finding, which the state keeps. A chart's version is a fix on the same
 *   terms: the image it runs has not the finding and is better than the pin's. Where a release has not the finding
 *   and none is better, there is no fix that day, the last run's is not kept, and the log names the pin. A fix kept
 *   from the last run whose release its registry no longer lists, or whose digest it no longer serves, asked for by
 *   the digest, is dropped. While no fix is installable there is no deadline.
 * - **An image's or a chart's fix waits from the scan's first sight**: it is installable only once the scan has known
 *   the image's digest, or the chart's version, for its days (state.ts's `contentWaits`), since both are whatever
 *   their publisher pushed last; where today's is too new, the newest the last runs found for the finding that has
 *   waited stands in, while its registry still lists its tag and serves its digest, or today's waits; and with no
 *   state to read the wait starts that day.
 * - **A fix that exists and is no move today** is said in `moves.json`'s `waiting` (moves.ts), by its pin: one that
 *   has not waited its days (an image's, a chart's, a tool's, Node's or k3s's; never a lockfile's, which the file
 *   withholds), with its target and when it comes due, and one whose releases are no better than the pin
 *   (`heldOf`); with each routine update of an image that waits for its content alone (routine.ts). The state names
 *   each such result's place there, with the targets it waits for and their days (`waits`), and a routine update's
 *   release (`routine`), so a reader holds to it each place, each count, each wait for content's target and day, and
 *   each routine update's pin and target; the rest of an entry is the artifact's alone (scanning.ts's `waitingOf`).
 * - **The clock starts** on the later of the fix being installable and the day the finding was first seen: the day the
 *   state gives its place, or, read from the alerts, the creation of its alert; a finding with neither before today is
 *   first seen today. A rename keeps its clock: when an item is new to the list, and a finding of the same package and
 *   advisory belonged to an item no longer on it (in the state; or, in the alerts, one open still, or closed by the
 *   upload that made the new item's first alerts), the new finding takes that day. An exception's expiry does
 *   not restart it: an excepted finding's alert is dismissed, not closed, and keeps its day. Critical 2 days, High 7,
 *   Medium 30, Low 90; a finding no source rates takes Low's. An excepted finding has no deadline.
 * - **The run fails** on a new High or Critical with a fix installable, on one due within a day, and on one past its
 *   deadline, after the upload, so a new finding's alert exists. New is first seen today, or, for one first seen
 *   while its fix was inside its wait, the first run that finds that fix installable (`fixNew`). A new one with no
 *   fix yet is counted on its own and fails nothing, so a failed run always means a move not yet made. `--prove`, a
 *   proving run's, which uploads nothing, fails on none of them. The state and code scanning not read fail either, as
 *   an unread item fails the scan.
 * - **A source that does not answer** (npm, Node's index, an image line's tags, its newest image or its digest, a
 *   chart's versions, a tool's releases, a k3s release, an image's manifest) costs the results that asked it, and no
 *   others: each keeps the fix the last run gave it, and one with none has none that day, so a new High or Critical
 *   among them is not failed as new. So the run fails on the source itself, after the upload, naming it and counting
 *   the results judged without it (`ending`): everything is judged, uploaded and kept, and the day is still red.
 * - **An image Trivy could not read** (scan.ts's `unread`) has the last run's findings, carried from the state
 *   as that run judged them (`carried`), in the upload, the state and the moves; the run fails on it after the
 *   upload, naming it. Where they cannot be carried exactly, the run fails before anything is uploaded.
 *
 * After the findings' moves, the run lists each pin that is merely behind as a routine move (routine.ts), once its
 * release has waited: no lookup for it fails the run, and none changes a deadline, the verdict or a finding's move.
 *
 * The log and the step summary give counts alone, never a package or an advisory: by severity, and by overdue, due
 * within a day, within a week, later, and no fix. Node runs this with no dependencies, from a sparse checkout of this
 * repository; Trivy runs in its pinned image, as the scan runs it, on the scan's database.
 */
import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { appendFileSync, existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import * as POLICY from '../../../../policy/vulnerabilities.ts';
import { type Waits, waitDays } from '../../../../policy/vulnerabilities.ts';
import { retried } from '../gates/retry.ts';
import { type Alert, alertsIn, isOurs, realApi } from './alerts.ts';
import { judge as excepting, type Policy } from './exceptions.ts';
import { dayText, type Fix, type MoveTag, readFix, readTarget, type Target, targetText, writable } from './fixes.ts';
import { type Chart, identity, type Kind } from './inventory.ts';
import { counted, dayOf, type MemoCount, memoised, readMemo, writeMemo } from './memo.ts';
import {
  APP,
  type Context,
  type Counts,
  type DayCounts,
  furthest,
  type Held,
  isMajor,
  type Judged,
  type Move,
  moves,
  movesFile,
  table as movesTable,
  pinKey,
  pinsOf,
  publicMove,
  type ScannedImage,
  waiting,
} from './moves.ts';
import { satisfies } from './node.ts';
import { DIGEST, hasRegistry, repositoryOf, splitReference } from './reference.ts';
import { nodeInImage, PinsRefused, releasedAt, runsNode } from './registry.ts';
import { type Listing, type Lookups, recorded, routine, summary as routineSummary } from './routine.ts';
import {
  alertKey,
  type Finding,
  fingerprint,
  merge,
  messageOf,
  overLimits,
  type Sarif,
  SEVERITIES,
  type Severity,
  sarif,
} from './sarif.ts';
import {
  apiVersionsOf,
  type Handoff,
  imagesIn,
  isAnswer,
  PULL_WAITS,
  publisherOf,
  type ReadTarget,
  realTools,
  type TrivyReport,
  targetName,
  trivyPin,
} from './scan.ts';
import {
  contentWaits,
  fixOf,
  latest,
  openKept,
  readKey,
  readStateFix,
  realStateApi,
  STATE_FILE,
  STATE_KEY,
  STATE_VERSION,
  type State,
  StateError,
  type StateRoutine,
  type StateWait,
  seal,
  sightings,
  waitMs,
} from './state.ts';
import { compareTags, compareVersions, isPrerelease, majorOf } from './versions.ts';

export { compareVersions } from './versions.ts';

const run = promisify(execFile);
const DAY = 86_400_000;

/** How long a finding has from its clock's start, in days, by its severity. */
export const DAYS: Record<Severity, number> = { CRITICAL: 2, HIGH: 7, MEDIUM: 30, LOW: 90, UNKNOWN: 90 };

/** pnpm's own `minimumReleaseAge`, in minutes, where the repository sets none. */
const PNPM_DEFAULT_MINUTES = 24 * 60;

const NODE_INDEX = 'https://nodejs.org/dist/index.json';

/** The earliest time an image may say it was made: before it, the build set none (a reproducible one says 1970). */
export const EARLIEST = Date.parse('2000-01-01T00:00:00Z');

/** Trivy's types of an npm package. */
const NPM_TYPES = new Set(['pnpm', 'npm', 'yarn', 'node-pkg']);

/** k3s's node image, whose tags name its releases (`v1.37.1-k3s1` for `v1.37.1+k3s1`). */
export const K3S_IMAGE = 'rancher/k3s';

/**
 * The k3s releases after a pinned one on its line, oldest first, from the node image's tags (`v1.37.2-k3s1` is
 * `v1.37.2+k3s1`): the same Kubernetes minor, any build, no release candidate. Moving to another minor is an upgrade
 * of Kubernetes, not the fix.
 */
export function k3sLine(pinned: string, tags: string[]) {
  const [, minor] = /^(v\d+\.\d+)\.\d+\+k3s\d+$/.exec(pinned) ?? [];
  if (!minor) return [];
  const pinnedTag = pinned.replace('+k3s', '-k3s');
  return tags
    .filter((tag) => /^v\d+\.\d+\.\d+-k3s\d+$/.test(tag) && tag.startsWith(`${minor}.`))
    .filter((tag) => compareTags(tag, pinnedTag) > 0)
    .sort(compareTags)
    .map((tag) => tag.replace('-k3s', '+k3s'));
}

/** Whether two references name one repository, Docker Hub's written with its registry or without. */
const bareName = (reference: string) => reference.replace(/^docker\.io\/(library\/)?/, '');

/** Whether two references name one image: the same repository and tag (or digest). */
const sameImage = (a: string, b: string) => bareName(a) === bareName(b);

const sameRepository = (a: string, b: string) => {
  const bare = (reference: string) => repositoryOf(reference).replace(/^docker\.io\/(library\/)?/, '');
  return bare(a) === bare(b);
};

/** A k3s release's version, from the URL of its list of images (inventory.ts's `list`). */
export function k3sReleaseOf(list: string) {
  const version = /^https:\/\/github\.com\/k3s-io\/k3s\/releases\/download\/([^/]+)\/k3s-images\.txt$/.exec(list)?.[1];
  return version ? decodeURIComponent(version) : undefined;
}

/** What the deadlines are read from, so the tests give recorded answers instead. */
export interface Sources {
  /** When npm published a version of a package, or undefined when npm has no such version. */
  published(name: string, version: string): Promise<string | undefined>;
  /**
   * A package's releases in npm's registry, for a routine move (routine.ts): each version that is no prerelease and
   * not deprecated, with when it was published, and the version its `latest` tag names; undefined when npm has no
   * such package. Absent, no package is listed as behind.
   */
  versions?(name: string): Promise<PackageVersions | undefined>;
  /** Node's releases, from its release index: each version with its day. */
  releases(): Promise<{ version: string; date: string }[]>;
  /** Every tag of an image's repository. */
  tags(repository: string): Promise<string[]>;
  /** Trivy's report of an image. */
  image(reference: string): Promise<TrivyReport>;
  /** An image's index digest, as `scripts/ci-images.sh current` reads one: the SHA-256 of its raw manifest. */
  digest(reference: string): Promise<string>;
  /** An image's index digest, and every platform manifest it lists (none for a single manifest). */
  manifests(reference: string): Promise<{ digest: string; platforms: string[] }>;
  /**
   * An image's index digest, as `digest` gives it, asked with a HEAD, which no registry counts as a pull: for every
   * read that wants the digest alone. Absent, `digest` is asked.
   */
  served?(reference: string): Promise<string>;
  /** A chart's versions in its repository's index, each with when it was published. */
  chartVersions(repo: string, chart: string): Promise<{ version: string; created: string }[]>;
  /** A chart, rendered as the scan renders it, with its values files from the checkout. */
  render(chart: Chart, kubeVersion?: string): Promise<string>;
  /** A tool's releases, from its publisher's repository, as mise.lock names it, each with when it was published. */
  toolReleases(tool: string): Promise<{ version: string; published: string }[]>;
  /** Trivy's report of a tool's release, as mise.lock's download for linux-x64 at that version; none if not built. */
  tool(tool: string, version: string): Promise<TrivyReport | undefined>;
  /** A k3s release (`v1.37.2+k3s1`): when it was published, and the images its `k3s-images.txt` lists. */
  k3s(release: string): Promise<{ published: string; images: string[] } | undefined>;
  /** The Node release an image at a digest runs, as the pin step reads it, or undefined where it names none. */
  node(image: string, digest: string): Promise<string | undefined>;
  /** A file of the scanned checkout, or undefined. */
  file(path: string): string | undefined;
  /** The scan's alerts: open, dismissed, and closed as fixed. Read only when there is no state to read. */
  alerts(): Promise<Alert[]>;
  /**
   * The state the last scan kept (state.ts), opened, or why there is none to read: a run that holds no key (a proving
   * run), no run that kept one, or one that does not open. Absent, there is none.
   */
  state?(): Promise<{ state: State } | { none: string }>;
}

/** A package's releases, as `Sources.versions` gives them. */
export interface PackageVersions {
  latest?: string | undefined;
  versions: { version: string; published: string }[];
}

/** The higher of Trivy's rating and the publisher's. */
export function severityOf(finding: Pick<Finding, 'severity' | 'publisher'>): Severity {
  const { severity, publisher } = finding;
  return publisher && SEVERITIES.indexOf(publisher) < SEVERITIES.indexOf(severity) ? publisher : severity;
}

/** Keeps the higher of two severities under a key. */
function worst(rated: Map<string, Severity>, key: string, severity: Severity) {
  const seen = rated.get(key);
  if (seen === undefined || SEVERITIES.indexOf(severity) < SEVERITIES.indexOf(seen)) rated.set(key, severity);
}

/**
 * The first fixed version above what is installed, from Trivy's list of fixed versions, or undefined. Never a
 * pre-release, as a routine update's target never is: a fix one alone has is none yet.
 */
export function firstFixed(installed: string, fixed: string | undefined) {
  if (!fixed) return undefined;
  const [lowest] = installed.split(', ').filter(Boolean).sort(compareVersions);
  return fixed
    .split(/,\s*/)
    .map((version) => version.trim())
    .filter(
      (version) => /^v?\d/.test(version) && !isPrerelease(version) && (!lowest || compareVersions(version, lowest) > 0),
    )
    .sort(compareVersions)[0];
}

type Route = 'npm' | 'node' | 'image' | 'tool' | 'none';

/**
 * The targets each route gives a fix: a package's version through npm, Node's release, an image's pin moved (its
 * tag, a chart's version, k3s's release, or a line no longer built), a tool's release; and nothing where the fix has no
 * route. A fix the last run kept stands only on a route that gives its kind (`assess`): one kept through npm says
 * nothing of a copy of the package this run finds only in an image of ours, whose stage's pin it would be moved on.
 */
const ROUTE_TARGETS: Record<Route, readonly Target['kind'][]> = {
  npm: ['version'],
  node: ['version'],
  image: ['image', 'chart', 'k3s', 'unbuilt'],
  tool: ['tool'],
  none: [],
};

/** Whether a fix the last run kept fits the route this run takes to the result's fix; a result of no item, any. */
const fitsRoute = (route: Route | undefined, target: Target) =>
  route === undefined || ROUTE_TARGETS[route].includes(target.kind);

/** How a finding's fix reaches us: through npm, Node's releases, a newer image on its pin's line, or a tool's release. */
function routeOf(
  finding: Pick<Finding, 'type'>,
  kind: ReadTarget['kind'],
  fromBase = false,
  inLockfile = false,
  fromTool = false,
): Route {
  if (finding.type === 'node') return 'node';
  if (kind === 'lockfile') return 'npm';
  if (kind !== 'ours') return 'image';
  // An image of ours: what its runtime stage's image has comes with a newer one; an npm package a lockfile of ours
  // resolves, through npm; one a tool in mise.toml brings, with the tool's release; anything else its Dockerfile adds
  // itself, which no newer base brings, has no fix to count from.
  if (fromBase) return 'image';
  if (NPM_TYPES.has(finding.type) && inLockfile) return 'npm';
  return fromTool ? 'tool' : 'none';
}

/** A reference's name and tag, its digest left off. */
function nameAndTag(reference: string) {
  const { repository, tag } = splitReference(reference);
  return { repository, tag };
}

/**
 * The newest tag on a tag's line, as `scripts/ci-images.sh`'s `newest` finds it: the same first number, as many
 * numbers, and the same prefix (none or `v`) and suffix (24.21.0-alpine3.24 → 24.x.y-alpine3.24), the tag Dependabot
 * would move the pin to. Undefined for a tag that is not a version.
 */
export function newestOnLine(tag: string, tags: string[]) {
  const line = tagLine(tag);
  if (!line) return undefined;
  return tags
    .filter((each) => line.pattern.test(each))
    .sort(compareTags)
    .at(-1);
}

/**
 * What a pin's tag names now: for a version, the newest tag on its line (`newestOnLine`), and for any other tag, that
 * tag, whose image is what it names today; undefined for a pin with no tag. The one way a target is resolved: the scan
 * takes a fix from it, and the pin watch writes the target it names.
 */
export async function newestOf(pin: string, listTags: (repository: string) => Promise<string[]>) {
  const { repository, tag } = nameAndTag(pin);
  if (!tag) return undefined;
  // A version's newest on its line; any other tag, the image it names now.
  if (!tagLine(tag)) return { reference: `${repository}:${tag}`, tag, version: false };
  const latest = newestOnLine(tag, await listTags(repository)) ?? tag;
  return { reference: `${repository}:${latest}`, tag: latest, version: true };
}

/** A tag's line, or undefined for a tag that is not a version. */
function tagLine(tag: string) {
  const head = tag.split('-')[0] ?? '';
  const prefix = /^\D*/.exec(head)?.[0] ?? '';
  const version = head.slice(prefix.length);
  if (!/^v?$/.test(prefix) || !/^\d+(\.\d+)*$/.test(version)) return undefined;
  const suffix = tag.slice(prefix.length + version.length);
  const [major, ...rest] = version.split('.');
  const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return {
    prefix,
    pattern: new RegExp(`^${prefix}${major}${rest.map(() => '\\.[0-9]+').join('')}${literal(suffix)}$`),
  };
}

/** The image a Dockerfile's last stage is built on, following its stages back to the one that names an image. */
export function runtimeStage(dockerfile: string) {
  const joined = dockerfile.replace(/\\\r?\n/g, ' ');
  const stages: { image: string; alias?: string | undefined }[] = [];
  for (const line of joined.split('\n')) {
    const from = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i.exec(line);
    if (from?.[1]) stages.push({ image: from[1], alias: from[2]?.toLowerCase() });
  }
  let image = stages.at(-1)?.image;
  for (let hops = 0; image && hops < stages.length; hops++) {
    const earlier = stages.find((stage) => stage.alias === image?.toLowerCase());
    if (!earlier) return image;
    image = earlier.image;
  }
  return undefined;
}

/**
 * The Dockerfile that builds an image of ours, by the names `build.yml` gives them: `<name>` from `apps/<name>/Dockerfile`,
 * `<a>-<b>` from `apps/<a>/Dockerfile.<b>` or `apps/<b>/Dockerfile`, or the repository's own `Dockerfile`.
 */
export function dockerfileOf(image: string, exists: (path: string) => boolean) {
  const name = repositoryOf(image).split('/').at(-1) ?? '';
  const [a, ...b] = name.split('-');
  const rest = b.join('-');
  const candidates = [
    `apps/${name}/Dockerfile`,
    ...(rest ? [`apps/${a}/Dockerfile.${rest}`, `apps/${rest}/Dockerfile`] : []),
    'Dockerfile',
  ];
  return candidates.find(exists);
}

/** The parts of a finding, or an alert, that a clock is matched by: never its line, its version or its digest. */
interface Place {
  advisory: string;
  file: string;
  package: string;
  /** The item's repository: a lockfile's path, or an image's name without its tag or digest. */
  repository: string;
}

/** The digest `findingsOf` writes after an image's reference in its label, of any length, as it always was read. */
const LABEL_DIGEST = / \(sha256:[0-9a-f]+\)$/;
const itemOf = (label: string) => repositoryOf(label.replace(LABEL_DIGEST, ''));
const placeOf = (finding: Finding): Place => ({
  advisory: finding.advisory,
  file: finding.file,
  package: finding.package,
  repository: itemOf(finding.label),
});

/** An alert's place, read from its rule and its latest message (sarif.ts's `messageOf`), or undefined. */
function alertPlace(alert: Alert): Place | undefined {
  const advisory = alert.rule?.id ?? '';
  const text = alert.most_recent_instance?.message?.text ?? '';
  const file = alert.most_recent_instance?.location?.path ?? '';
  const space = text.indexOf(' ');
  const into = text.indexOf(' in ', space);
  const end = text.lastIndexOf(`: ${advisory} (`);
  if (!advisory || !file || space < 1 || into < 0 || end <= into) return undefined;
  return { advisory, file, package: text.slice(0, space), repository: itemOf(text.slice(into + 4, end)) };
}

/**
 * What a rename keeps: the package and the advisory, and the image's repository (a pin moved to another file), or that
 * it is a lockfile (one moved to another path). An image of another repository is another item, never a rename.
 */
const renameKey = (place: Place) =>
  JSON.stringify([place.package, place.advisory, place.repository === place.file ? 'lockfile' : place.repository]);

/**
 * How far from the next alert's making an alert may have closed and still be one upload's split of a result: code
 * scanning processes an upload's 20 categories one by one, so a result that moved category opens in one and closes in
 * another, a minute or more apart, either way round (seen: opened 20:38:29, closed 20:39:30). A real fix and the
 * finding's return are two uploads, each a scan of at least five minutes, and a day apart as the schedule runs them.
 */
const SPLIT = 10 * 60_000;

const placeKey = (place: Pick<Place, 'advisory' | 'file' | 'package' | 'repository'>) =>
  JSON.stringify([place.advisory, place.file, place.package, place.repository]);
const itemKey = (place: Pick<Place, 'file' | 'repository'>) => JSON.stringify([place.file, place.repository]);
const time = (text: string | null | undefined) => (text ? Date.parse(text) : Number.NaN);

type Bucket = 'overdue' | 'day' | 'week' | 'later' | 'none';

/** One result's deadline, as the run judges it. */
export interface Row {
  finding: Finding;
  severity: Severity;
  excepted: boolean;
  /** When its fix became installable, or undefined while none is. */
  installable?: number | undefined;
  /** When it was first seen: its place's first day (the state's, or its alert's creation), a renamed item's, or now. */
  seen: number;
  /**
   * When this result itself was first seen, where that is later than its place's day: another result of the same
   * place was there before it. The state keeps this one, so the place's day goes with the result that brought it.
   */
  own?: number | undefined;
  firstSeenToday: boolean;
  /** Set where this run is the first to find its fix installable and it was first seen inside that fix's wait. */
  fixNew?: true | undefined;
  due?: number | undefined;
  bucket: Bucket;
}

/** What moving a result writes: the kind of item the pin is, its name, where it is, and what it pins now (moves.ts). */
export interface Where {
  kind: Kind;
  name: string;
  pin: { file: string; line: number };
  from: string;
}

/** How old a non-version tag's image may be and still be a line someone builds. */
export const UNBUILT_DAYS = 180;

/** How many majors past a chart's pinned one are rendered for a fix, at most. */
const CHART_MAJORS = 3;

/** How many versions of one chart's major, or of a tool's range, are tried for a fix, newest first, at most. */
export const CANDIDATES = 4;

/** How many tags of an image's line are tried for a fix, newest first, at most: each is a scan. */
export const TRIED = 3;

/** How many findings an image has at each severity, each package and advisory once. */
export type Worth = Record<Severity, number>;

/**
 * Whether a candidate is better than the pin, worst kind first: at the first severity where their counts differ,
 * Critical down to the last `SEVERITIES` lists, it has fewer. So a pin with no Critical and no High still moves for
 * a Medium or a Low it clears, and one that only trades a finding for another as bad, equal at every severity, does
 * not: nothing is gained.
 */
export const fewer = (candidate: Worth, pin: Worth) => {
  const differs = SEVERITIES.find((severity) => candidate[severity] !== pin[severity]);
  return differs !== undefined && candidate[differs] < pin[differs];
};

/** A tool in mise.toml whose release brings a package into an image of ours, from where Trivy found it (`opt/pnpm/…`). */
export function toolOf(path: string | undefined, tools: string[]) {
  const name = /^\/?opt\/([\w.-]+)\//.exec(path ?? '')?.[1];
  return name && tools.includes(name) ? name : undefined;
}

/** The tools mise.lock holds, with each one's version. */
export function miseTools(lock: string | undefined) {
  const found = new Map<string, string>();
  let tool: string | undefined;
  for (const line of (lock ?? '').split('\n')) {
    const header = /^\[\[tools\.([\w.-]+|"[^"]+")\]\]$/.exec(line.trim());
    if (header?.[1]) {
      tool = header[1].replace(/"/g, '');
      continue;
    }
    const version = /^version = "([^"]+)"$/.exec(line.trim())?.[1];
    if (tool && version && !found.has(tool)) found.set(tool, version);
  }
  return found;
}

/** A tool's range in mise.toml (`pnpm = "12"`), or undefined. */
export function miseRange(toml: string | undefined, tool: string) {
  let inTools = false;
  for (const line of (toml ?? '').split('\n')) {
    const section = /^\s*\[([^\]]+)\]\s*$/.exec(line)?.[1];
    if (section !== undefined) {
      inTools = section.trim() === 'tools';
      continue;
    }
    const m = /^\s*"?([\w.:/-]+)"?\s*=\s*"([^"]+)"/.exec(line);
    if (inTools && m?.[1] === tool) return m[2];
  }
  return undefined;
}

/** The line a Dockerfile's `FROM <image>` is on, or 0. */
const fromLine = (dockerfile: string, image: string) =>
  dockerfile
    .split('\n')
    .findIndex((line) =>
      new RegExp(`^\\s*FROM\\s+(?:--\\S+\\s+)*${image.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}(\\s|$)`, 'i').test(line),
    ) + 1;

/** What an image pins, as a move's `from`: its tag, or its digest when it has none. */
const pinned = (reference: string) => {
  const { tag, digest } = splitReference(reference);
  return tag ?? digest ?? reference;
};

/** A release that fixes a result, and the day its wait counts from. */
interface Option {
  day: number;
  target: Target;
}

/**
 * Trivy's own rating of a finding, which alone picks how long its fix waits (policy/vulnerabilities.ts's `waitDays`):
 * never the publisher's, which a deadline takes where it is higher (`severityOf`), or the party that ships a release
 * could rate it into the shortest wait. Node rates its own advisories (scan.ts's `nodeFindingsOf`), so one of those
 * shortens nothing. The state keeps the same rating (`StateFinding.severity`), which its readers pick by
 * (github/made.ts's `trivys`).
 */
export const trivysOwn = (finding: Pick<Finding, 'severity' | 'type'>): Severity =>
  finding.type === 'node' ? 'UNKNOWN' : finding.severity;

/** Whether moving to one target of a pin clears what another asks for: the furthest of the two is the first. */
const covers = (a: Target, b: Target) => {
  const far = furthest([a, b]);
  return far !== undefined && targetText(far) === targetText(a);
};

/**
 * Each fix's wait, worked into `found` in place: **a release waits the days of the worst finding on its pin it is
 * the fix of**, by Trivy's own rating, the excepted counting for nothing (`waitDays`). `found.at` comes in as each release's
 * own day and goes out as the day the fix is installable, but for an image's and a chart's, whose content's wait
 * counts from the scan's first sight, which only the state has (`contentWaits`): those keep their day, and take the
 * days returned.
 *
 * - An image's, a chart's, k3s's and a tool's findings share their pin's candidates, so the worst of them with a fix
 *   sets the wait for all. A tool's and k3s's fix is chosen by age: the newest release that has waited, or where
 *   none has, the oldest, whose day can only come.
 * - A package's findings each have their own first fixed version: each version waits by the worst finding it is the
 *   first fix of, and a finding whose version another's move reaches is installable with that move. So a Medium an
 *   older version fixes rides a Critical's newer one, and a Medium only a newer version fixes waits its own days.
 * - An image that brings a later Node waits for that Node's days as well.
 */
function waited(
  found: {
    findings: Finding[];
    places: Where[];
    at: (number | undefined)[];
    fixes: (Target | undefined)[];
    options: (Option[] | undefined)[];
    nodeDays: (number | undefined)[];
    unwaited: Set<number>;
  },
  excepted: ReadonlySet<string>,
  waits: Waits,
  minimumReleaseAge: number,
  now: number,
): { days: (number | undefined)[]; began: (number | undefined)[] } {
  const { findings, places, at, fixes, options } = found;
  const counts = (index: number) => {
    const finding = findings[index];
    return finding !== undefined && !excepted.has(alertKey(finding));
  };
  const byPin = new Map<string, number[]>();
  for (const [index, place] of places.entries()) {
    if (!place || !(fixes[index] || options[index]?.length)) continue;
    const key = pinKey(place);
    byPin.set(key, [...(byPin.get(key) ?? []), index]);
  }
  const rating = (index: number) => {
    const finding = findings[index];
    return finding ? trivysOwn(finding) : 'UNKNOWN';
  };
  const days: (number | undefined)[] = findings.map(() => undefined);
  /** The day each fix's wait began: the release's own, or that of the release it rides; an image's Node's. */
  const began: (number | undefined)[] = findings.map(() => undefined);
  for (const pin of byPin.values()) {
    // A tool's and k3s's: one wait for the pin, and each result's release chosen by it.
    const shared = waitDays(pin.filter(counts).map(rating), false, waits);
    for (const index of pin) {
      const its = options[index];
      if (!its?.length) continue;
      const due = (each: Option) => each.day + shared * DAY;
      const ready = its.filter((each) => due(each) <= now);
      const pick = ready[0] ?? its.reduce((a, b) => (b.day < a.day ? b : a));
      fixes[index] = pick.target;
      at[index] = due(pick);
      days[index] = shared;
      began[index] = pick.day;
    }
    // A major as the move names it (moves.ts's `isMajor`, by what the pin holds), so the scan's wait and the
    // move's `major`, which the pin step and the review gate read, are one rule.
    const crosses = (index: number) => {
      const target = fixes[index];
      const place = places[index];
      return target !== undefined && place !== undefined && isMajor(target, place.from);
    };
    const own = new Map<number, number>();
    for (const index of pin) {
      const target = fixes[index];
      const day = at[index];
      if (!target || day === undefined || options[index]?.length || target.kind === 'unbuilt') continue;
      // The findings this release is the fix of. One a nearer release fixes is not among them: it would give a
      // release nobody needed for it the shortest wait.
      const text = targetText(target);
      const cleared = pin.filter((other) => {
        const theirs = fixes[other];
        return (other === index || counts(other)) && theirs !== undefined && targetText(theirs) === text;
      });
      const wait = waitDays(cleared.map(rating), crosses(index), waits);
      days[index] = wait;
      if (target.kind === 'image' || target.kind === 'chart') {
        // The content's wait is the state's to count; the Node an image brings waits from its own release.
        const node = found.nodeDays[index];
        if (node) {
          at[index] = Math.max(day, node + wait * DAY);
          began[index] = node;
        }
        continue;
      }
      began[index] = day;
      if (found.unwaited.has(index)) continue;
      const lockfile = places[index]?.kind === 'lockfile';
      // A package is never installable inside pnpm's own age, whatever the table says.
      own.set(index, day + Math.max(wait * DAY, lockfile ? minimumReleaseAge * 60_000 : 0));
    }
    // A finding whose version another's move reaches is installable with that move, where that is sooner: its wait
    // is then that release's, from that release's day.
    const alone = new Map([...own.keys()].map((index) => [index, { days: days[index], began: began[index] }]));
    for (const [index, day] of own) {
      const target = fixes[index];
      let soonest = { day, of: index };
      for (const [other, theirs] of own) {
        const reaches = fixes[other];
        if (other === index || !counts(other) || !target || !reaches || !covers(reaches, target)) continue;
        if (theirs < soonest.day) soonest = { day: theirs, of: other };
      }
      at[index] = soonest.day;
      days[index] = alone.get(soonest.of)?.days;
      began[index] = alone.get(soonest.of)?.began;
    }
  }
  return { days, began };
}

/**
 * When each result's fix became installable, and what fixes it, by its index in `findings`, from the sources; and
 * where moving it writes.
 */
export async function installable(
  findings: Finding[],
  targets: ReadTarget[],
  sources: Sources,
  minimumReleaseAge = PNPM_DEFAULT_MINUTES,
  log: (line: string) => void = () => {},
  now = Date.now(),
  kubeVersion?: string,
  /** The alert key (sarif.ts) of each excepted result: left out of a pin's count, and of its candidates'. */
  excepted: ReadonlySet<string> = new Set(),
  /** The table of waits (policy/vulnerabilities.ts), as `main` has it. */
  waits: Waits = POLICY.WAITS,
) {
  const kinds = new Map(targets.map((target) => [target.key, target]));
  const at: (number | undefined)[] = findings.map(() => undefined);
  const fixes: (Target | undefined)[] = findings.map(() => undefined);
  /** A tool's and k3s's fix is chosen by age among these (`chosen`), once every result's are known. */
  const options: (Option[] | undefined)[] = findings.map(() => undefined);
  /** The day the Node an image's fix brings was released, where it is a later one than mise.toml pins. */
  const nodeDays: (number | undefined)[] = findings.map(() => undefined);
  /** Each result whose fix waits for nothing: Node's own, where no mise.toml pins Node and no pin step moves it. */
  const unwaited = new Set<number>();
  const places: Where[] = [];
  /** Each result's route to its fix; none for a result of no item on the list. */
  const routes: (Route | undefined)[] = findings.map(() => undefined);
  const lines = {
    npm: 0,
    images: 0,
    k3s: { fixed: 0, none: 0 },
    charts: 0,
    tools: 0,
    unbuilt: 0,
    unanswered: { sources: 0, results: 0 },
  };
  const has = (pkg: string, advisory: string) => JSON.stringify([pkg, advisory]);
  // A source that does not answer (a registry, npm, a release index: a fault after its retries, or an answer that is
  // none) costs the results that asked it and no others: each is left with no fix of this run's, so it keeps the one
  // the last run gave it (`fixesOf`), and the log names the source once, never what was asked of npm.
  const unanswered = new Map<string, { why: string; results: number }>();
  const asking = async <T>(source: string, ask: () => Promise<T>): Promise<T> => {
    try {
      return await ask();
    } catch (error) {
      if (error instanceof Unanswered) throw error;
      if (!unanswered.has(source)) unanswered.set(source, { why: firstLine(error) ?? '', results: 0 });
      throw new Unanswered(source);
    }
  };
  // What each image the scan read has, by its reference without its tag, so an image of ours can tell what its
  // runtime stage brings from what its Dockerfile adds.
  const byImage = new Map<string, Set<string>>();
  for (const finding of findings) {
    const image = kinds.get(finding.item)?.image;
    if (!image) continue;
    const found = byImage.get(identity(image)) ?? new Set<string>();
    found.add(has(finding.package, finding.advisory));
    byImage.set(identity(image), found);
  }
  // What Trivy rated in each image the scan read, by the same key: each package and advisory with its severity, the
  // higher of two; and those an exception excepts there. Node's own advisories are not Trivy's, and no candidate's
  // report has them, so they are in neither count.
  const ratedByImage = new Map<string, Map<string, Severity>>();
  const exceptedByImage = new Map<string, Set<string>>();
  for (const finding of findings) {
    const image = kinds.get(finding.item)?.image;
    if (!image || finding.type === 'node') continue;
    const key = has(finding.package, finding.advisory);
    const rated = ratedByImage.get(identity(image)) ?? new Map<string, Severity>();
    worst(rated, key, severityOf(finding));
    ratedByImage.set(identity(image), rated);
    if (!excepted.has(alertKey(finding))) continue;
    exceptedByImage.set(identity(image), (exceptedByImage.get(identity(image)) ?? new Set<string>()).add(key));
  }
  /** An image's findings at each severity, from what Trivy rated in it, without those excepted at the pin given. */
  const worth = (rated: Map<string, Severity> | undefined, pin: string): Worth => {
    const left = exceptedByImage.get(identity(pin));
    const count = (severity: Severity) =>
      [...(rated ?? [])].filter(([key, its]) => its === severity && !left?.has(key)).length;
    return Object.fromEntries(SEVERITIES.map((severity) => [severity, count(severity)])) as Worth;
  };
  /** Whether a candidate's image is better than the pin it would replace (`fewer`). */
  const betterThan = (pin: string, candidate: { rated: Map<string, Severity> }) =>
    fewer(worth(candidate.rated, pin), worth(ratedByImage.get(identity(pin)), pin));
  // The pins a release no longer has a finding of, and none is better than: named in the log, and their results.
  const worse = new Set<string>();
  const refused = new Set<Finding>();
  const tools = miseTools(sources.file('mise.lock'));
  // npm: each package and version once; each repository's tags once; each line's newest once.
  const npm = new Map<string, Promise<string | undefined>>();
  const tags = new Map<string, Promise<string[]>>();
  let releases: Promise<{ version: string; date: string }[]> | undefined;
  const newest = new Map<
    string,
    Promise<{ created?: number | undefined; has: Set<string>; rated: Map<string, Severity> }>
  >();
  const pins = new Map<string, { image: string; dockerfile: string; line: number } | undefined>();
  /** The pin whose line brings a target's image findings: its own, or its Dockerfile's runtime stage for one of ours. */
  const stageOf = (target: ReadTarget) => {
    if (pins.has(target.key)) return pins.get(target.key);
    let stage: { image: string; dockerfile: string; line: number } | undefined;
    if (target.kind === 'ours') {
      const dockerfile = dockerfileOf(target.image ?? '', (path) => sources.file(path) !== undefined);
      const text = dockerfile ? (sources.file(dockerfile) ?? '') : '';
      const image = dockerfile ? runtimeStage(text) : undefined;
      if (dockerfile && image) stage = { image, dockerfile, line: fromLine(text, image) || 1 };
      else
        log(
          `::warning::No Dockerfile's runtime stage was found for ${repositoryOf(target.image ?? '')}: its image findings have no fix to count from.`,
        );
    }
    pins.set(target.key, stage);
    return stage;
  };
  const pinOf = (target: ReadTarget) => (target.kind === 'ours' ? stageOf(target)?.image : target.image);
  const listTags = (repository: string) => {
    let listed = tags.get(repository);
    if (!listed) {
      listed = asking(`The tags of ${repository}`, () => sources.tags(repository));
      tags.set(repository, listed);
    }
    return listed;
  };
  const nodeReleases = () => {
    releases ??= asking("Node's release index", () => sources.releases());
    return releases;
  };
  // The k3s releases after a pinned one on its line, oldest first, each read once.
  const k3sLines = new Map<string, Promise<string[]>>();
  const k3sReleases = new Map<string, Promise<{ published: string; images: string[] } | undefined>>();
  const k3sAfter = (list: string) => {
    let once = k3sLines.get(list);
    if (!once) {
      once = (async () => {
        const pinnedRelease = k3sReleaseOf(list);
        if (!pinnedRelease) {
          log(`::warning::No k3s release could be read from ${list}: the images it lists have no fix to count from.`);
          return [];
        }
        return k3sLine(pinnedRelease, await listTags(K3S_IMAGE));
      })();
      k3sLines.set(list, once);
    }
    return once;
  };
  const k3sRelease = (release: string) => {
    let once = k3sReleases.get(release);
    if (!once) {
      once = asking(`k3s's release ${release}`, () => sources.k3s(release));
      k3sReleases.set(release, once);
    }
    return once;
  };
  /** The first k3s release after the pinned one whose copy of the image no longer has the finding, and its day. */
  const k3sFix = async (target: ReadTarget, finding: Finding) => {
    if (!target.list) {
      log(
        `::warning::${repositoryOf(target.image ?? '')} came with a k3s release the scan named no list for: no fix to count from.`,
      );
      return undefined;
    }
    // Releases are walked in order: a pin is a release or two behind on its minor, so a few reads at most.
    let listedLast = true;
    for (const release of await k3sAfter(target.list)) {
      const read = await k3sRelease(release);
      if (!read) {
        unpublished.add(release);
        continue;
      }
      const reference = read.images.find((image) => sameRepository(image, target.image ?? ''));
      listedLast = reference !== undefined;
      // The same image as the pin's is no fix, whatever the advisory database says of it today.
      if (!reference || sameImage(reference, target.image ?? '')) continue;
      const image = await scanned(reference, false);
      const published = time(read.published);
      if (!image.has.has(has(finding.package, finding.advisory)) && !Number.isNaN(published))
        return { at: published, release };
    }
    if (!listedLast) dropped.add(repositoryOf(target.image ?? ''));
    return undefined;
  };
  const unpublished = new Set<string>();
  const dropped = new Set<string>();
  /** An image scanned once: what it has, and when it was made, where the day is wanted. */
  const scanned = (reference: string, dated: boolean) => {
    let once = newest.get(reference);
    if (!once) {
      lines.images++;
      once = asking(`The image ${reference}`, () => sources.image(reference)).then((report) => found(report));
      newest.set(reference, once);
    }
    return dated
      ? once.then((image) => {
          if (image.created === undefined && !undated.has(reference)) {
            undated.add(reference);
            log(
              `::warning::${reference} gives no time it was made: its fixes count from the day the scan first saw them.`,
            );
          }
          return image;
        })
      : once;
  };
  const found = (report: TrivyReport) => {
    let created: number | undefined = time(report.Metadata?.ImageConfig?.created);
    // A reproducible build (distroless's) says it was made in 1970: it gives no day of its own.
    if (Number.isNaN(created) || created < EARLIEST) created = undefined;
    const set = new Set<string>();
    const rated = new Map<string, Severity>();
    for (const result of report.Results ?? [])
      for (const v of result.Vulnerabilities ?? [])
        if (v.PkgName && v.VulnerabilityID) {
          set.add(has(v.PkgName, v.VulnerabilityID));
          // Rated as a finding of the scan's is: the higher of Trivy's and the publisher's.
          const severity = SEVERITIES.includes(v.Severity as Severity) ? (v.Severity as Severity) : 'UNKNOWN';
          worst(rated, has(v.PkgName, v.VulnerabilityID), severityOf({ severity, publisher: publisherOf(v) }));
        }
    return { created, has: set, rated };
  };
  const undated = new Set<string>();
  const digests = new Map<string, Promise<string>>();
  const digestOf = (reference: string) => {
    let once = digests.get(reference);
    if (!once) {
      once = asking(`The digest of ${reference}`, () => (sources.served ?? sources.digest)(reference));
      digests.set(reference, once);
    }
    return once;
  };
  /**
   * The tags a pin's fix is looked for at, newest first: what its tag names now (`newestOf`), then for a version the
   * tags below that on its line and above the pin's own, `TRIED` in all at most.
   */
  const candidatesOf = async (pin: string) => {
    const first = await newestOf(pin, listTags);
    if (!first) return [];
    const { repository, tag = '' } = nameAndTag(pin);
    const line = first.version ? tagLine(tag) : undefined;
    if (!line) return [first];
    const below = (await listTags(repository))
      .filter((each) => line.pattern.test(each) && compareTags(each, first.tag) < 0 && compareTags(each, tag) > 0)
      .sort((a, b) => compareTags(b, a))
      .slice(0, TRIED - 1);
    return [first, ...below.map((each) => ({ reference: `${repository}:${each}`, tag: each, version: true }))];
  };
  type Scanned = Awaited<ReturnType<typeof scanned>>;
  type Candidate = NonNullable<Awaited<ReturnType<typeof newestOf>>>;
  const picks = new Map<
    string,
    Promise<{ latest: Candidate; image: Scanned; tried: Scanned[]; better: boolean } | undefined>
  >();
  /**
   * The image a pin's fix is: the newest of its candidates that is better than the pin, each pin once. Where none is,
   * the newest, marked so, with every image tried. A pin with nothing counted (its findings all excepted, or Node's
   * own) has nothing a candidate could have fewer of, so only the newest is read.
   */
  const pickOf = (pin: string) => {
    let once = picks.get(pin);
    if (!once) {
      once = (async () => {
        const all = await candidatesOf(pin);
        const own = worth(ratedByImage.get(identity(pin)), pin);
        const candidates = SEVERITIES.some((severity) => own[severity]) ? all : all.slice(0, 1);
        const tried: Scanned[] = [];
        for (const latest of candidates) {
          const image = await scanned(latest.reference, true);
          tried.push(image);
          if (betterThan(pin, image)) return { latest, image, tried, better: true };
        }
        const [latest] = candidates;
        const [image] = tried;
        return latest && image ? { latest, image, tried, better: false } : undefined;
      })();
      picks.set(pin, once);
    }
    return once;
  };
  // mise.toml pins the one Node every image of Node runs, and an image that runs another moves Node with it
  // (apps/runner/src/pins.ts's `moveImage`), in the app and here alike: it is no fix until that Node is one mise may
  // install.
  const miseToml = sources.file('mise.toml') ?? '';
  const pinnedNode = /^node\s*=\s*"(\d+\.\d+\.\d+)"\s*$/m.exec(miseToml)?.[1];
  const nodeReadies = new Map<string, Promise<number | undefined>>();
  /**
   * The day the Node the image at a reference runs was released, which its move waits its days from: 0 for the
   * release mise.toml pins (or an image that runs no Node), which waits for nothing; none for one behind, or one it
   * does not say, which is never moved to. The image's own day still counts as well.
   */
  const nodeReady = (reference: string) => {
    let once = nodeReadies.get(reference);
    if (!once) {
      once = (async () => {
        const repository = repositoryOf(reference);
        if (!pinnedNode || !runsNode(repository)) return 0;
        const digest = await digestOf(reference);
        const runs = await asking(`The Node ${reference} runs`, () => sources.node(repository, digest));
        if (runs === pinnedNode) return 0;
        const why = !runs
          ? 'names no release of Node the scan can read'
          : compareVersions(runs, pinnedNode) < 0
            ? `runs Node ${runs}, behind the ${pinnedNode} mise.toml pins`
            : undefined;
        const release = runs && !why ? (await nodeReleases()).find((each) => each.version === `v${runs}`) : undefined;
        if (!runs || why || !release) {
          log(
            `::warning::${reference} ${why ?? `runs Node ${runs}, which Node's release index does not list`}: no fix to count from.`,
          );
          return undefined;
        }
        return time(`${release.date}T00:00:00Z`);
      })();
      nodeReadies.set(reference, once);
    }
    return once;
  };
  // Charts: each chart's versions once, each version rendered once.
  const chartVersions = new Map<string, Promise<{ version: string; created: string }[]>>();
  const renders = new Map<string, Promise<string[] | undefined>>();
  const rendered = (chart: Chart) => {
    const key = JSON.stringify([chart.repo, chart.chart, chart.version, chart.values]);
    let once = renders.get(key);
    if (!once) {
      lines.charts++;
      once = sources.render(chart, kubeVersion).then(
        (text) => imagesIn(text),
        (error: unknown) => {
          log(
            `::warning::${chart.chart} ${chart.version} does not render with our values: passed over (${firstLine(error)}).`,
          );
          return undefined;
        },
      );
      renders.set(key, once);
    }
    return once;
  };
  const chartListed = (chart: Chart) => {
    const key = JSON.stringify([chart.repo, chart.chart]);
    let listed = chartVersions.get(key);
    if (!listed) {
      listed = asking(`The versions of the chart ${chart.chart}`, () => sources.chartVersions(chart.repo, chart.chart));
      chartVersions.set(key, listed);
    }
    return listed;
  };
  /**
   * The newest chart on the pinned major whose rendering runs a copy of the image without the finding that is better
   * than the pin's (`fewer`), or the first later major's newest that does, marked a major; dated from the chart's
   * publication. Where a copy has not the finding and none is better, there is none, and the log names the chart.
   */
  const chartFix = async (target: ReadTarget, finding: Finding) => {
    const chart = target.chart;
    if (!chart) return undefined;
    const versions = (await chartListed(chart)).filter(
      (each) => /^\d+\.\d+\.\d+$/.test(each.version) && compareVersions(each.version, chart.version) > 0,
    );
    // A major as a whole number of any size, since the next few are counted from it.
    const whole = (version: string) => BigInt(majorOf(version) ?? '0');
    const pinnedMajor = whole(chart.version);
    // Each major from the pinned one, in order; within it, its versions newest first, a few at most: the newest clean
    // one on the earliest major that has one.
    const byMajor = new Map<bigint, { version: string; created: string }[]>();
    for (const each of versions) {
      const its = whole(each.version);
      if (its < pinnedMajor || its > pinnedMajor + BigInt(CHART_MAJORS)) continue;
      byMajor.set(its, [...(byMajor.get(its) ?? []), each]);
    }
    let noBetter = false;
    for (const major of [...byMajor.keys()].sort((a, b) => (a < b ? -1 : a > b ? 1 : 0))) {
      const newestFirst = (byMajor.get(major) ?? [])
        .sort((a, b) => compareVersions(b.version, a.version))
        .slice(0, CANDIDATES);
      for (const candidate of newestFirst) {
        const images = await rendered({ ...chart, version: candidate.version });
        const reference = images?.find((image) => sameRepository(image, target.image ?? ''));
        // A chart that no longer runs the image is not taken for a fix: the image may only have moved registry.
        if (!reference || sameImage(reference, target.image ?? '')) continue;
        const image = await scanned(reference, false);
        const created = time(candidate.created);
        if (image.has.has(has(finding.package, finding.advisory)) || Number.isNaN(created)) continue;
        if (!betterThan(target.image ?? '', image)) noBetter = true;
        else
          return {
            at: created,
            target: {
              kind: 'chart',
              chart: chart.chart,
              version: candidate.version,
              major: major > pinnedMajor,
            } as Target,
          };
      }
    }
    if (noBetter) {
      worse.add(`the chart ${chart.chart} ${chart.version}, for ${repositoryOf(target.image ?? '')}`);
      refused.add(finding);
    }
    return undefined;
  };
  /**
   * The releases of a tool in mise.toml's range for it whose download lacks the finding, newest first, each with the
   * day it was released: what its fix is chosen from by age (`chosen`), as the pin step moves no release younger
   * than its wait (apps/runner/src/pins.ts's `moveTool`). Tried: the newest few that have waited the longest a fix
   * waits, and the oldest few that have not, which come due first, so a tool that releases faster than a wait still
   * comes due.
   */
  const toolReleases = new Map<string, Promise<{ version: string; published: string }[]>>();
  const toolScans = new Map<string, Promise<Set<string> | undefined>>();
  const toolFix = async (tool: string, finding: Finding): Promise<Option[]> => {
    const locked = tools.get(tool);
    if (!locked) return [];
    let listed = toolReleases.get(tool);
    if (!listed) {
      listed = asking(`The releases of ${tool}`, () => sources.toolReleases(tool));
      toolReleases.set(tool, listed);
    }
    // Within mise.toml's range for it (`pnpm = "12"`, `kubectl = "1.37"`), as `mise upgrade` moves it; the locked
    // major where mise.toml gives none.
    const range = miseRange(sources.file('mise.toml'), tool) ?? locked.split('.')[0] ?? '';
    const inRange = (await listed)
      .filter(
        (each) =>
          (each.version === range || each.version.startsWith(`${range}.`)) && compareVersions(each.version, locked) > 0,
      )
      .map((each) => ({ ...each, day: time(each.published) }))
      .filter((each) => !Number.isNaN(each.day))
      .sort((a, b) => compareVersions(b.version, a.version));
    const options: Option[] = [];
    for (const candidate of byAge(inRange, CANDIDATES)) {
      const key = `${tool}@${candidate.version}`;
      let once = toolScans.get(key);
      if (!once) {
        lines.tools++;
        once = asking(`The download of ${tool} ${candidate.version}`, () => sources.tool(tool, candidate.version)).then(
          (report) => (report ? found(report).has : undefined),
        );
        toolScans.set(key, once);
      }
      const set = await once;
      if (set && !set.has(has(finding.package, finding.advisory)))
        options.push({ day: candidate.day, target: { kind: 'tool', tool, version: candidate.version } });
    }
    return options;
  };
  /**
   * Of a pin's releases, newest first, those its fix is looked for among: the newest few old enough for any fix
   * (`WAITS.other`), and the oldest few younger than that. Never the newest few alone: where a project releases
   * faster than a wait, those would all be too young every day, and the fix would never come due.
   */
  const byAge = <T extends { day: number }>(newestFirst: T[], few: number): T[] => {
    const old = newestFirst.filter((each) => each.day + waits.other * DAY <= now);
    const young = newestFirst.filter((each) => each.day + waits.other * DAY > now);
    return [...young.slice(-few), ...old.slice(0, few)];
  };
  /**
   * k3s's releases after the pin on its line that are a fix of a finding of its node image, newest first: each
   * published, its image without the finding and better than the pin. Chosen among by age, as a tool's are.
   */
  const k3sTried = new Map<string, Promise<{ release: string; day: number; image: Scanned; better: boolean }[]>>();
  const k3sOptions = async (pin: string, finding: Finding): Promise<Option[]> => {
    let once = k3sTried.get(pin);
    if (!once) {
      once = (async () => {
        const { repository, tag = '' } = nameAndTag(pin);
        const published: { release: string; day: number }[] = [];
        for (const release of k3sLine(tag.replace('-k3s', '+k3s'), await listTags(K3S_IMAGE)).reverse()) {
          const read = await k3sRelease(release);
          const day = time(read?.published);
          if (!read) unpublished.add(release);
          else if (!Number.isNaN(day)) published.push({ release, day });
        }
        const tried = [];
        for (const each of byAge(published, TRIED)) {
          const image = await scanned(`${repository}:${each.release.replace('+k3s', '-k3s')}`, true);
          tried.push({ ...each, image, better: betterThan(pin, image) });
        }
        return tried;
      })();
      k3sTried.set(pin, once);
    }
    const tried = await once;
    const clear = tried.filter((each) => !each.image.has.has(has(finding.package, finding.advisory)));
    // No release better than the pin is no fix today: said by the pin's name where one no longer has the finding.
    if (clear.length && !clear.some((each) => each.better)) {
      worse.add(`${repositoryOf(pin)} ${pinned(pin)}`);
      refused.add(finding);
    }
    return clear
      .filter((each) => each.better)
      .map((each) => ({ day: each.day, target: { kind: 'k3s', release: each.release } }));
  };
  // The repository's lockfiles, read once: whether one resolves a package at a version.
  const lockfiles = targets
    .filter((target) => target.kind === 'lockfile')
    .map((target) => sources.file(target.file) ?? '');
  const resolves = (name: string, version: string) => {
    const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
    const entry = new RegExp(`^  '?${literal(name)}@${literal(version)}['(:]`, 'm');
    return lockfiles.some((lockfile) => entry.test(lockfile));
  };
  const published = async (name: string, version: string) => {
    const key = `${name}@${version}`;
    let once = npm.get(key);
    if (!once) {
      once = asking("npm's registry", () => sources.published(name, version));
      npm.set(key, once);
      lines.npm++;
    }
    return time(await once);
  };
  /** Where moving a result writes, and what it pins now (moves.ts). */
  const whereOf = (finding: Finding, target: ReadTarget | undefined, route: Route, tool?: string): Where => {
    const own = { file: finding.file, line: finding.line };
    if (!target)
      return { kind: 'third-party', name: finding.listed ?? finding.item, pin: own, from: finding.installed };
    if (route === 'npm') return { kind: 'lockfile', name: finding.package, pin: own, from: finding.installed };
    if (route === 'tool' && tool) {
      const lock = sources.file('mise.lock') ?? '';
      const header = lock
        .split('\n')
        .findIndex((line) => [`[[tools.${tool}]]`, `[[tools."${tool}"]]`].includes(line.trim()));
      return {
        kind: target.kind,
        name: tool,
        pin: { file: 'mise.lock', line: header + 2 },
        from: tools.get(tool) ?? '',
      };
    }
    return pinOfTarget(target, own, finding.listed);
  };
  /**
   * Where a target's own pin is written, and what it pins now: a finding's on it, and a routine move's (routine.ts),
   * by one rule, so both have one name, one `from` and one branch. `own` is the item's pin, and `listed` its name on
   * the list.
   */
  const pinOfTarget = (target: ReadTarget, own: Where['pin'], listed = target.name): Where => {
    const stage = target.kind === 'ours' ? stageOf(target) : undefined;
    const stagePin = stage ? { file: stage.dockerfile, line: stage.line } : own;
    if (target.kind === 'ours' && stage)
      return { kind: 'dockerfile', name: repositoryOf(stage.image), pin: stagePin, from: pinned(stage.image) };
    if (target.kind === 'k3s' || target.kind === 'k3s-release')
      return {
        kind: target.kind,
        name: 'k3s',
        pin: own,
        from:
          (target.list
            ? k3sReleaseOf(target.list)
            : nameAndTag(target.image ?? '').tag?.replace(/-(k3s\d+)$/, '+$1')) ?? '',
      };
    if (target.kind === 'chart' && target.chart) {
      const chartName = listed ?? target.chart.release;
      if (target.pin)
        return {
          kind: 'chart',
          name: `${chartName}: ${repositoryOf(target.image ?? '')}`,
          pin: target.pin,
          from: pinned(target.image ?? ''),
        };
      // The chart's own name, not its Application's, where every Application that pins the chart pins one version:
      // one chart two Applications run is one move of two pins, as one image in two Dockerfiles is. Pinned at two
      // versions they are two moves, each its Application's, as two moves of one name would be one branch.
      const { repo, chart, version } = target.chart;
      const together = targets.every(
        (each) =>
          !each.chart || each.chart.repo !== repo || each.chart.chart !== chart || each.chart.version === version,
      );
      return { kind: 'chart', name: together ? chart : chartName, pin: own, from: version };
    }
    return { kind: target.kind, name: repositoryOf(target.image ?? ''), pin: own, from: pinned(target.image ?? '') };
  };
  /** One result's fix, from the sources: where moving it writes, then when its fix became installable, and what it is. */
  const fixFor = async (finding: Finding, index: number) => {
    const target = kinds.get(finding.item);
    const stage = target?.kind === 'ours' ? stageOf(target) : undefined;
    const fromBase =
      stage !== undefined && (byImage.get(identity(stage.image))?.has(has(finding.package, finding.advisory)) ?? false);
    const inLockfile =
      target?.kind === 'ours' && finding.installed.split(', ').every((version) => resolves(finding.package, version));
    const tool =
      target?.kind === 'ours' && !fromBase && !inLockfile ? toolOf(finding.path, [...tools.keys()]) : undefined;
    const route = target ? routeOf(finding, target.kind, fromBase, inLockfile, tool !== undefined) : 'none';
    places[index] = whereOf(finding, target, route, tool);
    if (target) routes[index] = route;
    if (!target || !finding.fixed || route === 'none') return;
    if (route === 'npm') {
      // Every copy of the package must be fixable: the clock runs from the last of their fixes.
      const versions = finding.installed.split(', ').filter(Boolean);
      const times: number[] = [];
      const fixed: string[] = [];
      for (const installed of versions) {
        const version = firstFixed(installed, finding.fixed);
        const when = version ? await published(finding.package, version) : Number.NaN;
        if (!version || Number.isNaN(when)) return;
        times.push(when);
        if (!fixed.includes(version)) fixed.push(version);
      }
      if (times.length) {
        at[index] = Math.max(...times);
        fixes[index] = { kind: 'version', versions: fixed.sort(compareVersions) };
      }
      return;
    }
    if (route === 'node') {
      const all = await nodeReleases();
      // A patched release on the installed major: moving to another major is not the fix.
      const major = majorOf(finding.installed);
      const patched = all
        .filter(
          (release) =>
            majorOf(release.version) === major &&
            compareVersions(release.version, finding.installed) > 0 &&
            satisfies(release.version, finding.fixed ?? ''),
        )
        .map((release) => ({ version: release.version.replace(/^v/, ''), at: time(`${release.date}T00:00:00Z`) }))
        .filter((each) => !Number.isNaN(each.at))
        .sort((a, b) => a.at - b.at || compareVersions(a.version, b.version));
      const first = patched[0];
      if (first) {
        // Where mise.toml pins Node, the pin step moves it, and the release waits its days.
        at[index] = first.at;
        if (!pinnedNode) unwaited.add(index);
        fixes[index] = { kind: 'version', versions: [first.version] };
      }
      return;
    }
    if (route === 'tool' && tool) {
      options[index] = await toolFix(tool, finding);
      return;
    }
    // An image that arrives only with a k3s release: from the first release after the pin that ships it fixed.
    if (target.kind === 'k3s-release') {
      const fixed = await k3sFix(target, finding);
      lines.k3s[fixed === undefined ? 'none' : 'fixed']++;
      if (fixed !== undefined) {
        at[index] = fixed.at;
        fixes[index] = { kind: 'k3s', release: fixed.release };
      }
      return;
    }
    // A chart's image no values file pins: the chart moves, not the image.
    if (target.kind === 'chart' && !target.pin) {
      const fixed = await chartFix(target, finding);
      if (fixed) {
        at[index] = fixed.at;
        fixes[index] = fixed.target;
      }
      return;
    }
    const pin = pinOf(target) ?? '';
    // k3s's node image is its release, installable from the day that was published, its days waited.
    if (target.kind === 'k3s') {
      options[index] = await k3sOptions(pin, finding);
      return;
    }
    const pick = await pickOf(pin);
    if (!pick) return;
    const { latest, image } = pick;
    // No candidate better than the pin is no fix today: said by the pin's name where one no longer has the finding.
    if (!pick.better && pick.tried.some((each) => !each.has.has(has(finding.package, finding.advisory)))) {
      worse.add(`${repositoryOf(pin)} ${pinned(pin)}`);
      refused.add(finding);
      return;
    }
    if (!image.has.has(has(finding.package, finding.advisory))) {
      // An image that runs Node brings its Node, which waits its days from its own release (`waited`).
      const ready = await nodeReady(latest.reference);
      if (ready === undefined) return;
      nodeDays[index] = ready;
      // An image that gives no time it was made is installable from now, the day the scan first saw it without the
      // finding: the state keeps that day for every run after (`fixesOf` takes the earlier).
      at[index] = image.created ?? now;
      fixes[index] = { kind: 'image', tag: latest.tag, digest: await digestOf(latest.reference) };
      return;
    }
    // A tag that is not a version, whose image nobody has made for half a year: a line no longer built.
    if (!latest.version && image.created !== undefined && now - image.created > UNBUILT_DAYS * DAY) {
      lines.unbuilt++;
      fixes[index] = { kind: 'unbuilt', built: image.created };
    }
  };
  await pool(
    findings.map((finding, index) => async () => {
      try {
        await fixFor(finding, index);
      } catch (error) {
        if (!(error instanceof Unanswered)) throw error;
        // No fix of this run's, whatever was worked out before the source failed.
        at[index] = undefined;
        fixes[index] = undefined;
        const source = unanswered.get(error.source);
        if (source) source.results++;
      }
    }),
  );
  // Each fix's wait, now that every result's release is known: the days of the worst finding the release clears on
  // its pin, by Trivy's own rating (`waited`).
  const { days, began } = waited(
    { findings, places, at, fixes, options, nodeDays, unwaited },
    excepted,
    waits,
    minimumReleaseAge,
    now,
  );
  const missed: Missed[] = [];
  for (const [source, { why, results }] of unanswered) {
    lines.unanswered.sources++;
    lines.unanswered.results += results;
    missed.push({ source, why, results });
    log(
      `::warning::${source} could not be read (${why}): ${results} ${results === 1 ? 'result keeps' : 'results keep'} the fix the last run gave, and one with none has none today.`,
    );
  }
  for (const name of [...worse].sort())
    log(
      `::warning::No release read for ${name} is better than the pin, by its findings at each severity, worst first, though one no longer has a finding of it: its findings have no fix today.`,
    );
  /**
   * Whether a fix the last run kept for a result, or a target the state's sightings stand in with, names a release its
   * registry still has: an image's tag, or k3s's release, among its repository's tags, and a chart's version among the
   * chart's; and for an image, its digest still served under that repository, asked for by the digest itself as the
   * pin step asks (`servedAt`, apps/runner/src/pins.ts), which refuses a move to one that is gone. Any other target
   * is; and so is one whose registry does not answer, which costs a result nothing it had. One that is gone is named
   * in the log, each once.
   */
  const gone = new Set<string>();
  const byDigest = new Map<string, Promise<boolean>>();
  /** Whether a registry still serves a digest: false only on its answer that it does not, or with another. */
  const servesDigest = (repository: string, digest: string) => {
    const reference = `${repository}@${digest}`;
    let once = byDigest.get(reference);
    if (!once) {
      once = (sources.served ?? sources.digest)(reference).then(
        (served) => served === digest,
        (error: unknown) => {
          if (isAnswer(error)) return false;
          log(
            `::warning::The digest of ${reference} could not be read (${firstLine(error) ?? ''}): a fix kept there stands today.`,
          );
          return true;
        },
      );
      byDigest.set(reference, once);
    }
    return once;
  };
  const listed = async (index: number, kept: Target) => {
    const finding = findings[index];
    const target = finding ? kinds.get(finding.item) : undefined;
    if (!target) return true;
    let name: string;
    let what = 'listed';
    try {
      if (kept.kind === 'image') {
        const { repository } = nameAndTag(pinOf(target) ?? '');
        if (!repository) return true;
        name = `${repository}:${kept.tag}`;
        if ((await listTags(repository)).includes(kept.tag)) {
          if (await servesDigest(repository, kept.digest)) return true;
          name = `${repository}@${kept.digest}`;
          what = 'served';
        }
      } else if (kept.kind === 'k3s') {
        if ((await listTags(K3S_IMAGE)).includes(kept.release.replace('+k3s', '-k3s'))) return true;
        name = `k3s ${kept.release}`;
      } else if (kept.kind === 'chart' && target.chart) {
        if ((await chartListed(target.chart)).some((each) => each.version === kept.version)) return true;
        name = `the chart ${kept.chart} ${kept.version}`;
      } else return true;
    } catch (error) {
      if (error instanceof Unanswered) return true;
      throw error;
    }
    if (!gone.has(name)) {
      gone.add(name);
      log(`::warning::${name} is no longer ${what} by its registry: the fix the last run kept there is dropped.`);
    }
    return false;
  };
  for (const repository of dropped)
    log(
      `::warning::The last k3s release read after the pin no longer lists ${repository}: its findings have no fix to count from.`,
    );
  for (const release of unpublished)
    log(
      `::warning::k3s ${release} has a node image and no published, stable release with its list of images: passed over.`,
    );
  const lookups: Lookups = {
    tags: listTags,
    digest: digestOf,
    nodeReady,
    stageOf,
    where: (target) => pinOfTarget(target, { file: target.file, line: target.line ?? 1 }),
    chartVersions: chartListed,
    rendered,
    k3s: k3sRelease,
  };
  return {
    at,
    fixes,
    /** Each fix's wait in days, by its index: what an image's or a chart's content waits (state.ts's `contentWaits`). */
    days,
    /**
     * The day each fix's wait began, by its index: its release's own day, or that of the release its move rides. None
     * for an image's or a chart's content, whose wait begins at the scan's first sight, which the state has; but the
     * day the Node an image brings was released, where it brings one.
     */
    began,
    places,
    looked: lines,
    lookups,
    missed,
    /** Each result whose pin's releases were refused as no better than the pin, by its index. */
    refused: findings.map((each) => refused.has(each)),
    routes,
    listed,
  };
}

/**
 * When each result was first seen, from the alerts: its own alert's creation, carried back across any alert of the
 * same place a re-pin split, and across a rename (an alert of the same package and advisory, of an item no longer on
 * the list, closed in the upload that made this item's first alerts); or, for an item new to the list with no alert
 * yet, the creation of such an alert, open still or closed by this run's upload (closed at or after `started`, when
 * the scan began); or now.
 */
export function seen(findings: Finding[], targets: ReadTarget[], alerts: Alert[], now: number, started: number) {
  if (Number.isNaN(started)) throw new Error('the scan gave no time it started');
  const onList = new Set(targets.map((target) => itemKey({ file: target.file, repository: itemOf(target.label) })));
  // Each place's alerts: the earliest open or dismissed, and those closed as fixed, newest first.
  const live = new Map<string, { at: number; item: string; renamed: string }>();
  const closed = new Map<string, { created: number; fixed: number }[]>();
  // The alerts closed of items no longer on the list, by package and advisory, newest first; and each item's first alert.
  const left = new Map<string, { created: number; fixed: number }[]>();
  const began = new Map<string, number>();
  const push = (
    lists: Map<string, { created: number; fixed: number }[]>,
    key: string,
    created: number,
    fixed: number,
  ) => {
    const list = lists.get(key);
    if (list) list.push({ created, fixed });
    else lists.set(key, [{ created, fixed }]);
  };
  for (const alert of alerts) {
    const place = alertPlace(alert);
    const at = time(alert.created_at);
    if (!place || Number.isNaN(at)) continue;
    const key = placeKey(place);
    const item = itemKey(place);
    began.set(item, Math.min(began.get(item) ?? at, at));
    if (alert.state === 'fixed') {
      const fixed = time(alert.fixed_at ?? alert.updated_at);
      if (Number.isNaN(fixed)) continue;
      push(closed, key, at, fixed);
      if (!onList.has(item)) push(left, renameKey(place), at, fixed);
    } else if (at < (live.get(key)?.at ?? Number.POSITIVE_INFINITY))
      live.set(key, { at, item, renamed: renameKey(place) });
  }
  for (const list of [...closed.values(), ...left.values()]) list.sort((a, b) => b.created - a.created);
  /**
   * A place's first day: its open alert's, carried back across each alert of the same place code scanning closed in
   * the upload that opened the next (a re-pin it split: closed within SPLIT of the next one's making),
   * never across a real fix, which closed one upload and left the place clear until the finding came back.
   */
  const first = new Map<string, number>();
  for (const [key, { at, item, renamed }] of live) {
    let day = at;
    for (const alert of closed.get(key) ?? [])
      if (alert.created < day && Math.abs(day - alert.fixed) <= SPLIT) day = alert.created;
    // A rename, by the same reasoning across items: the upload that made this item's first alerts closed the alert
    // of the item it was, so that alert's day is this one's, on the day of the rename and every day after. An item
    // with an alert from before that upload was on the list already, and its finding is its own.
    if (onList.has(item) && (began.get(item) ?? day) >= day - SPLIT)
      for (const alert of left.get(renamed) ?? [])
        if (alert.created < day && Math.abs(day - alert.fixed) <= SPLIT) day = alert.created;
    first.set(key, day);
  }
  // Alerts of items no longer on the list, by package and advisory: open still, or closed by this run's upload, for
  // an item whose own alerts that upload has yet to make.
  const gone = new Map<string, number>();
  for (const alert of alerts) {
    const place = alertPlace(alert);
    const at = time(alert.created_at);
    if (!place || Number.isNaN(at) || onList.has(itemKey(place))) continue;
    if (alert.state === 'fixed' && !(time(alert.fixed_at ?? alert.updated_at) >= started)) continue;
    const key = renameKey(place);
    gone.set(key, Math.min(gone.get(key) ?? at, at));
  }
  const days = new Map([...live].map(([key, { item }]) => [key, { day: first.get(key) ?? now, item }]));
  return clocked(findings, days, gone, now);
}

/**
 * When each result was first seen, from the state the last scan kept: its place's day there; or, for an item new to
 * the list, the day of a finding of the same package and advisory whose item is no longer on it; or now. The state
 * holds what the last run found and nothing older, so a finding that was fixed and came back starts afresh.
 */
export function seenIn(findings: Finding[], targets: ReadTarget[], state: State, now: number) {
  const onList = new Set(targets.map((target) => itemKey({ file: target.file, repository: itemOf(target.label) })));
  const days = new Map<string, { day: number; item: string }>();
  const gone = new Map<string, number>();
  // Each result's own day, by its place and Trivy's type of it: two results may share a place, each with its day.
  const owns = new Map<string, number>();
  for (const each of state.findings) {
    const day = Date.parse(each.seen);
    const key = placeKey(each);
    owns.set(ownKey(each), Math.min(owns.get(ownKey(each)) ?? day, day));
    if (day < (days.get(key)?.day ?? Number.POSITIVE_INFINITY)) days.set(key, { day, item: itemKey(each) });
    if (onList.has(itemKey(each))) continue;
    const renamed = renameKey(each);
    gone.set(renamed, Math.min(gone.get(renamed) ?? day, day));
  }
  // A result new to a place that was there before it is first seen now, itself, whatever day its place gives it.
  return clocked(findings, days, gone, now).map((clock, index) => {
    const finding = findings[index] as Finding;
    const place = placeOf(finding);
    const own = owns.get(ownKey({ ...place, type: finding.type })) ?? (days.has(placeKey(place)) ? now : clock.seen);
    return own > clock.seen ? { ...clock, own } : clock;
  });
}

/** What tells apart two results of one place: Trivy's type of the result (sarif.ts's fingerprint has it too). */
const ownKey = (each: Pick<Place, 'advisory' | 'file' | 'package' | 'repository'> & { type: string }) =>
  JSON.stringify([placeKey(each), each.type]);

/**
 * Each result's clock, from each place's first day and its item, and the first day of each package and advisory whose
 * item is no longer on the list: a place seen before today keeps its day; a result of an item with nothing before
 * today takes a renamed item's; anything else is first seen today.
 */
function clocked(
  findings: Finding[],
  days: Map<string, { day: number; item: string }>,
  gone: Map<string, number>,
  now: number,
) {
  const today = Math.floor(now / DAY) * DAY;
  // The items on the list before today: those with a place first seen before it.
  const itemsBefore = new Set<string>();
  for (const { day, item } of days.values()) if (day < today) itemsBefore.add(item);
  return findings.map((finding) => {
    const place = placeOf(finding);
    const own = days.get(placeKey(place))?.day;
    if (own !== undefined && own < today) return { seen: own, firstSeenToday: false };
    const renamed = itemsBefore.has(itemKey(place)) ? undefined : gone.get(renameKey(place));
    if (renamed !== undefined) return { seen: renamed, firstSeenToday: false };
    return { seen: own ?? now, firstSeenToday: true };
  });
}

/**
 * A source that did not answer, as the run's end names it: why, and how many results were judged without it. A
 * registry that did not give an image's digests has none: it cost that image its place among those scanned.
 */
export interface Missed {
  source: string;
  why: string;
  results?: number | undefined;
}

/** Why an image's findings cannot be carried: the run fails before anything is uploaded, as for any item not read. */
export class NotCarried extends Error {
  override name = 'NotCarried';
}

/** An image Trivy could not read, as the run's end names it: why, and how many findings the last run's state gave. */
export interface Unread {
  name: string;
  why: string;
  carried: number;
}

/**
 * A run's findings where Trivy could not read an image (`ReadTarget.unread`): the scan's own, and that image's
 * as the last run judged them, from its state, each in its item's place in the list's order, so the upload holds a
 * result for every alert the image has and none closes. A carried finding is the state's (`StateFinding`), at the
 * line its item is pinned on now; its clock and its fix are read from the state as any finding's are, and its target
 * is the list's, so its move has the lane, the name and the pins it would have read. With them, the comment each
 * carried result an exception excepts is dismissed with, by its alert's key, as the scan gives the rest.
 *
 * Carrying is refused, and the run fails with nothing uploaded, where it would not be exact: for an image whose
 * findings the state holds without what makes them again (one written before it kept them); for an item whose
 * findings in the state are another pin's, since what the last run found in one image is not what is in the next;
 * and, with no state to read, for an image that has an alert of the scan's, open or dismissed, at its place (its
 * file and its repository, as `alertPlace` reads one), since an alert holds its message and not everything a result
 * is made of. And for an image new to the list while the state, or with none the alerts, holds findings of the same
 * repository at a place no longer on it: a pin moved to another file, whose findings would take those days by the
 * rename rule were they read, and would lose them for good once this upload closed the old alerts. Only an image
 * with no finding of its own and none it could inherit has nothing to carry and no alert an upload could close: it is
 * not read, and the run's end says so.
 */
export function carried(
  handoff: Handoff,
  last: { state?: State | undefined; ours?: Alert[] | undefined },
  policy: Policy,
  log: (line: string) => void = () => {},
  now = Date.now(),
): { findings: Finding[]; excepted: Map<string, string>; unread: Unread[] } {
  const targets = handoff.targets.filter((target) => target.unread !== undefined);
  if (!targets.length) return { findings: handoff.findings, excepted: new Map(), unread: [] };
  /**
   * Whether a place the list no longer has is one the rename rule (`renameKey`) could give this target's findings the
   * days of: an image of the same repository under another file. Unread, its findings are not known, so any is taken
   * for one; with nothing of the target's own carried, the upload would close that place's alerts and the state would
   * drop its findings, and the day the image is read again its findings would be first seen then.
   */
  const onList = new Set(handoff.targets.map((each) => itemKey({ file: each.file, repository: itemOf(each.label) })));
  const inherits = (target: ReadTarget, place: Pick<Place, 'file' | 'repository'>) =>
    place.repository !== place.file && place.repository === itemOf(target.label) && !onList.has(itemKey(place));
  const state = last.state;
  if (!state) {
    // With no state, the alerts say whether an upload without the image's results would close anything.
    const places = new Set<string>();
    for (const alert of last.ours ?? []) {
      const place = alert.state === 'fixed' ? undefined : alertPlace(alert);
      if (place) places.add(itemKey(place));
    }
    const live = (last.ours ?? []).flatMap((alert) => (alert.state === 'fixed' ? [] : (alertPlace(alert) ?? [])));
    const unread = targets.map((target) => {
      const name = targetName(target);
      if (places.has(itemKey({ file: target.file, repository: itemOf(target.label) })))
        throw new NotCarried(
          `Image not read: ${name}. It has alerts, and this run has no state to carry the last run's findings from`,
        );
      if (live.some((place) => inherits(target, place)))
        throw new NotCarried(
          `Image not read: ${name}. It is new to the list, and ${itemOf(target.label)} has alerts at a place no longer on it, whose days its findings could not be given`,
        );
      log(
        `Image not read: ${name}: there is no state, and it has no alert, so there is none to carry and none to close.`,
      );
      return { name, why: target.unread ?? '', carried: 0 };
    });
    return { findings: handoff.findings, excepted: new Map(), unread };
  }
  const reference = (label: string | undefined) => (label ?? '').replace(LABEL_DIGEST, '');
  // Each item's images on the list today: a finding the state has of another is of a pin since moved.
  const listed = new Map<string, Set<string>>();
  for (const target of handoff.targets) listed.set(target.key, (listed.get(target.key) ?? new Set()).add(target.label));
  const added: Finding[] = [];
  const unread: Unread[] = [];
  for (const target of targets) {
    const name = targetName(target);
    const place = itemKey({ file: target.file, repository: itemOf(target.label) });
    if (state.findings.some((each) => each.item === undefined && itemKey(each) === place))
      throw new NotCarried(
        `Image not read: ${name}. The state run ${state.run} kept holds its findings without what carries them, as a state written before the scan kept that does`,
      );
    const own = state.findings.filter((each) => each.item === target.key);
    if (own.some((each) => !listed.get(target.key)?.has(reference(each.label))))
      throw new NotCarried(
        `Image not read: ${name}. The state run ${state.run} kept holds findings of its item at another pin, which are not this image's to carry`,
      );
    const same = own.filter((each) => reference(each.label) === target.label);
    if (!own.length && state.findings.some((each) => inherits(target, each)))
      throw new NotCarried(
        `Image not read: ${name}. It is new to the list, and the state run ${state.run} kept holds findings of ${itemOf(target.label)} at a place no longer on it, whose days its findings could not be given`,
      );
    for (const each of same)
      added.push({
        item: target.key,
        listed: each.listed,
        label: each.label ?? target.label,
        file: target.file,
        line: target.line ?? each.line,
        type: each.type,
        package: each.package,
        installed: each.installed,
        fixed: each.fixed,
        advisory: each.advisory,
        severity: each.severity,
        publisher: each.publisher,
        title: each.title,
        url: each.url,
        score: each.score,
        ...(each.path === undefined ? {} : { path: each.path }),
      });
    unread.push({ name, why: target.unread ?? '', carried: same.length });
    log(
      same.length
        ? `Image not read: ${name}: its ${same.length} findings are carried from the state run ${state.run} kept, as that run judged them.`
        : `Image not read: ${name}: the state run ${state.run} kept has no finding of it, so there is none to carry and no alert of it to close.`,
    );
  }
  // In the list's order, as a run that read every image has them, so each result is in the run it would be in.
  const at = new Map<string, number>();
  for (const [index, target] of handoff.targets.entries()) if (!at.has(target.key)) at.set(target.key, index);
  const order = (finding: Finding) => at.get(finding.item) ?? handoff.targets.length;
  const findings = merge([...handoff.findings, ...added]).sort((a, b) => order(a) - order(b));
  return {
    findings,
    excepted: excepting(policy, handoff.repository, [], added, undefined, new Date(now)).excepted,
    unread,
  };
}

/**
 * The fix each result's own alert states (fixes.ts), from its open or dismissed alert's message, which code scanning
 * keeps as the last upload wrote it, a dismissed alert's too. A message that does not parse states none, and is counted.
 */
function stated(findings: Finding[], alerts: Alert[], log: (line: string) => void = () => {}) {
  const byPlace = new Map<string, Fix>();
  let unread = 0;
  for (const alert of alerts) {
    if (alert.state === 'fixed') continue;
    const place = alertPlace(alert);
    if (!place) continue;
    let fix: Fix | undefined;
    try {
      fix = readFix(alert.most_recent_instance?.message?.text ?? '');
    } catch {
      unread++;
    }
    if (!fix) continue;
    const key = placeKey(place);
    const seenFix = byPlace.get(key);
    if (!seenFix || fix.day < seenFix.day) byPlace.set(key, fix);
  }
  if (unread) log(`::warning::${unread} alerts end with a fix the grammar does not read: their day is read afresh.`);
  return findings.map((finding) => byPlace.get(placeKey(placeOf(finding))));
}

/** The fix each result's place had in the state the last scan kept: the earliest, where a place has several. */
function statedIn(findings: Finding[], state: State) {
  const byPlace = new Map<string, Fix>();
  for (const each of state.findings) {
    if (!each.fix) continue;
    const fix = readStateFix(each.fix);
    const key = placeKey(each);
    const seenFix = byPlace.get(key);
    if (!seenFix || fix.day < seenFix.day) byPlace.set(key, fix);
  }
  return findings.map((finding) => byPlace.get(placeKey(placeOf(finding))));
}

/**
 * Why a result with no fix today has none though one exists (moves.ts's `waiting`), or nothing: its pin's releases
 * were refused as no better than the pin; or its targets' target has not waited its days (`contentWaits`), and then
 * the first of them to come due, and when. Any other result with no fix (none yet, a source that did not answer, a
 * Node mise may not install yet) waits for nothing the scan can name here.
 */
function heldOf(
  fix: Fix | undefined,
  refused: boolean,
  waits: StateWait[] | undefined,
  wait: number,
  now: number,
): Held | undefined {
  if (fix) return undefined;
  if (refused) return { why: 'no-better' };
  const [first] = (waits ?? [])
    .map((each) => ({ to: readTarget(each.target), until: Date.parse(each.day), seen: Date.parse(each.seen) }))
    .filter((each) => each.to && each.until > now && each.seen + wait > now)
    .sort((a, b) => a.until - b.until);
  return first?.to ? { why: 'content', to: first.to, until: first.until } : undefined;
}

/**
 * Each result's fix: its target, and the earlier of the day the sources give and the day its alert states, so the day
 * never moves forward. Where this run finds no fix installable but the alert states one, that fix stands: once a fix
 * could be installed, the deadline it started stands, and the next message keeps its day; `assess` gives none stated
 * for a release its registry no longer lists, or one of a pin whose releases this run found no better than it. A fix not yet installable
 * (inside its wait) with none stated is none yet. A line no longer built is first seen on the first run that found
 * it so. A fix the grammar cannot write (fixes.ts) is none.
 */
function fixesOf(
  at: (number | undefined)[],
  targets: (Target | undefined)[],
  states: (Fix | undefined)[],
  now: number,
): (Fix | undefined)[] {
  return targets.map((target, index) => {
    const state = states[index];
    const kept = state && state.target.kind !== 'unbuilt' && state.day <= now ? state : undefined;
    let fix: Fix | undefined;
    if (!target) fix = kept;
    else if (target.kind === 'unbuilt')
      fix = { target, day: state?.target.kind === 'unbuilt' ? Math.min(state.day, now) : now };
    else {
      const day = at[index];
      if (day === undefined || day > now) fix = kept;
      else fix = { target, day: kept ? Math.min(day, kept.day) : day };
    }
    // A fix the grammar cannot write is none: it would end no message the next run could read.
    return fix && writable(fix) ? fix : undefined;
  });
}

/** Each result's row: its severity, its clock and its deadline, against the time given. */
export function rows(
  findings: Finding[],
  excepted: Set<string>,
  fixes: (number | undefined)[],
  seens: { seen: number; firstSeenToday: boolean; own?: number | undefined }[],
  now: number,
  /** Each result whose fix this run is the first to find installable, having been first seen inside its wait. */
  fixNew: boolean[] = [],
): Row[] {
  return findings.map((finding, index) => {
    const severity = severityOf(finding);
    const isExcepted = excepted.has(alertKey(finding));
    const fix = fixes[index];
    const { seen: first, firstSeenToday, own: ownDay } = seens[index] ?? { seen: now, firstSeenToday: true };
    const own = ownDay === undefined ? {} : { own: ownDay };
    // A fix not yet installable (still inside its wait) starts no clock.
    if (isExcepted || fix === undefined || fix > now)
      return {
        finding,
        severity,
        excepted: isExcepted,
        installable: fix,
        seen: first,
        ...own,
        firstSeenToday,
        bucket: 'none',
      };
    const due = Math.max(fix, first) + DAYS[severity] * DAY;
    const left = due - now;
    const bucket: Bucket = left <= 0 ? 'overdue' : left <= DAY ? 'day' : left <= 7 * DAY ? 'week' : 'later';
    return {
      finding,
      severity,
      excepted: false,
      installable: fix,
      seen: first,
      ...own,
      firstSeenToday,
      ...(fixNew[index] ? { fixNew: true as const } : {}),
      due,
      bucket,
    };
  });
}

const BUCKETS: [Bucket, string][] = [
  ['overdue', 'overdue'],
  ['day', 'due within a day'],
  ['week', 'within a week'],
  ['later', 'later'],
  ['none', 'no fix'],
];

/**
 * The step summary's one table of the day's results, in counts alone: what was found by severity, what of it is
 * excepted, what has no fix to install, what has one, and what of that is due now: past its deadline or due within a
 * day, which fail the run. A result with no fix is not on a clock, so a count found is read beside what of it anyone can
 * yet act on; the line under the table and the log give the rest of the deadlines.
 */
export function findingsTable(rows: Row[]) {
  const line = (label: string, of: Row[]) => {
    const open = of.filter((row) => !row.excepted);
    const fixed = open.filter((row) => row.bucket !== 'none');
    const due = fixed.filter((row) => row.bucket === 'overdue' || row.bucket === 'day').length;
    return `| ${label} | ${of.length} | ${of.length - open.length} | ${open.length - fixed.length} | ${fixed.length} | ${due} |`;
  };
  return [
    '| Severity | Found | Excepted | No fix | Fix to install | Due now |',
    '| --- | --- | --- | --- | --- | --- |',
    ...SEVERITIES.map((s) =>
      line(
        s.toLowerCase(),
        rows.filter((row) => row.severity === s),
      ),
    ),
    line('all', rows),
  ];
}

/** The run's verdict, in counts alone: what fails it, and whether it passes; with the moves, which hold each reason. */
export function verdict(all: Row[], prove = false, moves: Move[] = []) {
  const open = all.filter((row) => !row.excepted);
  const bySeverity = Object.fromEntries(
    SEVERITIES.map((s) => [s, open.filter((row) => row.severity === s).length]),
  ) as Counts;
  const byBucket = Object.fromEntries(
    BUCKETS.map(([b]) => [b, open.filter((row) => row.bucket === b).length]),
  ) as Record<Bucket, number>;
  // A new High or Critical fails the run only with a fix to install: a red run always means a move not yet made.
  // New, too, on the first run that finds its fix out of its wait, where it was first seen inside it (`fixNew`).
  const isNew = (row: Row) =>
    (row.firstSeenToday || row.fixNew === true) && (row.severity === 'CRITICAL' || row.severity === 'HIGH');
  const newHigh = open.filter(isNew);
  const fresh = newHigh.filter((row) => row.bucket !== 'none').length;
  const waiting = newHigh.length - fresh;
  // A fix that exists and is inside its days: counted under no fix, and said apart.
  const inWait = open.filter((row) => row.bucket === 'none' && row.installable !== undefined).length;
  const failing = fresh + byBucket.overdue + byBucket.day;
  const lines = [
    `Deadlines: ${open.length} open results, ${all.length - open.length} excepted. By severity: ${SEVERITIES.map((s) => `${s.toLowerCase()} ${bySeverity[s]}`).join(', ')}.`,
    `By deadline: ${BUCKETS.map(([b, name]) => `${name} ${byBucket[b]}`).join(', ')}; ${inWait} of those with no fix have one inside its wait.`,
    `New high or critical (first seen today, or its fix out of its wait today): ${fresh} with a fix to install, ${waiting} with none yet, which fail nothing.`,
    failing
      ? prove
        ? `The real run would fail on ${fresh} new high or critical with a fix, ${byBucket.day} due within a day and ${byBucket.overdue} past their deadline; a proving run fails on none.`
        : `The run fails: ${fresh} new high or critical with a fix, ${byBucket.day} due within a day, ${byBucket.overdue} past their deadline.`
      : 'Nothing new at high or critical has a fix to install, and nothing is due within a day or past its deadline.',
  ];
  // Each reason with the moves that hold it, by name (a lockfile's by its file alone), as the run's last lines.
  const byResult = new Map<string, Move>();
  for (const move of moves) for (const each of move.results) byResult.set(each, move);
  const holding = (test: (row: Row) => boolean) => {
    const names = new Set<string>();
    for (const row of open.filter(test)) {
      const move = byResult.get(fingerprint(row.finding));
      if (move) names.add(`${publicMove(move).name}${move.lockfile ? '' : ` ${move.from}`}`);
    }
    return [...names];
  };
  if (failing) {
    const reasons: [string, (row: Row) => boolean][] = [
      ['New high or critical with a fix', (row) => isNew(row) && row.bucket !== 'none'],
      ['Due within a day', (row) => row.bucket === 'day'],
      ['Past its deadline', (row) => row.bucket === 'overdue'],
    ];
    for (const [reason, test] of reasons) {
      const count = open.filter(test).length;
      if (!count) continue;
      const names = holding(test);
      lines.push(`${reason}: ${count}, held by ${names.length ? names.join('; ') : 'no move the scan could make'}.`);
    }
  }
  const counts: DayCounts = {
    noFix: byBucket.none,
    excepted: all.length - open.length,
    overdue: byBucket.overdue,
    dueWithinDay: byBucket.day,
    newHighWithFix: fresh,
    newHighWithoutFix: waiting,
  };
  return { lines, bySeverity, byBucket, fresh, waiting, counts, passes: prove || failing === 0 };
}

/** The whole judgement of a scan's hand-off, against the time given: each result's row, its fix and its move. */
export async function assess(
  handoff: Handoff,
  sources: Sources,
  now: number,
  log: (line: string) => void = () => {},
  policy: Policy = POLICY,
) {
  // The state the last scan kept, or, with none to read, the alerts, which hold the same days: losing the state
  // resets no clock.
  const kept = (sources.state?.() ?? Promise.resolve({ none: 'this run reads none' })).then(async (answer) => {
    if ('state' in answer) return { state: answer.state };
    log(`No state to read (${answer.none}): each day is read from the alerts.`);
    return { ours: (await sources.alerts()).filter(isOurs) };
  });
  // With an image not read, the last run's findings of it, which only the state holds whole, before anything is
  // judged; otherwise the scan's own, and the state is read while the sources are.
  const carry = handoff.targets.some((target) => target.unread !== undefined)
    ? carried(handoff, await kept, policy, log, now)
    : carried(handoff, {}, policy);
  const findings = carry.findings;
  const excepted = new Set([...handoff.excepted, ...carry.excepted.keys()]);
  const [found, read] = await Promise.all([
    installable(
      findings,
      handoff.targets,
      sources,
      handoff.minimumReleaseAge ?? PNPM_DEFAULT_MINUTES,
      log,
      now,
      handoff.kubeVersion,
      excepted,
      policy.WAITS,
    ),
    kept,
  ]);
  if (read.state)
    log(`Each day read from the state run ${read.state.run} kept: ${read.state.findings.length} findings.`);
  const stood = read.state ? statedIn(findings, read.state) : stated(findings, read.ours, log);
  const seens = read.state
    ? seenIn(findings, handoff.targets, read.state, now)
    : seen(findings, handoff.targets, read.ours, now, time(handoff.started));
  // An image's or a chart's fix is installable once its content has waited its days, which only the state can say.
  const keys = findings.map((finding) => placeKey(placeOf(finding)));
  const last = read.state && { state: read.state, keyOf: placeKey };
  const own = [...found.fixes];
  const daysOf = (index: number) => found.days[index] ?? policy.WAITS.other;
  const waits = contentWaits(found, keys, last, daysOf, now, policy.WAITS.slackHours);
  // Any other fix inside its days (a tool's, k3s's, the Node an image runs) is recorded the same way, by its place:
  // the release it waits for, the day its wait began and the day it ends, so `waiting` names its pin too. Never a
  // lockfile's, whose package `moves.json` withholds.
  for (const [index, target] of found.fixes.entries()) {
    const day = found.at[index];
    const place = found.places[index];
    if (!target || day === undefined || day <= now || waits[index] || !place || place.kind === 'lockfile') continue;
    if (target.kind === 'image' || target.kind === 'chart' || target.kind === 'unbuilt') continue;
    const began = found.began[index];
    if (began === undefined) continue;
    waits[index] = [{ from: place.from, target: targetText(target), seen: dayText(began), day: dayText(day) }];
  }
  // A target that stands in from the state's sightings is held to its registry as a fix the state kept is (`listed`):
  // one whose tag is no longer listed, or whose digest is no longer served, is no target and is forgotten, and the
  // result is left with this run's own, on the day its content has waited.
  await Promise.all(
    found.fixes.map(async (target, index) => {
      const today = own[index];
      if (!target || !today || target === today || (await found.listed(index, target))) return;
      const waiting = waits[index]?.find((each) => each.target === targetText(today));
      found.fixes[index] = waiting ? today : undefined;
      found.at[index] = waiting ? time(waiting.day) : undefined;
      waits[index] = waits[index]?.filter((each) => each.target !== targetText(target));
    }),
  );
  // A fix the last run gave stands only where this run did not refuse the pin's releases as no better than the pin,
  // and where the route this run takes to the result's fix gives one of its kind (`fitsRoute`); and, where this run
  // has no target of its own that is installable today, the content's wait counted, only while its registry still has
  // its release: asked after the wait, which may put this run's own off.
  const states = await Promise.all(
    stood.map(async (state, index) => {
      if (!state || found.refused[index] || !fitsRoute(found.routes[index], state.target)) return undefined;
      const day = found.at[index];
      const own = found.fixes[index] !== undefined && day !== undefined && day <= now;
      return own || (await found.listed(index, state.target)) ? state : undefined;
    }),
  );
  const fixes = fixesOf(found.at, found.fixes, states, now);
  const held = fixes.map((fix, index) =>
    heldOf(fix, found.refused[index] === true, waits[index], waitMs(daysOf(index), policy.WAITS.slackHours), now),
  );
  /**
   * The day the wait of a result's fix began: a release's own day (`installable`), and for an image's or a chart's
   * content the scan's first sight of it, or the release of the Node it brings where that is later.
   */
  const beganOf = (index: number) => {
    const target = found.fixes[index];
    if (target?.kind !== 'image' && target?.kind !== 'chart') return found.began[index];
    const seen = waits[index]?.find((each) => each.target === targetText(target))?.seen;
    return seen === undefined ? undefined : Math.max(Date.parse(seen), found.began[index] ?? 0);
  };
  // A High or Critical first seen while its fix was inside its wait is new on the first run that finds the fix
  // installable (`rows`): the last run had none for it, and it was first seen on or after the day the wait began and
  // before the day it ended. One whose fix was out of its wait when it was first seen was new that day, and is not
  // again, whatever kept the last run from its fix (a source that did not answer).
  const fixNew = fixes.map((fix, index) => {
    const day = found.at[index];
    const first = seens[index]?.seen;
    const began = beganOf(index);
    if (!fix || stood[index] || day === undefined || day > now || first === undefined) return false;
    return began !== undefined && first >= began && first < day;
  });
  // A fix's day where it has one; a fix still inside its wait keeps its time, so its row starts no clock yet.
  const installableAt = fixes.map((fix, index) =>
    fix && fix.target.kind !== 'unbuilt' ? fix.day : (found.at[index] ?? 0) > now ? found.at[index] : undefined,
  );
  const judgedRows = rows(findings, excepted, installableAt, seens, now, fixNew);
  const judged: Judged[] = judgedRows.map((row, index) => {
    const where = found.places[index] ?? {
      kind: 'third-party' as Kind,
      name: row.finding.item,
      pin: { file: row.finding.file, line: row.finding.line },
      from: row.finding.installed,
    };
    return {
      finding: { ...row.finding, fix: fixes[index] },
      severity: row.severity,
      excepted: row.excepted,
      due: row.due,
      firstSeenToday: row.firstSeenToday || row.fixNew === true,
      ...where,
    };
  });
  return {
    rows: judgedRows,
    fixes,
    judged,
    waits,
    held,
    looked: found.looked,
    missed: found.missed,
    lookups: found.lookups,
    state: read.state,
    unread: carry.unread,
    excepted: carry.excepted,
  };
}

/** Runs each task, a few at a time; the first failure is thrown once all have settled. */
export async function pool(tasks: (() => Promise<void>)[], size = 8) {
  let next = 0;
  let failed: unknown;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++];
      try {
        await task?.();
      } catch (error) {
        failed ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: size }, worker));
  if (failed) throw failed;
}

/** A package's document in npm's registry: its whole name encoded, the scope's `@` kept, as the registry writes it. */
export const npmUrl = (name: string) => `https://registry.npmjs.org/${encodeURIComponent(name).replace(/^%40/, '@')}`;

/** A repository by its whole name, as crane reads it: Docker Hub's official images under docker.io/library/. */
export function registryName(repository: string) {
  if (hasRegistry(repository)) return repository;
  return `docker.io/${repository.includes('/') ? '' : 'library/'}${repository}`;
}

/**
 * crane's environment for a read with no credentials, as CI's jobs pull: a Docker config of its own with nothing in it,
 * so no login, credential helper or Podman's auth file is read (go-containerregistry's default keychain reads the first
 * it finds).
 */
export function anonymousEnv(work: string): NodeJS.ProcessEnv {
  const config = join(work, 'anonymous');
  mkdirSync(config, { recursive: true });
  writeFileSync(join(config, 'config.json'), '{}\n');
  const { DOCKER_AUTH_CONFIG: _, ...env } = process.env;
  return { ...env, DOCKER_CONFIG: config };
}

/**
 * The job's token, read once and taken out of the environment: the scan's own requests of GitHub's API carry it, and
 * nothing the scan starts (crane, yq, tar, Helm, Docker) is given it. crane and Trivy read GHCR with the login in
 * Docker's config file, and the rest read nothing that asks for one.
 */
export function takeToken(): string | undefined {
  const token = process.env.GH_TOKEN;
  delete process.env.GH_TOKEN;
  return token;
}

/**
 * A chart's versions in a repository's index, a file, with when each was published: read through yq, as the list reads
 * YAML. yq is given where it is found and the chart's name, and nothing else of the run's: no home, where the job's
 * login of the registry is kept.
 */
export async function indexVersions(file: string, chart: string): Promise<unknown> {
  const read = await run(
    'yq',
    [
      'eval',
      '--output-format=json',
      '--indent=0',
      '[.entries[strenv(CHART)][] | {"version": .version, "created": .created}]',
      file,
    ],
    {
      env: { PATH: process.env.PATH ?? '', CHART: chart },
      maxBuffer: 256 * 1024 * 1024,
      timeout: 5 * 60 * 1000,
    },
  );
  return JSON.parse(read.stdout);
}

/** What a run that keeps a state reads the last one with: the key, its own run, and the default branch. */
interface Keeps {
  key: Buffer;
  run: string;
  branch: string;
}

/**
 * The sources as the workflow has them: npm, Node's index, crane, Trivy on the scan's database, the API. The token is
 * given, never read from the environment, which `main` has taken it out of.
 */
export function realSources(
  handoff: Handoff,
  checkout: string,
  trivyImage: string,
  work: string,
  token?: string,
  keeps?: Keeps,
): Sources {
  const tools = realTools(trivyImage, handoff.cache, work);
  const anonymous = anonymousEnv(work);
  // Read once, outside any retry: a record that cannot be read fails the run with its own cause.
  const apiVersions = apiVersionsOf(checkout);
  // A package's document, asked once: its publish times, and its releases, with the rest of it let go.
  const packuments = new Map<string, Promise<{ time: Record<string, string>; releases: PackageVersions }>>();
  const packument = (name: string) => {
    let once = packuments.get(name);
    if (!once) {
      once = transient(async () => {
        const body = (await get(npmUrl(name), "npm's registry")) as Packument | undefined;
        if (!body?.time || typeof body.time !== 'object') throw new Error("npm's registry gave no publish times");
        return { time: body.time, releases: packageVersions(body) };
      });
      packuments.set(name, once);
    }
    return once;
  };
  // One HTTP read: the answer's status and text, or an error that names the source, never the package asked for (the
  // log gives counts alone), and is permanent for an answer trying again cannot change.
  const request = async (url: string, source: string, init: RequestInit = {}) => {
    const named = (error: unknown) => new Error(`${source}: ${reason(error)}`);
    const response = await fetch(url, { redirect: 'follow', ...init, signal: AbortSignal.timeout(120_000) }).catch(
      (error: unknown) => {
        throw named(error);
      },
    );
    if (response.status !== 404 && !response.ok) throw answered(source, response.status);
    const text = await response.text().catch((error: unknown) => {
      throw named(error);
    });
    return { status: response.status, text };
  };
  const json = (text: string, source: string): unknown => {
    try {
      return JSON.parse(text);
    } catch {
      throw new Error(`${source} gave an answer that is not JSON`);
    }
  };
  // A package Trivy read is one npm has: a 404 is a source not read, not a package with no fix.
  const get = async (url: string, source: string) => {
    const { status, text } = await request(url, source);
    if (status === 404) throw new Permanent(`${source} answered 404`);
    return json(text, source);
  };
  return {
    async published(name, version) {
      return (await packument(name)).time[version];
    },
    async versions(name) {
      return (await packument(name)).releases;
    },
    async served(reference) {
      // crane's `digest` asks with a HEAD, and with a GET only where a registry answers a HEAD with no digest.
      const { stdout } = await tools.retry(() =>
        run('crane', ['digest', registryName(reference)], { env: anonymous, timeout: 5 * 60 * 1000 }),
      );
      const digest = stdout.trim();
      if (!DIGEST.test(digest)) throw new Error(`crane gave no digest for ${reference}`);
      return digest;
    },
    // As the pin step reads it, from the registry as data: a refusal (no Node it can read) is an answer, not a pull to
    // try again.
    async node(image, digest) {
      return transient(() =>
        nodeInImage(image, digest, (url, init) =>
          fetch(url, { redirect: 'follow', ...init, signal: AbortSignal.timeout(300_000) }),
        ).catch((error: unknown) => {
          if (error instanceof PinsRefused) return undefined;
          throw error;
        }),
      );
    },
    async releases() {
      const body = await transient(() => get(NODE_INDEX, "Node's release index"));
      if (!Array.isArray(body)) throw new Error("Node's release index is not a list");
      return body as { version: string; date: string }[];
    },
    async tags(repository) {
      // Every tag, a line each, every page of them read.
      const { stdout } = await tools.retry(() =>
        run('crane', ['ls', registryName(repository)], { maxBuffer: 64 * 1024 * 1024, timeout: 5 * 60 * 1000 }),
      );
      return stdout.split('\n').filter(Boolean);
    },
    async k3s(release) {
      const tag = encodeURIComponent(release);
      const source = `k3s's release ${release}`;
      const listed = await transient(() =>
        request(`https://github.com/k3s-io/k3s/releases/download/${tag}/k3s-images.txt`, source),
      );
      // A tag whose release is not published yet: nothing to install.
      if (listed.status === 404) return undefined;
      const list = listed.text;
      const answer = await transient(() =>
        request(`https://api.github.com/repos/k3s-io/k3s/releases/tags/${tag}`, source, {
          headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        }),
      );
      const about = (answer.status === 404 ? {} : json(answer.text, source)) as {
        published_at?: unknown;
        prerelease?: unknown;
        draft?: unknown;
      };
      // A draft, or a release not yet published: nothing to install.
      if (typeof about.published_at !== 'string' || about.prerelease === true || about.draft === true) return undefined;
      const images = list
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
      if (!images.length) throw new Error(`k3s's release ${release} lists no images`);
      return { published: about.published_at, images };
    },
    image: (reference) =>
      tools.retry(() => tools.trivy(['image', '--scanners', 'vuln', '--image-src', 'remote', '--', reference])),
    async digest(reference) {
      // The tag's index, as scripts/ci-images.sh's `current` reads it: the SHA-256 of the raw manifest crane gives, with
      // no credentials.
      const { stdout } = await tools.retry(() =>
        run('crane', ['manifest', registryName(reference)], {
          env: anonymous,
          encoding: 'buffer',
          maxBuffer: 16 * 1024 * 1024,
          timeout: 5 * 60 * 1000,
        }),
      );
      return `sha256:${createHash('sha256').update(stdout).digest('hex')}`;
    },
    async manifests(reference) {
      // The raw manifest, as the registry gives it to a pull: an index lists each platform's manifest by digest. With the
      // job's registry credentials, so an image of ours in GHCR is read as it is pulled.
      const { stdout } = await tools.retry(() =>
        run('crane', ['manifest', registryName(byDigest(reference))], {
          encoding: 'buffer',
          maxBuffer: 16 * 1024 * 1024,
          timeout: 5 * 60 * 1000,
        }),
      );
      return manifestDigests(stdout);
    },
    async chartVersions(repo, chart) {
      const source = `the chart repository ${repo}`;
      if (!/^https:\/\/[\w.-]+(\/[\w.~-]+)*\/?$/.test(repo))
        throw new Permanent(`${source} is not an HTTPS repository`);
      const { status, text } = await transient(() => request(`${repo.replace(/\/$/, '')}/index.yaml`, source));
      if (status === 404) throw new Permanent(`${source} answered 404`);
      // The index read through yq: each version of the chart with when it was published.
      const file = join(work, `index-${createHash('sha256').update(repo).digest('hex').slice(0, 12)}.yaml`);
      writeFileSync(file, text);
      const versions = await indexVersions(file, chart);
      if (!Array.isArray(versions)) throw new Error(`${source} gave no versions of ${chart}`);
      return versions.filter(
        (each): each is { version: string; created: string } =>
          typeof each?.version === 'string' && typeof each?.created === 'string',
      );
    },
    render: (chart, kubeVersion) => tools.retry(() => tools.render(chart, checkout, kubeVersion, apiVersions)),
    async toolReleases(tool) {
      const repository = aquaRepository(readLock(checkout), tool);
      if (!repository) throw new Permanent(`mise.lock names no repository for ${tool}`);
      const source = `${tool}'s releases`;
      const answer = await transient(() =>
        request(`https://api.github.com/repos/${repository}/releases?per_page=100`, source, {
          headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
        }),
      );
      const body = json(answer.text, source);
      if (!Array.isArray(body)) throw new Error(`${source} is not a list`);
      // A release's day is its downloads' (`releasedAt`): an asset uploaded again to an older release is as young as
      // the upload.
      return (body as { tag_name?: unknown; published_at?: unknown; draft?: unknown; prerelease?: unknown }[]).flatMap(
        (release) => {
          const published = releasedAt(release);
          return typeof release.tag_name === 'string' &&
            published !== undefined &&
            release.draft !== true &&
            release.prerelease !== true
            ? [{ version: release.tag_name.replace(/^v/, ''), published }]
            : [];
        },
      );
    },
    async tool(tool, version) {
      const url = toolUrl(readLock(checkout), tool, version);
      if (!url) return undefined;
      const { status, bytes } = await transient(async () => {
        const response = await fetch(url, { redirect: 'follow', signal: AbortSignal.timeout(300_000) });
        if (response.status !== 404 && !response.ok) throw answered(`${tool} ${version}'s download`, response.status);
        return { status: response.status, bytes: Buffer.from(await response.arrayBuffer()) };
      });
      if (status === 404) return undefined;
      // Unpacked where Trivy reads it, as its own files: nothing in it runs.
      const dir = mkdtempSync(join(work, `${tool}-`));
      writeFileSync(join(dir, 'release.tar.gz'), bytes);
      await run('tar', [
        '--extract',
        '--gzip',
        '--no-same-owner',
        '--file',
        join(dir, 'release.tar.gz'),
        '--directory',
        dir,
      ]);
      return tools.retry(() => tools.trivy(['rootfs', '--scanners', 'vuln', '/src'], dir));
    },
    file(path) {
      const full = resolve(checkout, path);
      return full.startsWith(`${resolve(checkout)}/`) && existsSync(full) ? readFileSync(full, 'utf-8') : undefined;
    },
    async alerts() {
      if (!token) throw new Error('no token to read code scanning with');
      // Each page tried again, as a pull is: a run reads several hundred, and one dropped connection is no answer.
      const direct = realApi(token);
      const api = {
        ...direct,
        get: (path: string) =>
          transient(() =>
            direct.get(path).catch((error: unknown) => {
              // realApi names the status after the path: `GET /repos/…: 403 …`.
              const status = Number(/: (\d{3}) /.exec(error instanceof Error ? error.message : '')?.[1]);
              throw status ? answered('code scanning', status) : new Error(`code scanning: ${reason(error)}`);
            }),
          ),
      };
      const repository = handoff.repository;
      const [open, dismissed] = await Promise.all([
        alertsIn(api, repository, 'open'),
        alertsIn(api, repository, 'dismissed'),
      ]);
      // Those closed as fixed since the oldest alert still open was made, the most recently updated first: an alert a
      // re-pin split closed when the next opened, so nothing older can give an open alert its day; a rename's, closed
      // by this run, is among them.
      const oldest = Math.min(
        time(handoff.started),
        ...[...open, ...dismissed].map((alert) => time(alert.created_at)).filter((n) => !Number.isNaN(n)),
      );
      const fixed = await alertsIn(api, repository, 'fixed', {
        query: '&sort=updated&direction=desc',
        while: (alert) => !(time(alert.updated_at ?? alert.fixed_at) < oldest - SPLIT),
      });
      return [...open, ...dismissed, ...fixed];
    },
    async state() {
      if (!keeps) return { none: 'this run holds no key' };
      if (!token) throw new Error('no token to read the last state with');
      const direct = realStateApi(token);
      const named = (error: unknown) => {
        const status = Number(/: (\d{3})\b/.exec(error instanceof Error ? error.message : '')?.[1]);
        return status ? answered("the scan's runs", status) : new Error(`the scan's runs: ${reason(error)}`);
      };
      // The API asks again itself on what may pass (`realStateApi`): what reaches here is its last word.
      const api = {
        json: (path: string) => direct.json(path).catch((error: unknown) => Promise.reject(named(error))),
        bytes: (path: string) => direct.bytes(path).catch((error: unknown) => Promise.reject(named(error))),
      };
      try {
        const kept = await latest(api, handoff.repository, keeps.branch, keeps.run);
        if (!kept) return { none: 'no earlier run kept one that is still there' };
        return { state: openKept(kept, keeps.key, handoff.repository) };
      } catch (error) {
        // A state that does not open is a state lost, never a reason to lose a day: the alerts hold them all.
        if (error instanceof StateError) return { none: error.message };
        throw error;
      }
    },
  };
}

/** A package's document in npm's registry, as far as it is read. */
interface Packument {
  time: Record<string, string>;
  versions?: Record<string, { deprecated?: unknown } | null> | undefined;
  'dist-tags'?: { latest?: unknown } | undefined;
}

/** A package's releases, from its document: each version it still has that is no prerelease and not deprecated. */
export function packageVersions(body: Packument): PackageVersions {
  const latest = body['dist-tags']?.latest;
  const versions = Object.entries(body.versions ?? {}).flatMap(([version, about]) => {
    const published = body.time[version];
    return /^\d+\.\d+\.\d+$/.test(version) && typeof published === 'string' && !about?.deprecated
      ? [{ version, published }]
      : [];
  });
  return { ...(typeof latest === 'string' ? { latest } : {}), versions };
}

/** A reference as it is read: one pinned by tag and digest by its digest alone, which is what the pin holds. */
export function byDigest(reference: string) {
  const { repository, digest } = splitReference(reference);
  return digest ? `${repository}@${digest}` : reference;
}

/** A raw manifest's digest, and the digests of the platform manifests it lists when it is an index. */
export function manifestDigests(raw: Buffer) {
  const digest = `sha256:${createHash('sha256').update(raw).digest('hex')}`;
  let body: unknown;
  try {
    body = JSON.parse(raw.toString('utf-8'));
  } catch {
    throw new Error('a registry gave a manifest that is not JSON');
  }
  const listed = (body as { manifests?: unknown }).manifests;
  const platforms = (Array.isArray(listed) ? listed : [])
    .map((each) => (each as { digest?: unknown }).digest)
    .filter((each): each is string => typeof each === 'string' && DIGEST.test(each));
  return { digest, platforms: [...new Set(platforms)].sort() };
}

/**
 * Every image target the scan read, with its digests and its pin, for `moves.json`'s `scanned`. An image that was not
 * pulled was not scanned, and is not listed; nor is one whose manifest the registry does not give, which costs that
 * image its place and no other, and is handed to `missed`, once an image, for the run to fail on at its end. Either
 * way a pod that runs it is, to a reader of the file, one the scan did not read that day.
 */
export async function scannedImages(
  targets: ReadTarget[],
  sources: Pick<Sources, 'manifests'>,
  missed: (image: string, why: string) => void = () => {},
): Promise<ScannedImage[]> {
  const read = new Map<string, Promise<{ digest: string; platforms: string[] } | undefined>>();
  const out: ScannedImage[] = [];
  await pool(
    targets
      .filter((target) => target.image && target.unread === undefined)
      .map((target) => async () => {
        const image = target.image ?? '';
        let once = read.get(image);
        if (!once) {
          once = sources.manifests(image).catch((error: unknown) => {
            missed(image, firstLine(error) ?? '');
            return undefined;
          });
          read.set(image, once);
        }
        const manifests = await once;
        if (!manifests) return;
        const { digest, platforms } = manifests;
        const pinned = splitReference(image).digest;
        out.push({
          kind: target.kind,
          item: target.name ?? target.label,
          image,
          digests: [...new Set([digest, ...(pinned ? [pinned] : []), ...platforms])],
          pin: target.pin ?? { file: target.file, line: target.line ?? 1 },
        });
      }),
  );
  return out;
}

/** The scanned checkout's mise.lock. */
const readLock = (checkout: string) => {
  const file = join(checkout, 'mise.lock');
  return existsSync(file) ? readFileSync(file, 'utf-8') : '';
};

/** A tool's section of mise.lock: from its header to the next tool's. */
const lockSection = (lock: string, tool: string) => {
  const plain = lock.indexOf(`[[tools.${tool}]]\n`);
  const start = plain >= 0 ? plain : lock.indexOf(`[[tools."${tool}"]]\n`);
  if (start < 0) return undefined;
  const next = lock.indexOf('\n[[tools.', start + 1);
  return lock.slice(start, next < 0 ? undefined : next);
};

/** The GitHub repository mise.lock's aqua backend names for a tool (`aqua:pnpm/pnpm`), or undefined. */
export function aquaRepository(lock: string, tool: string) {
  const backend = /^backend = "aqua:([\w.-]+\/[\w.-]+)"$/m.exec(lockSection(lock, tool) ?? '')?.[1];
  return backend;
}

/** A tool's download for linux-x64 at another version, from mise.lock's at the locked one, on its publisher's releases. */
export function toolUrl(lock: string, tool: string, version: string) {
  const section = lockSection(lock, tool) ?? '';
  const locked = /^version = "([^"]+)"$/m.exec(section)?.[1];
  const platform = section.indexOf('platforms.linux-x64');
  const url = platform < 0 ? undefined : /^url = "([^"]+)"$/m.exec(section.slice(platform))?.[1];
  const repository = aquaRepository(lock, tool);
  if (!locked || !url || !repository || !/^[\w.+-]+$/.test(version)) return undefined;
  if (!url.startsWith(`https://github.com/${repository}/releases/download/`) || !url.endsWith('.tar.gz'))
    return undefined;
  return url.split(locked).join(version);
}

/** An answer trying again cannot change: a 4xx but 429. */
class Permanent extends Error {}

/** A source that gave no answer, by the name the log gives it: what `installable` contains to the results that asked it. */
class Unanswered extends Error {
  readonly source: string;
  constructor(source: string) {
    super(`${source} could not be read`);
    this.source = source;
  }
}

/** Tries again on a dropped connection, a timeout, a 429 or a 5xx, as a pull is tried; a permanent answer at once. */
const transient = <T>(what: () => Promise<T>) =>
  retried(what, { waits: PULL_WAITS, permanent: (error) => error instanceof Permanent });

const answered = (source: string, status: number) =>
  status === 429 || status >= 500
    ? new Error(`${source} answered ${status}`)
    : new Permanent(`${source} answered ${status}`);

/** Why a fetch failed: its message, and the cause undici keeps beneath "fetch failed" (ECONNRESET, a TLS error). */
const reason = (error: unknown) => {
  const message = firstLine(error);
  const cause = (error as { cause?: { code?: string; message?: string } } | undefined)?.cause;
  return cause ? `${message} (${cause.code ?? cause.message ?? 'no cause given'})` : message;
};

const firstLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 300);

/**
 * Each result's message ended with its fix, in the SARIF the scan wrote and in the comments its excepted alerts are
 * dismissed with (keyed by the message, sarif.ts's `alertKey`): what is uploaded is what was judged.
 */
export function rewrite(file: Sarif, excepted: Record<string, string>, findings: Finding[]) {
  const byFingerprint = new Map(findings.map((finding) => [fingerprint(finding), finding]));
  for (const run of file.runs)
    for (const result of run.results) {
      const finding = byFingerprint.get(result.partialFingerprints['vulnerabilities/v1'] ?? '');
      if (finding?.fix) result.message.text = messageOf(finding);
    }
  const keys: Record<string, string> = {};
  const byKey = new Map(
    findings.map((finding) => [alertKey({ ...finding, fix: undefined, move: undefined }), finding]),
  );
  for (const [key, comment] of Object.entries(excepted)) {
    const finding = byKey.get(key);
    keys[finding ? alertKey(finding) : key] = comment;
  }
  return { file, excepted: keys };
}

/** The state a run keeps: each result as it was judged, with its day, its fix and its move's place. */
export function stateOf(
  repository: string,
  run: string,
  rows: Row[],
  findings: Finding[],
  routine: StateRoutine[] = [],
  waits: (StateWait[] | undefined)[] = [],
  /** Each result's pin's place in the run's `waiting`, from 1, where it waits there. */
  waiting: (number | undefined)[] = [],
): State {
  return {
    version: STATE_VERSION,
    repository,
    run,
    findings: findings.map((finding, index) => ({
      advisory: finding.advisory,
      package: finding.package,
      installed: finding.installed,
      file: finding.file,
      line: finding.line,
      repository: itemOf(finding.label),
      severity: finding.severity,
      ...(finding.fixed ? { fixed: finding.fixed } : {}),
      type: finding.type,
      // Its own day, where its place's is an older result's: the place's day is the earliest of those it still has.
      seen: dayText(rows[index]?.own ?? rows[index]?.seen ?? Number.NaN),
      ...(finding.fix ? { fix: fixOf(finding.fix) } : {}),
      ...(finding.fix && finding.move ? { move: finding.move.index } : {}),
      ...(waiting[index] !== undefined && !(finding.fix && finding.move) ? { waiting: waiting[index] } : {}),
      ...(waits[index]?.length ? { waits: waits[index] } : {}),
      // The rest of it, which makes the same result again on a run that cannot pull its image (`carried`).
      item: finding.item,
      ...(finding.listed === undefined ? {} : { listed: finding.listed }),
      label: finding.label,
      ...(finding.publisher === undefined ? {} : { publisher: finding.publisher }),
      ...(finding.score === undefined ? {} : { score: finding.score }),
      ...(finding.path === undefined ? {} : { path: finding.path }),
      ...(finding.title === undefined ? {} : { title: finding.title }),
      ...(finding.url === undefined ? {} : { url: finding.url }),
    })),
    // The day's routine listing, on a day that has one: a state with none has no word of it.
    ...(routine.length ? { routine } : {}),
  };
}

/** The verdict a scan's step after the upload fails on: written before it, read after. */
export interface Saved {
  passes: boolean;
  lines: string[];
  /** Each image not read, which fails the run whatever the deadlines say. */
  unread?: Unread[];
  /** Each source that did not answer, which fails it too: what was judged without one may be judged wrongly. */
  missed?: Missed[];
}

/** A source that did not answer, as the log names it: never what was asked of npm. */
const missedLine = (each: Missed) =>
  `Source not read: ${each.source} (${each.why}): ${each.results === undefined ? 'the image is left out of those scanned in moves.json' : `${each.results} ${each.results === 1 ? 'result was' : 'results were'} judged without it, and ${each.results === 1 ? 'keeps' : 'keep'} the fix the last run gave`}.`;

/**
 * How a run that uploaded ends: the verdict's last lines, an error for each reason it fails, and its exit code. It
 * fails on the deadlines' verdict, on an image not read, and on a source that did not answer: everything was judged,
 * uploaded and kept, and the run is red so that what was not read is seen and read again.
 */
export function ending(saved: Saved): { lines: string[]; code: number } {
  const unread = saved.unread ?? [];
  const missed = saved.missed ?? [];
  return {
    lines: [
      ...saved.lines,
      ...(saved.passes ? [] : [`::error::${saved.lines.find((line) => line.startsWith('The run fails')) ?? ''}`]),
      ...unread.map((each) => `::error::${unreadLine(each)}`),
      ...missed.map((each) => `::error::${missedLine(each)}`),
    ],
    code: saved.passes && !unread.length && !missed.length ? 0 : 1,
  };
}

/** An image not read, as the log names it once its findings are settled. */
const unreadLine = (each: Unread) =>
  `Image not read: ${each.name}: ${each.why}. ${each.carried ? `Its ${each.carried} ${each.carried === 1 ? 'finding is' : 'findings are'} the last run's.` : 'It has no finding to carry, so no alert of it closes.'}`;

const USAGE =
  'Usage: GH_TOKEN=<token> deadlines.ts <scan out dir> --checkout <dir> --trivy-pin <Dockerfile> (--write [--state <branch>] | --prove) [--memo <file> [--memo-day <YYYY-MM-DD>]]\n' +
  '       deadlines.ts --verdict <scan out dir>';

export async function main(args: string[]): Promise<number> {
  // The policy is `main`'s, whatever commit runs this: with no table of waits there is nothing to judge a fix by.
  if (!(POLICY as { WAITS?: unknown }).WAITS) {
    console.log(
      "::error::main's policy/vulnerabilities.ts has no table of waits (WAITS): nothing is read or uploaded.",
    );
    return 1;
  }
  const option = (name: string) => {
    const at = args.indexOf(name);
    return at >= 0 ? args[at + 1] : undefined;
  };
  // After the upload: the verdict judged before it, its last lines, and the run's end.
  const after = option('--verdict');
  if (after) {
    const saved = JSON.parse(readFileSync(join(after, 'verdict.json'), 'utf-8')) as Saved;
    const end = ending(saved);
    for (const line of end.lines) console.log(line);
    return end.code;
  }
  const [dir] = args.filter(
    (arg, i) => !arg.startsWith('--') && !args[i - 1]?.match(/^--(checkout|trivy-pin|memo|memo-day|state)$/),
  );
  const checkout = option('--checkout');
  const pinFile = option('--trivy-pin');
  const prove = args.includes('--prove');
  const write = args.includes('--write');
  const memoFile = option('--memo');
  // The day the workflow keyed the file by, so a run that crosses midnight keeps the answers under the key it read.
  const memoDay = option('--memo-day');
  // The default branch, for a run that keeps a state: it reads the last one kept there, and writes the next.
  const branch = option('--state');
  if (
    !dir ||
    !checkout ||
    !pinFile ||
    prove === write ||
    (args.includes('--state') && (!branch || branch.startsWith('--') || !write)) ||
    (args.includes('--memo') && !memoFile) ||
    (memoDay !== undefined && !/^\d{4}-\d{2}-\d{2}$/.test(memoDay))
  ) {
    console.error(USAGE);
    return 2;
  }
  const pin = trivyPin(readFileSync(pinFile, 'utf-8'));
  if (!pin?.[1]) {
    console.error(`::error::No Trivy pin in ${pinFile}`);
    return 1;
  }
  const handoff = JSON.parse(readFileSync(join(dir, 'deadlines.json'), 'utf-8')) as Handoff;
  const run = /^\d+$/.test(process.env.GITHUB_RUN_ID ?? '') ? process.env.GITHUB_RUN_ID : undefined;
  const token = takeToken();
  let keeps: Keeps | undefined;
  if (branch) {
    // A run that keeps a state and cannot is stopped here, before anything is read: a scan with no state to hand on
    // would have the next read the alerts every day, and say nothing.
    try {
      if (!run) throw new StateError('GITHUB_RUN_ID names no run to keep the state on');
      keeps = { key: readKey(process.env[STATE_KEY] ?? ''), run, branch };
      // Read once, as the token is: nothing this starts (Trivy, crane, Helm) inherits it.
      delete process.env[STATE_KEY];
    } catch (error) {
      console.error(`::error::The state cannot be kept: ${firstLine(error)}. The run fails, and nothing is uploaded.`);
      return 1;
    }
  }
  const work = join(resolve(dir), 'deadlines');
  mkdirSync(work, { recursive: true });
  const now = Date.now();
  const real = realSources(handoff, checkout, pin[1], mkdtempSync(join(work, 'work-')), token, keeps);
  const memo = memoFile ? readMemo(memoFile, memoDay ?? dayOf(now)) : undefined;
  const asked: MemoCount = { kept: 0, asked: 0 };
  // The Helm that renders a chart, from this repository's mise.lock, in the key of each rendering kept.
  const helm = memo ? (await promisify(execFile)('helm', ['version', '--short'])).stdout.trim() : '';
  // Every lookup is counted as it is made, so the routine listing's own can be said.
  const made = { made: 0 };
  const sources = counted(memo ? memoised(real, memo, asked, helm) : real, made);
  let judged: Awaited<ReturnType<typeof assess>>;
  try {
    judged = await assess(handoff, sources, now, (line) => console.log(line));
  } catch (error) {
    const nothing = `The run fails${write ? ', and nothing is uploaded' : ''}.`;
    console.error(
      error instanceof NotCarried
        ? `::error::${error.message}. ${nothing}`
        : `::error::The deadlines could not be read: ${firstLine(error)}. ${nothing}`,
    );
    return 1;
  }
  const context: Context = {
    repository: handoff.repository,
    app: handoff.repository === APP,
    now,
    // The policy is `main`'s, whatever commit runs this: one from before it listed any has none.
    benched: ((POLICY as { BENCHED?: typeof POLICY.BENCHED }).BENCHED ?? []).map((each) => each.package),
  };
  // The pins that are merely behind, each a routine move after the findings' (routine.ts): a pin a finding's move has
  // is not looked up. Nothing here fails the run, or changes what it judged.
  const leave = (POLICY as { ROUTINE?: typeof POLICY.ROUTINE }).ROUTINE?.leave;
  const policy = leave && { waits: POLICY.WAITS, leave };
  const lookedBefore = { made: made.made, kept: asked.kept };
  let listed = policy !== undefined;
  let listing: Listing = {
    behind: [],
    records: [],
    counts: { pins: 0, listed: 0, waiting: 0, current: 0, left: 0, unread: 0 },
  };
  try {
    listing = await routine({
      repository: handoff.repository,
      targets: handoff.targets,
      sources,
      lookups: judged.lookups,
      policy,
      last: judged.state?.routine,
      seen: sightings(judged.state),
      taken: pinsOf(moves(judged.judged, context)),
      minimumReleaseAge: handoff.minimumReleaseAge ?? PNPM_DEFAULT_MINUTES,
      now,
      log: (line) => console.log(line),
    });
  } catch (error) {
    listed = false;
    console.log(
      `::warning::The pins that are behind could not be listed (${firstLine(error)}): no routine move today.`,
    );
  }
  const routineLine = routineSummary(listing, policy, {
    made: made.made - lookedBefore.made,
    kept: asked.kept - lookedBefore.kept,
  });
  const list = moves(judged.judged, context, listing.behind);
  // Each source that did not answer: the run fails on them after the upload, and a proving run only says so.
  const missed: Missed[] = [...judged.missed];
  // Each result in a move names its place in moves.json and the run, after its fix (fixes.ts), so the alerts tie to it.
  let scanned: ScannedImage[];
  try {
    scanned = await scannedImages(handoff.targets, sources, (image, why) =>
      missed.push({ source: `The digests of ${image}`, why }),
    );
  } catch (error) {
    console.error(
      `::error::The images scanned could not be listed with their digests: ${firstLine(error)}. The run fails${write ? ', and nothing is uploaded' : ''}.`,
    );
    return 1;
  }
  const { lines, bySeverity, passes, counts } = verdict(judged.rows, prove, list);
  // Each pin with a fix, or a routine update, that is no move today, and why: none is an empty list.
  const waits = waiting(judged.judged, judged.held, listing.waits);
  const file = movesFile(
    list,
    context,
    run,
    scanned,
    counts,
    bySeverity,
    listed ? { unread: listing.counts.unread } : undefined,
    waits,
  );
  const tags = new Map<string, MoveTag>();
  if (run)
    for (const [index, move] of list.entries())
      for (const each of move.results) tags.set(each, { index: index + 1, run });
  if (memo && memoFile) {
    writeMemo(memoFile, memo);
    console.log(
      `Lookups of registries and releases: ${asked.kept} answered from the day's (${memo.day}), ${asked.asked} asked.`,
    );
  }
  const looked = `Read the publish times of ${judged.looked.npm} npm versions, ${judged.looked.images} newer images, ${judged.looked.charts} charts' renderings and ${judged.looked.tools} tools' releases. Images k3s's release brings: ${judged.looked.k3s.fixed} results fixed by a later k3s release, ${judged.looked.k3s.none} not yet. Lines no longer built: ${judged.looked.unbuilt} results. Sources not read: ${judged.looked.unanswered.sources}, which ${judged.looked.unanswered.results} results were judged without.`;
  const table = movesTable(file);
  const images = `Images scanned, each in moves.json with its digests and pin: ${file.scanned.length} (${new Set(file.scanned.map((each) => each.image)).size} references).`;
  for (const line of [looked, routineLine, images, ...table, '', ...lines]) console.log(line);
  for (const each of judged.unread) console.log(`::warning::${unreadLine(each)} The run fails on it after the upload.`);
  for (const each of missed.filter((one) => one.results === undefined))
    console.log(`::warning::${missedLine(each)}${write ? ' The run fails on it after the upload.' : ''}`);
  writeFileSync(join(dir, 'moves.json'), `${JSON.stringify(file, null, 2)}\n`);
  if (write) {
    // What is uploaded carries each fix: the SARIF's messages, and the excepted alerts' keys, which name them.
    const sarifPath = join(dir, 'vulnerabilities.sarif');
    const exceptionsPath = join(dir, 'exceptions.json');
    const exceptions = JSON.parse(readFileSync(exceptionsPath, 'utf-8')) as {
      repository: string;
      excepted: Record<string, string>;
    };
    const findings = judged.judged.map((each) => ({ ...each.finding, move: tags.get(fingerprint(each.finding)) }));
    // The scan's own file, or, where an image was not read and it wrote none, the same file made of every finding,
    // the carried among them, with the comment each carried result an exception excepts is dismissed with.
    const results = judged.unread.length
      ? sarif(findings, pin[2])
      : (JSON.parse(readFileSync(sarifPath, 'utf-8')) as Sarif);
    const rewritten = rewrite(results, { ...exceptions.excepted, ...Object.fromEntries(judged.excepted) }, findings);
    const over = overLimits(rewritten.file);
    if (over.length) {
      console.error(
        `::error::With each fix in its message, the results are over code scanning's limits: ${over.join('; ')}. Nothing is uploaded.`,
      );
      return 1;
    }
    writeFileSync(sarifPath, JSON.stringify(rewritten.file));
    writeFileSync(exceptionsPath, JSON.stringify({ ...exceptions, excepted: rewritten.excepted }));
    writeFileSync(
      join(dir, 'verdict.json'),
      JSON.stringify({ passes, lines: lines.slice(3), unread: judged.unread, missed } satisfies Saved),
    );
    // The state the next scan and the worker read, sealed: what was judged, as it is uploaded.
    if (keeps) {
      const routines = recorded(listing.records, list);
      const places = new Map(waits.flatMap((each, at) => each.results.map((result) => [result, at + 1] as const)));
      const waitingAt = judged.judged.map((each) => places.get(fingerprint(each.finding)));
      const state = stateOf(handoff.repository, keeps.run, judged.rows, findings, routines, judged.waits, waitingAt);
      writeFileSync(join(dir, STATE_FILE), seal(state, keeps.key));
      console.log(
        `State kept for the next run: ${state.findings.length} findings${state.routine ? ` and ${state.routine.length} releases a pin is behind` : ''}, sealed.`,
      );
    }
  }
  if (process.env.GITHUB_STEP_SUMMARY)
    appendFileSync(
      process.env.GITHUB_STEP_SUMMARY,
      [
        '### Findings and deadlines',
        '',
        ...findingsTable(judged.rows),
        '',
        ...lines.slice(2),
        ...judged.unread.map((each) => `- ${unreadLine(each)}`),
        ...missed.map((each) => `- ${missedLine(each)}`),
        '',
        '### Moves',
        '',
        ...table,
        '',
      ].join('\n'),
    );
  // A run that writes for the upload fails after it, on the verdict it saved; a proving run fails on none.
  return 0;
}

if (import.meta.main) process.exitCode = await main(process.argv.slice(2));
