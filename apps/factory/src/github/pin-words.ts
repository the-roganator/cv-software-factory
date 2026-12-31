/**
 * What the pin watch writes (`pins.ts`): its pull requests' titles and descriptions, its issues' words, and the marks
 * in them that it finds them again by. Each names the move and its counts, never an advisory of an open finding, and
 * never more of a lockfile's move than its diff shows.
 */
import { createHash } from 'node:crypto';
import { asksNothing } from '@software-factory/events';
import { readTarget, type Target } from '../vulnerabilities/fixes.ts';
import { isRoutine } from '../vulnerabilities/moves.ts';
import { libraryOf, REFUSAL_KINDS } from '../vulnerabilities/registry.ts';
import { SEVERITIES } from '../vulnerabilities/sarif.ts';
import { filesOf, type MadeGroup, namedBy, namedMajor, namedMark, type RefusalKind } from './made.ts';
import { DIGEST_UNNAMED, type PinEdit, SEVERAL_VERSIONS } from './pin-edit.ts';
import { segmentOf } from './pin-guard.ts';
import { namedMove, type PatchIssue, type PinRefusal, type PullMove } from './pull-states.ts';
import type { Moves, ReadMove } from './scanning.ts';

/** The mark that finds a move's issue again, and the target it was written for. */
export const ISSUE_MARK = /<!-- factory: pin-issue ([a-z0-9][a-z0-9.-]*) -->/;
/** The target, URI-encoded, so nothing in it can end the comment it is in. */
export const TARGET_MARK = /<!-- factory: pin-target ([A-Za-z0-9%._~!*'()-]*) -->/;
export const targetMark = (target: string) => encodeURIComponent(target);
/** With pin-edit.ts's two, the reasons the watch cannot write a move on its pins' lines that are its target's, not the line's (`endedBy`). */
export const NOT_WRITABLE = "is not a version or digest a pin's line writes";
/** The mark that says which edits a pull request's branch was committed with: a change of them commits again. */
export const EDITS_MARK = /<!-- factory: pin-edits ([0-9a-f]{64}) -->/;
const digest = (said: unknown) => createHash('sha256').update(JSON.stringify(said)).digest('hex');
export const editsHash = (edits: readonly PinEdit[]) => digest(edits);

/**
 * The mark that names each move a pull request makes, by a digest of the move's name, what it moves from and what it
 * moves to: so one put back on `main` since a merged pull request made it, or that Martin closed, is known again,
 * whatever else has changed in its files.
 */
export const MADE_MARK = /<!-- factory: pin-made ([0-9a-f]{64}(?:,[0-9a-f]{64})*) -->/;

/**
 * A made move by the versions it takes out and brings in, which `main` changing another copy of the package leaves the
 * same. One that brings in none, its target there already, is by every version: what it takes out names no target.
 */
function stepMark({ name, before, after }: MadeGroup['steps'][number]): string {
  const [takes, brings] = [before.filter((v) => !after.includes(v)), after.filter((v) => !before.includes(v))];
  return digest(brings.length ? [name, takes, brings] : [name, before, after]);
}

/** Each move a pull request makes, as `MADE_MARK` names it, with its place in the day. */
export function madeOf(carried: readonly Carried[], written?: Written): { mark: string; move: number }[] {
  if (written) return written.made.steps.map((step) => ({ mark: stepMark(step), move: step.move }));
  return carried.map(({ move }) => ({ mark: digest([move.name, move.from, move.to]), move: move.index }));
}

const madeLine = (made: readonly { mark: string }[]) =>
  made.length ? [`<!-- factory: pin-made ${[...new Set(made.map((each) => each.mark))].sort().join(',')} -->`] : [];

/** The moves a pull request's description names (made.ts's `namedMark`); none when it has no mark the App wrote. */
export const carriedBy = (body: string | null | undefined): string[] => namedBy(body)?.names ?? [];
/** How a description names a move: a lockfile's by its mark, as their public name is one for all of them. */
export const nameOf = (move: Pick<ReadMove, 'name' | 'mark'>) => move.mark ?? move.name;

/** A move's name as code in a description: no backtick, no line break. */
export const code = (text: string) => `\`${text.replace(/[`\r\n]/g, '')}\``;

