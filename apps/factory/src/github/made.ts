/**
 * The moves no pin's line can write, made by the scan with the pin step: a lockfile's package, which pnpm moves, a tool
 * mise pins, which mise locks, and an image that brings another pin with it (`bringsPins`: the Node it runs, or
 * Playwright's library), whose `FROM`s the step moves with what it brings. Each is the pin step's own move
 * (apps/runner/src/pins.ts), made by scripts/derive.ts on the commit the scan read, in the scan's run (scripts/pins.ts),
 * and sealed with the scan's key beside its state, since what it writes names a package the public list withholds: the
 * artifact `pins`.
 *
 * In the factory they are the pin watch's moves, which it commits (`madeByStep`). In the app they are the line's
 * (`madeByLine`), which its pin step makes again on main's tip and commits itself: what the scan made of them is the
 * time it made them as of and the digest it was given for each tag it asked (`askedIn`), which the line's pin step is
 * given, so the line makes them as the scan did.
 *
 * The moves are made in groups, by the files they write, as the pin watch keeps one pull request for a file's moves:
 * every lockfile move of the day in one, every move of mise's in another, a file's routine updates (`isRoutine`) apart
 * from the moves a finding asks for, so that none of them can hold up a fix. Each group's moves are made in the order of
 * `moves.json`, each on what the ones before it wrote, and a move the step refuses is undone and named with the step's
 * words, which may name its package; the rest of its group go on. The review gate makes the same moves in the same
 * order again on main's tip (scripts/move.ts), with the same step, as of the scan's time and with the digests the
 * scan's step was given for each tag it asked (`MadeGroup.asked`), and compares.
 *
 * Nothing here runs anything: it says which move is made so and what it is, and seals and opens what the scan made.
 */

import type { Move as PinStepMove } from '../../../runner/src/pins.ts';
import { moveOf } from '../patching/move-of.ts';
import { readTarget } from '../vulnerabilities/fixes.ts';
import { APP, isRoutine } from '../vulnerabilities/moves.ts';
import type { MoveFinding, ReadMove } from '../vulnerabilities/read-moves.ts';
import { bringsPins, libraryOf, REFUSAL_KINDS, type RefusalKind, runsNode } from '../vulnerabilities/registry.ts';
import { openJson, StateError, sealJson } from '../vulnerabilities/state.ts';

export type { RefusalKind };

/** The scan's artifact of the moves it made, and the file in it. */
export const MADE_ARTIFACT = 'pins';
export const MADE_FILE = 'pins.sealed';
/** The shape of the file: a reader refuses a version it does not know. */
export const MADE_VERSION = 1;

/**
 * One group of moves the scan made: those that write the same files, are named `major` or not alike, and are routine
 * updates or not alike.
 */
export interface MadeGroup {
  /** The files its moves write, sorted: the pin watch's branch is named for them. */
  files: string[];
  /** Whether its moves are those the review gate will name `major` (`namedMajor`), which ride apart. */
  major: boolean;
  /** Whether its moves are routine updates (`isRoutine`), which ride apart from a finding's; absent where they are not. */
  routine?: boolean | undefined;
  /** The moves made, by their place in `moves.json` (from 1), in the order they were made. */
  moves: number[];
  /** The moves the step refused, by their place. */
  refused: Refused[];
  /** Every file the made moves wrote, whole, where it differs from the commit scanned. */
  changed: { path: string; text: string }[];
  /**
   * What each made move moved, as its diff shows it: a package and the versions the lockfile resolves it at before and
   * after (`npm`), or a tool, Node or an image and the version it pinned and pins.
   */
  steps: MadeStep[];
  /**
   * Each tag of an image the step asked its registry for, with the digest it was given (scripts/derive.ts), so the
   * review gate makes the same moves with the same answers. Absent from a run before it was kept.
   */
  asked?: Asked[] | undefined;
}

/**
 * A move the step refused: its place, the step's words, which are for a person and may name a package, and what the
 * step said of the refusal as it made it (apps/runner/src/pins.ts's `refusalOf`): its kind, and of a `resolved` one
 * the releases pnpm took past the target. A file sealed before the step said a kind has none, and is read by the
 * words (`kindOf`).
 */