const counted = (counts: ReadMove['clears']) =>
  SEVERITIES.filter((s) => counts[s])
    .map((s) => `${counts[s]} ${s.toLowerCase()}`)
    .join(', ') || 'nothing';

/** A version as the target writes it, for a pull request's title. */
function versionOf(target: Target): string | undefined {
  switch (target.kind) {
    case 'image':
      return target.tag;
    case 'chart':
    case 'tool':
      return target.version;
    case 'k3s':
      return target.release;
    case 'version':
      return target.versions.length === 1 ? target.versions[0] : undefined;
    case 'unbuilt':
      return undefined;
  }
}

/** What the scan's run is, in a sentence. */
const runText = (moves: Moves) => `the scan of run [${moves.run.id}](${moves.run.url})`;
/** The same, to start a sentence. */
export const RunText = (moves: Moves) => `T${runText(moves).slice(1)}`;

/** One move a pull request carries, and the edits it makes at its pins. */
export interface Carried {
  move: ReadMove;
  edits: PinEdit[];
}

/** Every edit a pull request makes, in order of file and line, whatever order the day lists its moves in. */
export const editsOf = (carried: readonly Carried[]): PinEdit[] =>
  carried.flatMap((each) => each.edits).sort((a, b) => (a.file < b.file ? -1 : a.file > b.file ? 1 : a.line - b.line));

/** How a pull request merges, in its description: by the gate's rule for it, and what is Martin's after. */
function mergesBy(carried: readonly Carried[]): string {
  const majors = carried.filter(({ move }) => namedMajor(move));
  const merges = majors.length
    ? `It crosses a major and clears no Critical by Trivy’s own rating, so the review gate passes it as \`major\` when it is exactly the scan’s moves. The worker adds a \`major\` to the merge queue at Lights-out; at any other level it waits for you: read what the new major changes, then add it to the queue or close it.`
    : 'The review gate passes it as `move` when it is exactly the scan’s moves, which the gate makes itself on main and compares with this pull request, and the worker then adds it to the merge queue once its checks are green and the autonomy level queues a move. If anything differs, its `review` check says what: your approval of its head passes it, and adding it to the queue is yours.';
  // k3s merges as any move; only the cluster's own command applies it.
  const cluster = carried.some(({ move }) => move.lane === 'cluster')
    ? ' k3s moves with your cluster: once this merges, run `make upgrade-cluster`, which moves the local cluster to the new pin and keeps everything in it, and then `scripts/mark-refusals.sh`, which keeps Traefik’s settings as the new k3s has them.'
    : '';
  return `${merges}${cluster}`;
}

/** Whether every move a pull request carries is a routine update: its files' routine updates ride together. */
const allRoutine = (carried: readonly Carried[]) => carried.length > 0 && carried.every(({ move }) => isRoutine(move));

/** What a routine update is, in a description: one sentence, for one move or for several. */
const routineWords = (count: number) =>
  count === 1
    ? 'It is a routine update: a newer release, with no advisory behind it and no deadline.'
    : 'Each is a routine update: a newer release, with no advisory behind it and no deadline.';

/**
 * What a deadline counts, said wherever a move within its pin's major leaves results that only a later major clears
 * (the scan's `forMajor`): its deadline is the earliest of what it clears and of those (moves.ts), so the day shown is
 * the pin's. A move that leaves only results with no fix leaves nothing for a major, and its deadline is of what it
 * clears alone.
 */
const LEAVES_FOR_A_MAJOR =
  'The deadline is the earliest among what the move clears and what it leaves that only a major clears: the scan lists that major as a move of its own once this one has merged.';
const leavesForLater = (move: Pick<ReadMove, 'major' | 'forMajor' | 'deadline'>) =>
  !move.major && move.deadline !== undefined && SEVERITIES.some((s) => move.forMajor?.[s]);

/**
 * What each move clears and leaves, and its deadline, as a table after a blank line. A routine update clears nothing
 * and has no deadline, which its description says in a sentence: its row says only what its pins still have open,
 * where they have anything, and the table is left out where no row is left.
 */
function countsTable(moves: readonly ReadMove[]): string[] {
  const found = moves.filter((move) => !isRoutine(move));
  const left = moves.filter((move) => isRoutine(move) && SEVERITIES.some((s) => move.leaves[s]));
  return [
    ...(found.length
      ? [
          '',
          '| Move | Clears | Leaves on the same pins | Deadline |',
          '| --- | --- | --- | --- |',
          ...found.map(
            (move) =>
              `| ${code(move.name)} | ${counted(move.clears)} | ${counted(move.leaves)} | ${move.deadline ?? 'none'} |`,
          ),
          ...(found.some(leavesForLater) ? ['', LEAVES_FOR_A_MAJOR] : []),
        ]
      : []),
    ...(left.length
      ? [
          '',
          '| Routine update | Leaves on the same pins |',
          '| --- | --- |',
          ...left.map((move) => `| ${code(move.name)} | ${counted(move.leaves)} |`),
        ]
      : []),
  ];
}

/** A pull request's description, the factory's own. */
export function pullBody(carried: readonly Carried[], moves: Moves): string {
  const sorted = [...carried].sort((a, b) => (a.move.name < b.move.name ? -1 : a.move.name > b.move.name ? 1 : 0));
  const edits = editsOf(sorted);
  const one = sorted.length === 1 ? sorted[0]?.move : undefined;
  const routine = allRoutine(sorted);
  const edited = sorted.map(({ move }) => nameOf(move));
  const what = one
    ? `moves ${code(one.name)} from ${code(one.from)} to ${code(one.to)}`
    : `makes ${sorted.length} of the day’s ${routine ? 'routine updates' : 'moves'}`;
  const lines = [
    `The factory's pin watch ${what}, as ${runText(moves)} ${routine ? 'lists' : 'found'} (judged ${moves.file?.judged ?? 'then'}).${routine ? ` ${routineWords(sorted.length)}` : ''} It changes nothing but the version or digest at each pin.`,
    '',
    '| Move | Pin | Before | After |',
    '| --- | --- | --- | --- |',
    ...sorted.flatMap(({ move, edits: own }) =>
      own.map(
        (edit) =>
          `| ${code(move.name)} | ${code(`${edit.file}:${edit.line}`)} | ${code(edit.from)} | ${code(edit.to)} |`,
      ),
    ),
    ...countsTable(sorted.map(({ move }) => move)),
    '',
    mergesBy(sorted),
    '',
    `<!-- factory: pin-edits ${editsHash(edits)} -->`,
    namedMark(moves.run.id, edited),
    ...madeLine(madeOf(sorted)),
  ];
  return `${lines.join('\n')}\n`;
}

/** Why a move the pin step makes is an issue: the step refused it, in the scan's run. */
export const STEP_REFUSED = 'the pin step could not make it on the commit the scan read';