export interface Refused {
  move: number;
  reason: string;
  /**
   * The step's word for it: one of `REFUSAL_KINDS`. From a later step it may be anything, as `past` may: the file is
   * held to neither, and they are read only through `kindOf` and `pastOf`, which take what they know.
   */
  kind?: unknown;
  past?: unknown;
}

/** A tag of an image, and the digest its registry gave it when the scan's step asked. */
export interface Asked {
  image: string;
  tag: string;
  digest: string;
}

/** One made move, as its pull request's diff shows it. */
export interface MadeStep {
  move: number;
  ecosystem: PinStepMove['ecosystem'];
  name: string;
  before: string[];
  after: string[];
}

/** What the scan made, for one run. */
export interface Made {
  version: typeof MADE_VERSION;
  repository: string;
  run: string;
  /** The commit it made them on: the one the run scanned. */
  commit: string;
  groups: MadeGroup[];
}

/**
 * A Critical by Trivy's own rating, as the state gives a finding (`severity`). A publisher's rating, which the move's
 * counts and deadline take where it is higher, may hold a major and never release one: the party that ships the major
 * cannot ask for its merge. Node's own advisories are rated by Node alone (scan.ts's `nodeFindingsOf`), so none of
 * them is one.
 */
export const trivysCritical = (finding: Pick<MoveFinding, 'severity' | 'type'>): boolean =>
  finding.severity === 'CRITICAL' && finding.type !== 'node';

/**
 * Whether the review gate names a move `major` (scripts/move.ts): across a major, clearing no Critical by Trivy's own
 * rating (`trivysCritical`). A routine update across a major clears nothing, and is one.
 */
export const namedMajor = (move: Pick<ReadMove, 'major' | 'findings'>): boolean =>
  move.major && !move.findings.some(trivysCritical);

/**
 * The digest each tag of an image was found at by the scan's step, each tag once: the first group's answer where two
 * asked the same tag. None from a run before it kept them.
 */
export function askedIn(made: Pick<Made, 'groups'>): Asked[] {
  const asked = new Map<string, Asked>();
  for (const group of made.groups)
    for (const each of group.asked ?? []) {
      const key = `${each.image}:${each.tag}`;
      if (!asked.has(key)) asked.set(key, each);
    }
  return [...asked.values()];
}

/** What says which of its files' pull requests a move is in: whether it is named `major`, and whether it is routine. */
export type Apart = Pick<ReadMove, 'major' | 'findings' | 'clears' | 'lane'>;

/**
 * The group a move the step makes is in: the files it writes, whether it is named `major`, and whether it is a routine
 * update.
 */
export const groupOf = (move: Pick<ReadMove, 'lockfile' | 'pins' | 'name' | 'repository'> & Apart) => ({
  files: writtenBy(move),
  major: namedMajor(move),
  routine: isRoutine(move),
});

/** One key for a group, the same for its moves and for what the scan made of them. */
export const groupKey = (group: { files: readonly string[]; major: boolean; routine?: boolean | undefined }) =>
  JSON.stringify([[...group.files].sort(), group.major, group.routine === true]);

const MISE = /(^|\/)mise\.(toml|lock)$/;
const LOCKFILE = /(^|\/)pnpm-lock\.yaml$/;

/**
 * Whether a move of the factory's is made by the pin step, not by a pin's edit: a lockfile's, one mise pins, or an
 * image's that brings another pin with it (`bringsPins`), whose `FROM`s alone would leave what it brings behind.
 */
export const madeByStep = (move: Pick<ReadMove, 'lockfile' | 'pins' | 'name' | 'to'>): boolean =>
  move.lockfile ||
  move.pins.some((pin) => MISE.test(pin.file)) ||
  (readTarget(move.to)?.kind === 'image' && bringsPins(move.name));

/**
 * Whether a move of the app's is made by its line's pin step, not by a pin's edit: a lockfile's, or an image's that
 * brings another pin with it (`bringsPins`), Node among them. The review gate makes the same moves so (scripts/move.ts).
 */
export const madeByLine = (move: Pick<ReadMove, 'lockfile' | 'name'>): boolean =>
  move.lockfile || bringsPins(move.name);