/** What the scan's pin step could not do, and what makes the move go, by its kind; young's, a Critical's inside its wait. */
const REFUSED_WORDS: Record<RefusalKind, [could: string, goes: string]> = {
  young: [
    'A release that fixes it is younger than the seven days every release waits before the App moves to it, whatever it clears.',
    'the scan lists the move once the release has waited, and the watch makes it then and closes this issue.',
  ],
  provenance: [
    'The scan’s pin step could not make it on the commit it read: pnpm refuses the release, which was published with weaker provenance than the release before it.',
    'the watch makes the move once a later release is published with the provenance the earlier ones had. This release goes only with an exception for it in `pnpm-workspace.yaml`, with its reason, and that file is yours.',
  ],
  script: [
    'The scan’s pin step could not make it on the commit it read: the release has an install script this repository does not allow.',
    'it goes only with an entry for it in `pnpm-workspace.yaml`, with its reason, and that file is yours; or with a later release that needs none.',
  ],
  override: [
    'The scan’s pin step could not make it on the commit it read: a copy of it stays below its fix, because what depends on it admits nothing newer.',
    'it goes with a later release of what depends on it, which the watch then makes; or with an override for that copy in `pnpm-workspace.yaml`, with its reason, and that file is yours.',
  ],
  resolved: [
    'The scan’s pin step could not make it on the commit it read: it asked pnpm for the release the scan listed, and pnpm resolved a newer one, which has not waited seven days.',
    'the watch makes the move on a later day’s scan, once the scan lists that release.',
  ],
  unanswered: [
    'The scan’s pin step could not make it on the commit it read: a registry did not answer when the step asked it.',
    'the watch makes the move on a later day’s scan, once the registry answers, and closes this issue then.',
  ],
  lock: [
    'The scan’s pin step could not make it on the commit it read: mise could not lock the release.',
    'the watch makes the move once a scan can, on a later run or a later release; or move it by hand, and the scan’s next run sees it.',
  ],
  other: [
    'The scan’s pin step could not make it on the commit it read.',
    'the watch makes the move once a scan can; or move it by hand, and the scan’s next run sees it.',
  ],
};

/**
 * Each kind's words in its issue: what the step could not do, then what makes the move go, which a kind that asks
 * nothing of Martin (`ASKS_NOTHING`) says first, and no other kind says at all.
 */
const REFUSED = Object.fromEntries(
  REFUSAL_KINDS.map((kind) => {
    const [could, goes] = REFUSED_WORDS[kind];
    return [
      kind,
      asksNothing(kind)
        ? `${could} Nothing is asked of you: ${goes}`
        : `${could} ${goes[0]?.toUpperCase()}${goes.slice(1)}`,
    ];
  }),
) as Record<RefusalKind, string>;

/** Why a move the watch made before is left unmade: its merge was undone on `main`. */
export const REVERTED = 'its merge was undone on main';
/** Why a move the pin step makes waits beside one Martin closed, or undone on `main`: the step makes their files whole. */
export const WITH_REVERTED = 'a move made with it was closed by Martin, or undone on main';
/** Why a move waits whose branch a pull request of someone else's stands on. */
export const BRANCH_HELD = 'a pull request the App did not open stands on its branch';
/** Why a move waits whose pull request GitHub would not open. */
export const OPEN_REFUSED = 'GitHub refused its pull request';
/** Why a move waits whose branch has more closed pull requests than the watch reads (`CLOSED_PAGES`). */
export const HISTORY_UNREAD = 'its branch has more closed pull requests than the watch reads';

/** The reason each of those is, as the read `pulls` names an issue's (`PATCH_ISSUES`). */
const WAIT_ISSUES: Record<string, PatchIssue> = {
  [REVERTED]: 'reverted',
  [WITH_REVERTED]: 'with-reverted',
  [BRANCH_HELD]: 'branch-held',
  [HISTORY_UNREAD]: 'history-unread',
  [OPEN_REFUSED]: 'open-refused',
};

/** What each of those asks of Martin, for the move's issue. */
const WAITS: Record<string, string> = {
  [REVERTED]:
    'The factory made this move, and its merge was then undone on `main`: the pin is back at what it moved from. The watch leaves it unmade until its target changes. To have it made as it is, put its merge back on `main`, or move it in a pull request of your own.',
  [WITH_REVERTED]:
    'The scan’s pin step makes it together with a move you closed, or whose merge was undone on `main`, in the same files, and the watch commits what the step made whole or not at all: it waits until that move’s target changes, or its merge is put back on `main`. Or move it in a pull request of your own.',
  [BRANCH_HELD]:
    'A pull request the App did not open is open from the branch the watch makes this move on, and the watch writes no branch another’s pull request stands on. Close that pull request, and the watch makes the move on its next pass.',
  [HISTORY_UNREAD]:
    'The branch the watch makes this move on has more closed pull requests than the watch reads, so it cannot tell whether you closed this move or undid its merge, and makes nothing there. Move it in a pull request of your own.',
  [OPEN_REFUSED]:
    'The watch committed the move to its branch, and GitHub refused the pull request from it. The watch tries again each pass; what GitHub said is in the worker’s log and its refusal.',
};

const NOT_BUILT =
  'Its line is no longer built: nothing on this line will bring the fix. Move the pin to a line its publisher builds, and the scan reads it from there.';
const WORKFLOW = 'A workflow pins it, and the App writes no workflow: move it in a pull request of your own.';
const MORE_THAN_LINES =
  'It needs more than its pins’ lines written, which no pull request of the App’s makes: move it in a pull request of your own.';
const NOT_ON_LINES = "The watch cannot write it on its pins' lines (";

/** Why the App cannot write a move, and what to do instead, for its issue. */
function cannotWrite(move: ReadMove, why?: string, kind: RefusalKind = 'other', resolved?: string): string {
  if (why === STEP_REFUSED) {
    // The release pnpm resolved, named where the step gave it: only a package a manifest names has it.
    const newer = kind === 'resolved' && resolved ? resolved.split(', ').map(code).join(' and ') : undefined;
    return newer ? REFUSED[kind].replace('a newer one,', `a newer one, ${newer},`) : REFUSED[kind];
  }
  const waits = why === undefined ? undefined : WAITS[why];
  if (waits) return waits;
  if (why) return `${NOT_ON_LINES}${why}): move it by hand, and the scan's next run sees it.`;
  if (move.lane === 'none') return NOT_BUILT;
  if (move.pins.some((pin) => pin.file.startsWith('.github/'))) return WORKFLOW;
  return MORE_THAN_LINES;
}

/** Why an issue was opened, as the read `pulls` names it, and for one the pin step refused, the kind of refusal. */
export interface IssueWhy {
  issue: PatchIssue;
  refusal?: PinRefusal;
}

/** Why the App opens an issue for a move, by the same cases as its words (`cannotWrite`). */
export function issueWhy(move: ReadMove, why?: string, kind: RefusalKind = 'other'): IssueWhy {
  if (why === STEP_REFUSED) return { issue: 'refused', refusal: kind };
  const named = why === undefined ? undefined : WAIT_ISSUES[why];
  if (named) return { issue: named };
  if (why) return { issue: 'other' };
  if (move.lane === 'none') return { issue: 'none' };
  if (move.pins.some((pin) => pin.file.startsWith('.github/'))) return { issue: 'workflow' };
  return { issue: 'other' };
}

/**
 * Whether a later target the scan holds for its wait ends what an issue asks: one written for another target
 * (`pin-target`), whose why was that target's alone. The watch could not write it on its pins' lines (a digest the
 * target does not name, several versions for a line that writes one, or a target no pin's line writes), the pin step
 * refused it, its merge was undone on `main`, alone or with another move, or its line is no longer built. A workflow's
 * pin, a pin only a person writes, a branch someone else holds, a history the watch cannot read and
 * GitHub's refusal hold whatever the target, and their issue stays for the scan that lists the move again.
 */
export function endedBy(body: string | null | undefined, held: string | undefined): boolean {
  const text = body ?? '';
  const written = TARGET_MARK.exec(text)?.[1];
  if (written === undefined || held === undefined || written === targetMark(held)) return false;
  // Of the lines' reasons, only the target's: a line that does not write the pin once, a file the watch cannot read,
  // or a main that moved since the scan, holds for the later target too.
  if (text.includes(NOT_ON_LINES))
    return [DIGEST_UNNAMED, NOT_WRITABLE, SEVERAL_VERSIONS].some((reason) => text.includes(reason));
  const why = issueWhyOf(text)?.issue;
  return why === 'refused' || why === 'reverted' || why === 'with-reverted' || why === 'none';
}