/**
 * The files the factory's moves of mise's are grouped by, whatever their own pins: a move of Node, at any image that
 * runs it, and a move of any other tool mise pins (k3d's two images, pinned in `mise.lock` alone). `mise.toml` pins
 * one release of Node for every image that runs it, so the step moves Node there, in `mise.lock` and at each of those
 * images' `FROM`s for any of them (apps/runner/src/pins.ts's `moveImage`), and a tool's move writes its entry of
 * `mise.lock`. Each group is made whole on the commit the scan read, so two groups would each write `mise.lock`
 * whole: once one merged, the other's file would differ from `main`'s and wait for the next scan. One group is one
 * pull request for the day's moves of mise's, as the lockfile's are one.
 */
export const MISE_FILES: readonly string[] = ['mise.lock', 'mise.toml'];

/**
 * The files a move the step makes writes, by which it is grouped: a lockfile's, where the scan found its package (its
 * pin at an image of ours that carries the package is moved by a deploy, after the merge), an image's Dockerfiles,
 * beside which it writes the Node it brings, or in the factory, for an image that runs Node and for anything mise
 * pins, mise's own (`MISE_FILES`). An image with a library is grouped by the lockfile, as the day's lockfile moves
 * are: it writes the lockfile too, and one pull request for the lockfile's moves leaves none to wait for another's
 * merge. The app's line makes its moves itself, by its ticket, and its groups are as their pins are.
 */
export function writtenBy(move: Pick<ReadMove, 'lockfile' | 'pins' | 'name' | 'repository'>): string[] {
  if (!move.lockfile && libraryOf(move.name)) return ['pnpm-lock.yaml'];
  const mise = runsNode(move.name) || move.pins.some((pin) => MISE.test(pin.file));
  if (!move.lockfile && move.repository !== APP && mise) return [...MISE_FILES];
  const files = move.pins.map((pin) => pin.file).filter((file) => (move.lockfile ? LOCKFILE.test(file) : true));
  return [...new Set(files)].sort();
}

/** A Dockerfile's `FROM` that pins an image by its tag and digest: the image, as the pin step reads one. */
const FROM =
  /^\s*FROM\s+(?:--platform=\S+\s+)?([^\s:@/]+(?::\d+)?(?:\/[^\s:@/]+)*):[\w][\w.-]{0,127}@sha256:[0-9a-f]{64}/i;
const MANIFEST = /(^|\/)package\.json$/;

/** A file the pin step wrote for a group: its path, and its text at the commit the scan read and as the step left it. */
export interface Wrote {
  path: string;
  before: string;
  after: string;
}

/**
 * Why a file the pin step wrote for a group is not one its moves write, or nothing: the first such file, in words.
 * What a group may write is worked out from the scan's own moves, never from what the step made of them:
 *
 * - the lockfile and the manifests, whose ranges a package's move moves, only where a move is a lockfile's or an
 *   image's that brings a library (`libraryOf`);
 * - `mise.toml` and `mise.lock`, only where a move is Node's or an image's that runs Node, which brings its Node; and
 *   `mise.lock` alone for any other tool mise pins;
 * - any other file only where each line that changed is a `FROM`, as the commit the scan read has it, of an image the
 *   group moves: the move's own, or, where the group moves Node, any image that runs it, as the step moves Node at
 *   every `FROM` that does (apps/runner/src/pins.ts's `moveNode`).
 *
 * The scan's `scanned` list is no source for the last: it names each image once, at one of its pins, and two
 * Dockerfiles may pin one image. What a move writes inside a file it may write is the guard's to hold
 * (pin-guard.ts's `madeRefusal`), and the review gate's, which makes the group again and compares.
 */