/**
 * Why the App opened an issue, read back from the words it wrote in it (`cannotWrite`), for one the pass did not make
 * today: closed, or of a move it was not told to take. Undefined for a description it did not write.
 */
export function issueWhyOf(body: string | null | undefined): IssueWhy | undefined {
  const text = body ?? '';
  for (const kind of Object.keys(REFUSED) as RefusalKind[]) {
    // The release pnpm took is written into the middle of a `resolved`'s words.
    const parts = kind === 'resolved' ? REFUSED[kind].split('a newer one,') : [REFUSED[kind]];
    if (parts.every((part) => text.includes(part))) return { issue: 'refused', refusal: kind };
  }
  for (const [why, words] of Object.entries(WAITS)) {
    const issue = WAIT_ISSUES[why];
    if (issue && text.includes(words)) return { issue };
  }
  if (text.includes(NOT_BUILT)) return { issue: 'none' };
  if (text.includes(WORKFLOW)) return { issue: 'workflow' };
  if (text.includes(MORE_THAN_LINES) || text.includes(NOT_ON_LINES)) return { issue: 'other' };
  return undefined;
}

/**
 * The move an issue's description names, as the App wrote it (`issueOf`): its name from the first sentence, which
 * writes it as code and so without its backticks. A lockfile's, known by its key (`issueKey`), is named again as the
 * scan names it (`publicMove`, moves.ts), from the files its pins list.
 */
export function issueMoveOf(body: string | null | undefined): PullMove | undefined {
  const text = body ?? '';
  if (ISSUE_MARK.exec(text)?.[1]?.startsWith('lockfile-')) {
    const pins = text.split('**Pins**')[1]?.split('\n\n')[1] ?? '';
    const files = [...pins.matchAll(/^- `([^`\n]+)`$/gm)].map((each) => each[1] as string);
    if (!files.length) return undefined;
    return { name: `a package in ${files.map((file) => `\`${file}\``).join(' and ')}`, lockfile: true };
  }
  const name = /lists a move [^`\n]*?: `([^`\n]+)`/.exec(text)?.[1];
  return name === undefined ? undefined : namedMove(name);
}

/** The key an issue is found again by: the move's name, or for a lockfile's, its mark, which names no package. */
export function issueKey(move: Pick<ReadMove, 'lockfile' | 'mark' | 'index' | 'name'>): string {
  if (move.lockfile) return `lockfile-${move.mark ?? move.index}`;
  return segmentOf(move.name);
}

/** A lockfile's target in its issue, which names no version: a fix's is what its alerts name; none names another. */
const lockfileTo = (move: ReadMove) =>
  isRoutine(move)
    ? 'a newer release'
    : SEVERITIES.some((s) => move.clears[s])
      ? 'the version its alerts name'
      : 'a newer release on its major';

/**
 * An issue's title and description, and the target it is written for (`pin-target`): for a lockfile's move none, which
 * the public list withholds, but for a routine update the pin step refused, whose issue names its release, so one
 * Martin closed opens again for a later release. `resolved` is the release pnpm took past such an update's target
 * (`pastOf`), which its issue names too.
 */
export function issueOf(
  move: ReadMove & { until?: string | undefined },
  moves: Moves,
  why?: string,
  kind?: RefusalKind,
  resolved?: string,
): { title: string; body: string; key: string; target: string } {
  const key = issueKey(move);
  const name = move.lockfile ? `${move.name} (${key.slice('lockfile-'.length)})` : move.name;
  const routine = isRoutine(move);
  const to = move.lockfile ? lockfileTo(move) : move.to || 'a line that is built';
  const title =
    move.lane === 'none'
      ? `Move ${name.replace(/`/g, '')} off a line no longer built`
      : `Move ${name.replace(/`/g, '')} to ${to}`;
  const pins = move.lockfile
    ? [...new Set(move.pins.map((pin) => pin.file))].map((file) => `- ${code(file)}`)
    : move.pins.map((pin) => `- ${code(`${pin.file}:${pin.line}`)}, pinning ${code(move.from)}`);
  // A routine update the step refused is named, its package and the release: no finding is behind it to give away, as
  // its pull request's title would have named it. What its pins have open is then left out: that is a finding's.
  const named = routine && move.lockfile && why === STEP_REFUSED ? move.withheld : undefined;
  const release = named && readTarget(named.to);
  const releases = (release?.kind === 'version' ? release.versions : [named?.to ?? '']).map(code).join(' and ');
  const target = named ? named.to : move.to;
  const body = [
    `<!-- factory: pin-issue ${key} -->`,
    `<!-- factory: pin-target ${targetMark(target)} -->`,
    `${RunText(moves)} lists a move the factory's pin watch ${why === REVERTED || why === WITH_REVERTED ? 'leaves unmade' : 'cannot make with a pull request of its own'}: ${code(move.name)}${move.lockfile ? '' : ` from ${code(move.from)}`} to ${move.lockfile ? to : code(to)}.`,
    '',
    cannotWrite(move, why, kind, named ? resolved : undefined),
    '',
    '**Pins**',
    '',
    ...pins,
    '',
    ...(routine
      ? [
          named
            ? `**A routine update** ${code(named.package)} to ${releases}: a newer release, with no advisory behind it and no deadline.`
            : `**A routine update** A newer release, with no advisory behind it and no deadline${SEVERITIES.some((s) => move.leaves[s]) ? `; its pins have ${counted(move.leaves)} open that it leaves` : ''}.`,
        ]
      : [
          `**Clears** ${counted(move.clears)}; leaves ${counted(move.leaves)} on the same pins.`,
          '',
          `**Deadline** ${move.deadline ?? 'none'}.${leavesForLater(move) ? ` ${LEAVES_FOR_A_MAJOR}` : ''}`,
          ...(move.until ? ['', `**The App moves to it** from ${move.until.slice(0, 10)}.`] : []),
        ]),
    '',
    'The watch keeps this issue to the scan: it updates it as the move changes, and closes it once the scan no longer lists the move.',
    '',
  ].join('\n');
  return { title: title.slice(0, 256), body, key, target };
}

/**
 * A pull request's title: for one move, what it moves and to what; for several, how many pins and in which file. Short
 * of the hundred characters a title on `main` may be (scripts/commit-msg.ts) for any name or path the factory has.
 */
export function pullTitle(carried: readonly Carried[]): string {
  const [first, ...rest] = carried;
  if (first && !rest.length) {
    const target = readTarget(first.move.to);
    return pinTitle(first.move.name, (target && versionOf(target)) ?? first.move.to);
  }
  const files = [...new Set(carried.flatMap(({ move }) => filesOf(move)))].sort();
  const pins = carried.reduce((sum, each) => sum + each.edits.length, 0);
  const more = files.length > 1 ? ` and ${files.length - 1} more` : '';
  return `chore(pin): move ${pins} pins in ${files[0] ?? ''}${more}`.slice(0, 256);
}

/** What a pull request of moves the pin step made commits: the files it wrote, whole, and its record of them. */
export interface Written {
  made: MadeGroup;
  files: { path: string; text: string }[];
}

/** The mark of a pull request whose files the pin step wrote: their paths and a digest of each. */
export const writtenHash = (files: readonly { path: string; text: string }[]) =>
  digest(
    [...files]
      .sort((a, b) => (a.path < b.path ? -1 : 1))
      .map((f) => [f.path, createHash('sha256').update(f.text).digest('hex')]),
  );