export function strays(moves: readonly Pick<ReadMove, 'lockfile' | 'pins' | 'name' | 'to'>[], wrote: readonly Wrote[]) {
  const files = new Set<string>();
  const images = new Set<string>();
  let manifests = false;
  let node = false;
  const locks = (paths: string[]) => {
    for (const path of paths) files.add(path);
    manifests = true;
  };
  const nodes = () => {
    for (const path of MISE_FILES) files.add(path);
    node = true;
  };
  for (const move of moves) {
    if (move.lockfile) locks(move.pins.map((pin) => pin.file).filter((file) => LOCKFILE.test(file)));
    else if (move.name === 'node') nodes();
    else if (readTarget(move.to)?.kind === 'image' && !move.pins.some((pin) => MISE.test(pin.file))) {
      if (!bringsPins(move.name)) continue;
      images.add(move.name);
      if (runsNode(move.name)) nodes();
      if (libraryOf(move.name)) locks(['pnpm-lock.yaml']);
    } else if (move.pins.some((pin) => pin.file === 'mise.lock')) files.add('mise.lock');
  }
  for (const { path, before, after } of wrote) {
    if (files.has(path) || (manifests && MANIFEST.test(path))) continue;
    const [was, now] = [before.split('\n'), after.split('\n')];
    const line = was.length === now.length ? was.find((each, at) => each !== now[at] && !moved(each)) : '';
    if (line !== undefined) return `${path} is not a file these moves write`;
  }
  return undefined;

  /** Whether a line is a `FROM` of an image the group moves. */
  function moved(line: string): boolean {
    const image = FROM.exec(line)?.[1];
    return image !== undefined && (images.has(image) || (node && runsNode(image)));
  }
}

/** The tool whose entry in `mise.lock` holds a line: the nearest `[[tools.<name>]]` at or above it. */
export function toolAt(lock: string, line: number): string | undefined {
  const lines = lock.split('\n');
  for (let at = Math.min(line, lines.length) - 1; at >= 0; at--) {
    const text = (lines[at] ?? '').trim();
    if (!text.startsWith('[[')) continue;
    // The first entry above the line is the one it is in: a tool's, or not one.
    return /^\[\[tools\.(?:"([^"]+)"|([\w.-]+))\]\]$/.exec(text)?.slice(1).find(Boolean);
  }
  return undefined;
}

/**
 * The pin step's move for one of the scan's, made so (`madeByStep`), or why it cannot be: a lockfile's package, from
 * what the state withholds; Node, where mise pins it, or Node's image to a tag of another release; an image that brings
 * another pin, to the scan's tag and digest; any other tool mise pins, at the entry its pin is in, moved to the scan's
 * target (a tool's release, or the image's tag for an image mise's tool pins, k3d's), read from `mise.lock` as it is
 * where the move is made. Each with what the scan holds it to (`heldTo`).
 */
export function stepOf(move: ReadMove, lock: string | undefined): PinStepMove | string {
  const image = readTarget(move.to)?.kind === 'image' && !move.pins.some((pin) => MISE.test(pin.file));
  if (move.lockfile || move.name === 'node' || (image && bringsPins(move.name))) {
    return namedStep(move);
  }
  const pin = move.pins.find((each) => each.file === 'mise.lock');
  if (!pin) return `${move.name} is pinned in no entry of mise.lock`;
  const tool = lock === undefined ? undefined : toolAt(lock, pin.line);
  if (!tool) return `${move.name}'s pin, mise.lock:${pin.line}, is in no tool's entry`;
  const target = readTarget(move.to);
  const to =
    target?.kind === 'tool' ? target.version : target?.kind === 'image' ? target.tag.replace(/^v/, '') : undefined;
  if (!to) return `${move.name} moves to ${move.to || 'nothing'}, which is no release of ${tool}`;
  return { ecosystem: 'tool', name: tool, from: move.from.replace(/^v/, ''), to, ...heldTo(move) };
}

/**
 * The pin step's move for one of the scan's that a signal names (`moveOf`: a lockfile's package, Node, an image), or
 * why it cannot be: what moves, as the line's pin step is sent it, with what the scan holds it to (`heldTo`). The
 * app's moves are all made so, on its line and at its review gate (scripts/move.ts).
 */
export function namedStep(move: ReadMove): PinStepMove | string {
  const made = moveOf(move.repository, move);
  if (typeof made === 'string') return made;
  return { ecosystem: made.ecosystem, name: made.name, from: made.from, to: made.to, ...heldTo(move) };
}

/**
 * What the scan holds a move to, as the pin step takes it: exactly its target, for a routine update (`isRoutine`),
 * where a finding's fix takes its target as a floor; and the days it waited before the scan listed it (`ReadMove.days`,
 * the scan's word, which nothing here works out). The step holds Node's release and a tool's to those days, and lets a
 * package's fixed release in sooner than the rest of what pnpm resolves where they are fewer than a routine update's
 * (apps/runner/src/pins.ts). Every step made from a move of the scan's is given this, here alone: the scan's pins
 * job's and the review gate's, in either repository, so each asks pnpm the same; the line's has its days from the
 * same read (`daysFor`). Whatever else the scan says of a move that the step must hold it to is added here.
 */
export const heldTo = (move: Pick<ReadMove, 'clears' | 'lane' | 'days'>): Pick<PinStepMove, 'routine' | 'days'> => ({
  ...(isRoutine(move) ? { routine: true } : {}),
  days: move.days,
});

/**
 * The days of the scan's move that a move sent to the line is (`ReadMove.days`): the one whose reading as a signal
 * (`moveOf`) has its ecosystem, its name and its target. The longest where two are; none where the scan lists no such
 * move, and the step then holds it a routine update's days. The line's move is its ticket's, which triage joined from
 * the signals of earlier scans, and its days are the newest scan's, as its time and its answers are (`askedIn`) and
 * as the review gate's will be: so it is found in that scan's list, not carried on the signal. A line's move of a
 * package at two versions joins two of the scan's (`sendsOf`): each of its targets is found so, and the move has each
 * target's days, in `to`'s order, where they differ, since the review gate makes each of the scan's moves with its
 * own: the fewest for both would let in, beside the target that waited fewer, what the gate holds out of the other.
 */
export function daysFor(
  sent: Pick<PinStepMove, 'ecosystem' | 'name' | 'to'>,
  moves: readonly ReadMove[],
): number | number[] | undefined {
  const days: number[] = [];
  // A package at two versions is two of the scan's moves and one of the line's, its targets joined: each by its own.
  for (const target of sent.to.split(',')) {
    const own = moves.flatMap((move) => {
      const made = moveOf(move.repository, move);
      return typeof made !== 'string' &&
        made.ecosystem === sent.ecosystem &&
        made.name === sent.name &&
        made.to.split(',').includes(target) &&
        // A read from a GitHub worker that gave a move no days is as one that lists no such move.
        Number.isInteger(move.days)
        ? [move.days]
        : [];
    });
    if (!own.length) return undefined;
    days.push(Math.max(...own));
  }
  return days.every((each) => each === days[0]) ? days[0] : days;
}

/** A release as the step names one: a version, and nothing else. */
const RELEASE = String.raw`\d+\.\d+\.\d+(?:[-+][0-9A-Za-z.+-]+)?`;
const IS_RELEASE = new RegExp(`^${RELEASE}$`);
/** The most releases a `resolved` refusal names. */
const MOST_PAST = 16;

/**
 * A refusal as the file holds it, from what the step threw: its words (`reasonOf`) and what it said of the refusal
 * (`refusalOf`). A `resolved` one names the releases pnpm took, each a version and no more than `MOST_PAST` of them,
 * which the move's issue writes where the public reads; anything else among them is left out, and it is `resolved`
 * all the same, as its issue says without a release to name.
 */
export function refusedOf(
  move: number,
  words: string,
  said: { kind: RefusalKind; past?: readonly string[] | undefined } = { kind: 'other' },
): Refused {
  const reason = reasonOf(words);
  if (said.kind !== 'resolved') return { move, reason, kind: said.kind };
  const past = (said.past ?? []).filter(isRelease).slice(0, MOST_PAST);
  return { move, reason, kind: 'resolved', ...(past.length ? { past } : {}) };
}

const isRelease = (value: unknown): value is string =>
  typeof value === 'string' && value.length <= 256 && IS_RELEASE.test(value);
/** Whether a value is the releases of a `resolved` refusal, as an issue may write them: versions, and not too many. */
const isPast = (value: unknown): value is string[] =>
  Array.isArray(value) && value.length > 0 && value.length <= MOST_PAST && value.every(isRelease);

/**
 * The kind of a refusal: the step's own word for it, and for a file sealed before it said one, its words'
 * (`kindFromWords`). Anything this reader does not know, a later step's word or no word at all, is `other`, which
 * claims nothing: a kind is added by the step alone, and the worst a reader from before it does is say less.
 */
export function kindOf(refused: Refused): RefusalKind {
  if (refused.kind === undefined) return kindFromWords(refused.reason);
  return (REFUSAL_KINDS as readonly unknown[]).includes(refused.kind) ? (refused.kind as RefusalKind) : 'other';
}

/**
 * The releases pnpm resolved past a routine update's target, for the move's issue, as its words list them: the
 * step's own list, and for a file sealed before it gave one, those its line names (`RESOLVED_PAST`). None of any other
 * refusal, and none from a list that is anything but versions (`isPast`): the issue writes them where the public
 * reads, and this is the one way to them.
 */
export function pastOf(refused: Refused): string | undefined {
  if (refused.kind === undefined) return RESOLVED_PAST.exec(refused.reason)?.[1];
  return refused.kind === 'resolved' && isPast(refused.past) ? refused.past.join(', ') : undefined;
}

/**
 * The kind of a refusal sealed with none, from the step's one line of it: for a file made by a step from before it
 * said a kind (the app's scan, while its workflows are called at such a commit, and either repository's last scan
 * from before), and nothing else. It knows the words those steps used, and learns no new ones: a step that words a
 * refusal anew says its kind.
 *
 * - `provenance`: pnpm's `High-risk trust downgrade … (possible package takeover)`.
 * - `override`: `… so it needs an override in pnpm-workspace.yaml`.
 * - `script`: pnpm's `… has to be built but the build scripts were ignored`.
 * - `young`: pnpm's `… does not meet the minimumReleaseAge constraint: … within the minimumReleaseAge cutoff`, and
 *   the step's own of Node and of a tool, `… within the 7 days its move waits`, and as it said that before it held
 *   a move to its own days, `… within mise.toml's minimum_release_age`.
 * - `resolved`: `pnpm resolved … to …, past the … asked for: a routine update …` (`RESOLVED_PAST`).
 * - `lock`: anything else `mise lock` refused, `mise refused …`.
 */
export function kindFromWords(reason: string): RefusalKind {
  if (/\btrust downgrade\b|\bERR_PNPM_TRUST_DOWNGRADE\b/.test(reason)) return 'provenance';
  if (/ needs an override in pnpm-workspace\.yaml/.test(reason)) return 'override';
  if (/ build scripts were ignored\b| under allowBuilds\b|\bERR_PNPM_IGNORED_BUILDS\b/.test(reason)) return 'script';
  if (
    /\bminimumReleaseAge (?:constraint|cutoff)\b| within (?:the \d+ days? its move waits|mise\.toml's minimum_release_age)\b/.test(
      reason,
    )
  )
    return 'young';
  if (RESOLVED_PAST.test(reason)) return 'resolved';
  if (/^mise refused /.test(reason)) return 'lock';
  return 'other';
}

/** The step's line for a routine update pnpm resolved past its target, as a step from before it said a kind wrote it. */
const RESOLVED_PAST = new RegExp(
  `^pnpm resolved \\S+ to (${RELEASE}(?:, ${RELEASE})*), past the ${RELEASE} asked for: a routine update `,
);

/** What a seal of the moves made binds besides its bytes. */
const bound = (repository: string, run: string) => Buffer.from(`scan pins ${MADE_VERSION}\n${repository}\n${run}`);

export const sealMade = (made: Made, key: Buffer): Buffer => sealJson(made, key, bound(made.repository, made.run));

/** The most a refusal's reason holds. */
export const MOST_REASON = 4000;

/**
 * Whether a text is a refusal's reason, as the file holds one: a line of the step's words, with no control character
 * (so no second line), and no longer than the most. The one rule for the scan's pins job, which seals a reason, and
 * for whoever opens what it sealed.
 */
export const isReason = (value: unknown): boolean => isText(value, MOST_REASON);

/**
 * A refusal's reason from whatever the step said, as the file may hold it: the words as they are where they are a
 * reason, and otherwise their first line that says anything, its control characters taken out, cut to the most. So
 * nothing the step can say keeps the day's other moves from being sealed, or read.
 */
export function reasonOf(words: string): string {
  if (isReason(words)) return words;
  const line = words
    .split(/[\r\n]+/)
    .map((each) => each.replace(/\p{Cc}/gu, ' ').trim())
    .find(Boolean);
  return (line ?? 'the pin step refused it, and said nothing of why').slice(0, MOST_REASON);
}

const isText = (value: unknown, most = 4096): value is string =>
  typeof value === 'string' && value.length > 0 && value.length <= most && !/\p{Cc}/u.test(value);
const isPlace = (value: unknown) => Number.isInteger(value) && (value as number) >= 1;
const PATH = /^(?!\/)(?!.*(^|\/)\.\.(\/|$))[^\p{Cc}]+$/u;
const TAG = /^[\w][\w.-]{0,127}$/;
const DIGEST = /^sha256:[0-9a-f]{64}$/;
const ECOSYSTEMS: unknown[] = ['npm', 'node', 'docker', 'tool'] satisfies PinStepMove['ecosystem'][];

/** What the scan made, opened for its repository and run and held to its shape, or a `StateError`. */
export function openMade(bytes: Buffer, key: Buffer, repository: string, run: string): Made {
  const made = openJson(bytes, key, bound(repository, run), 'moves the scan made', `run ${run} of ${repository}`);
  const problem = problemOf(made, repository, run);
  if (problem) throw new StateError(`the moves the scan made ${problem}`);
  return made as Made;
}

/**
 * Whether a value is a refusal as the file holds one: a place and a reason. What a step says of it besides (`kind`,
 * `past`, whatever a later step adds) fails no file, in any shape: one refusal this reader cannot make out costs the
 * day's other moves nothing, and is read for what it can be (`kindOf`, `pastOf`).
 */
function isRefused(value: unknown): boolean {
  const r = (value ?? {}) as Record<string, unknown>;
  return isPlace(r.move) && isReason(r.reason);
}

function problemOf(made: unknown, repository: string, run: string): string | undefined {
  if (typeof made !== 'object' || made === null) return 'are not an object';
  const m = made as Record<string, unknown>;
  if (m.version !== MADE_VERSION) return `are version ${JSON.stringify(m.version)}, not ${MADE_VERSION}`;
  if (m.repository !== repository) return "are another repository's";
  if (m.run !== run) return "are another run's";
  if (typeof m.commit !== 'string' || !/^[0-9a-f]{40}$/.test(m.commit)) return 'name no commit';
  if (!Array.isArray(m.groups)) return 'list no groups';
  for (const [index, each] of m.groups.entries()) {
    const at = `group ${index + 1}`;
    const g = (each ?? {}) as Record<string, unknown>;
    if (!Array.isArray(g.files) || !g.files.length || !g.files.every((f) => isText(f, 512) && PATH.test(f)))
      return `give ${at} no files`;
    if (typeof g.major !== 'boolean') return `do not say whether ${at} is named major`;
    if (g.routine !== undefined && typeof g.routine !== 'boolean') return `do not say whether ${at} is routine`;
    if (!Array.isArray(g.moves) || !g.moves.every(isPlace)) return `give ${at} no moves`;
    if (!Array.isArray(g.refused) || !g.refused.every(isRefused)) return `give ${at} a refusal that is not one`;
    if (
      !Array.isArray(g.changed) ||
      !g.changed.every((c) => isText(c?.path, 512) && PATH.test(c.path) && typeof c?.text === 'string')
    )
      return `give ${at} a file that is not one`;
    if (
      !Array.isArray(g.steps) ||
      !g.steps.every(
        (p) =>
          isPlace(p?.move) &&
          ECOSYSTEMS.includes(p?.ecosystem) &&
          isText(p?.name, 214) &&
          Array.isArray(p?.before) &&
          Array.isArray(p?.after) &&
          [...p.before, ...p.after].every((v: unknown) => isText(v, 256)),
      )
    )
      return `give ${at} a move that is not one`;
    if (
      g.asked !== undefined &&
      (!Array.isArray(g.asked) ||
        !g.asked.every(
          (a) =>
            isText(a?.image, 512) && TAG.test(a?.tag ?? '') && typeof a?.digest === 'string' && DIGEST.test(a.digest),
        ))
    )
      return `give ${at} a registry's answer that is not one`;
  }
  return undefined;
}