/** A name as the diff writes it: no backtick, no line break. */
const plain = (text: string) => text.replace(/[`\r\n]/g, '');

/**
 * The title of a pull request of moves the pin step made, by what its diff shows and nothing the scan withholds: the
 * package or tool it moves, or how many, in which file it wrote. A lockfile's package's versions are left to the diff.
 */
export function madeTitle({ made }: Written): string {
  const names = [...new Set(made.steps.map((step) => step.name))];
  // The group's own files first, then a Dockerfile or a manifest it wrote with them.
  const paths = made.changed.map((f) => f.path).sort((a, b) => +!made.files.includes(a) - +!made.files.includes(b));
  const files = `${paths[0] ?? ''}${paths.length > 1 ? ` and ${paths.length - 1} more` : ''}`;
  const [first] = made.steps;
  if (names.length === 1 && first) {
    if (first.ecosystem === 'npm') return `chore(pin): move ${plain(first.name)} in ${files}`.slice(0, 256);
    // An image's tag, without its digest, as an edit's title names it.
    const to = [...new Set(made.steps.flatMap((step) => step.after.map((each) => each.split('@')[0])))].join(' and ');
    return pinTitle(first.name, to);
  }
  const what = made.steps.every((step) => step.ecosystem === 'npm') ? 'packages' : 'pins';
  return `chore(pin): move ${names.length} ${what} in ${files}`.slice(0, 256);
}

/**
 * The description of a pull request of moves the pin step made: what each moves, before and after, as its diff shows
 * it; for a move the scan names in public (what mise pins), what it clears and its deadline, as for an edit's; for a
 * lockfile's, nothing more, since what the scan found in a package is the scan's alone. Routine updates, which ride
 * apart, are said to be so: there is nothing the scan found behind one.
 */
export function madeBody(carried: readonly Carried[], written: Written, moves: Moves): string {
  const { made } = written;
  const names = (values: readonly string[]) => values.map((value) => code(value)).join(', ') || '–';
  const open = carried.filter(({ move }) => !move.lockfile);
  const routine = allRoutine(carried);
  const kind = routine ? 'routine updates' : 'moves';
  const lines = [
    `The factory's pin watch makes ${carried.length === 1 ? `one of the day’s ${kind}` : `${carried.length} of the day’s ${kind}`} in ${made.changed.map((file) => code(file.path)).join(' and ')}, as ${runText(moves)} ${routine ? 'lists' : 'found'} (judged ${moves.file?.judged ?? 'then'}).${routine ? ` ${routineWords(carried.length)}` : ''} The scan made ${carried.length === 1 ? 'it' : 'them'} on the commit it read, with the pin step and the pnpm and mise this repository pins, and the review gate makes ${carried.length === 1 ? 'it' : 'them'} again on main and compares, byte for byte. It changes nothing but the files they write.`,
    '',
    '| Moves | Before | After |',
    '| --- | --- | --- |',
    ...made.steps.map((step) => `| ${code(step.name)} | ${names(step.before)} | ${names(step.after)} |`),
    ...brought(made),
    ...countsTable(open.map(({ move }) => move)),
    '',
    mergesBy(carried),
    '',
    `<!-- factory: pin-edits ${writtenHash(written.files)} -->`,
    namedMark(
      moves.run.id,
      carried.map(({ move }) => nameOf(move)),
    ),
    ...madeLine(madeOf(carried, written)),
  ];
  return `${lines.join('\n')}\n`;
}

/**
 * What an image's move brought with it, in a description: its library, at the release the image's tag names, in the
 * lockfile and the manifests that name it. The diff shows the versions.
 */
function brought(made: MadeGroup): string[] {
  return made.steps.flatMap((step) => {
    const library = step.ecosystem === 'docker' ? libraryOf(step.name) : undefined;
    if (!library) return [];
    return [
      '',
      `${code(step.name)} is one release with its library, ${library.map((name) => code(name)).join(', ')}: the pin step moves each copy of it in the lockfile, and each manifest’s range, to the release its tag names, in the same change.`,
    ];
  });
}

/** The title of one move's pull request, from its name and the version it moves to. */
export const pinTitle = (name: string, to: string): string =>
  `chore(pin): move ${name.replace(/[`\r\n]/g, '')} to ${to}`.slice(0, 256);
