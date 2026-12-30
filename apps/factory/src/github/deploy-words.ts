/**
 * The words of a deploy pull request, written and read back: its title, its body, the pull requests it brings
 * (`bringsSection`) and, for the app's, the line's work items it carries (`carriesSection`). Nothing here asks GitHub:
 * the deploy watch (`deploys.ts`) does.
 */
import type { Move, Proposal } from './deploy-proposals.ts';
import type { DeployTarget, Pin } from './deploy-targets.ts';

/** A pin and the commit a deploy pull request runs it at. */
export interface Runs {
  pin: Pin;
  commit: string;
}

/** How a title names one pin at its commit: `console 1f14f44`, or the commit alone for the app's one image. */
const named = ({ pin, commit }: Runs) => `${pin.what ? `${pin.what} ` : ''}${commit.slice(0, 7)}`;

/**
 * A deploy pull request's title, naming each pin it moves at its commit, as the build workflow's `changes` job reads
 * them back: `chore(deploy): run console 1f14f44 and the factory 9e0b2d1 on the local cluster`.
 */
export const deployTitle = (target: DeployTarget, runs: readonly Runs[]) =>
  `chore(deploy): run ${runs.map(named).join(' and ')} on the ${target.profile} cluster`;

/**
 * A deploy pull request's title as `deployTitle` writes it, to any profile: what it runs, each pin at its commit as
 * `named` writes it, and where.
 */
const NAMED = '(?:[a-z][a-z ]* )?[0-9a-f]{7}';
const DEPLOY_TITLE = new RegExp(`^chore\\(deploy\\): run (${NAMED}(?: and ${NAMED})*) on the (\\S+) cluster$`);

/** What a deploy pull request's title says it runs, each pin at its commit as `named` writes it. */
export const said = (target: DeployTarget, title: string): string[] => {
  const runs = DEPLOY_TITLE.exec(title);
  return runs?.[2] === target.profile ? (runs[1] ?? '').split(' and ') : [];
};

/** Whether a title is one `deployTitle` writes for this target: its profile, and each run one of its pins at a commit. */
export const isDeployTitle = (target: DeployTarget, title: string): boolean => {
  const runs = said(target, title);
  const ofPin = (run: string) =>
    target.pins.some(
      (pin) =>
        /^[0-9a-f]{7}$/.test(pin.what ? run.slice(pin.what.length + 1) : run) &&
        (!pin.what || run.startsWith(`${pin.what} `)),
    );
  return runs.length > 0 && runs.every(ofPin);
};

/** Whether a deploy pull request's title says it runs this pin at this commit, alone or beside another. */
export const titleRuns = (target: DeployTarget, title: string, runs: Runs): boolean =>
  said(target, title).includes(named(runs));

/** Whether a deploy pull request's title says it runs this pin, at any commit. */
export const titleNames = (target: DeployTarget, title: string, pin: Pin): boolean =>
  said(target, title).some((run) => !pin.what || run.startsWith(`${pin.what} `));

/** A squash commit's first line, without the pull request's number it ends with, and that number. */
export function squashed(message: string): { number: number | null; rest: string } {
  const line = message.split('\n', 1)[0]?.trim() ?? '';
  const numbered = /^(.*?)\s*\(#(\d+)\)$/.exec(line);
  return { number: numbered ? Number(numbered[2]) : null, rest: numbered?.[1] ?? line };
}

/**
 * Whether a commit of main's is one of the worker's own deploy pull requests, by the title `deployTitle` gives it. A
 * person's `chore(deploy)` change is not one: it may change more than a pin.
 */
export const deployCommit = (message: string): boolean => DEPLOY_TITLE.test(squashed(message).rest);

/**
 * A squash commit's subject, `type(scope)!: subject (#N)`, in its parts; one that is not a Conventional Commit keeps
 * its whole first line as the subject, and its pull request's number if it ends with one.
 */
export function conventional(message: string): {
  number: number | null;
  type: string | null;
  scope: string | null;
  breaking: boolean;
  subject: string;
} {
  const { number, rest } = squashed(message);
  const parts = /^([a-z]+)(?:\(([^()]+)\))?(!)?: (.+)$/i.exec(rest);
  if (!parts) return { number, type: null, scope: null, breaking: false, subject: rest };
  return {
    number,
    type: parts[1] as string,
    scope: parts[2] ?? null,
    breaking: parts[3] === '!',
    subject: parts[4] as string,
  };
}

/** A work item a deploy carries: its ticket's number and title, its issue, and the pull request that merged its fix. */
export interface Carry {
  workItem: string;
  title: string;
  issue: number | null;
  pullRequest: number;
}

/** What a deploy pull request is told it carries, for the commit it runs: at most `MAX_CARRIES`, and how many more. */
export interface Deploy {
  commit: string;
  carries: Carry[];
  more?: number;
}

/** The most work items a Carries section lists by name: the rest are counted. */
export const MAX_CARRIES = 50;

/** Where the Carries section starts and ends in a deploy pull request's body, so it can be found and replaced. */
const CARRIES_START = '<!-- factory: carries -->';
const CARRIES_END = '<!-- factory: /carries -->';

/**
 * A ticket's title as plain text in a table: on one line, without a pipe, and with nothing GitHub would read as
 * markdown, an HTML tag, a reference or a mention (a bare `www.` address may still show as a link). The title is the
 * factory's own, but a cell is no place for markup.
 */
const plain = (title: string) =>
  title
    .replace(/\s+/g, ' ')
    .trim()
    .replace(/[\\`*_[\]|~#:]/g, (c) => `\\${c}`)
    // After the escapes, which would break the entities.
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/@/g, '&#64;');

/** The mark of the commit a Carries section was said for, and how many work items it counts. */
const CARRIED_MARK = /<!-- factory: carried ([0-9a-f]{40}) (\d+) -->/;

/**
 * The Carries section of a deploy pull request's body: the work items its commits bring, or that they bring none.
 * Given the commit the line said it of, it marks it, with how many it counts (`lineCarries`).
 */
export function carriesSection(carries: readonly Carry[], more = 0, commit?: string): string {
  const rows = carries.map(
    (c) => `| ${c.workItem} | ${plain(c.title)} | ${c.issue ? `#${c.issue}` : '–'} | #${c.pullRequest} |`,
  );
  if (more) rows.push(`| | and ${more} more | | |`);
  const all = carries.length + more;
  const said = all
    ? `It carries ${all === 1 ? 'one work item' : `${all} work items`} of the line’s, whose fixes merged since the pinned commit:

| Ticket | Title | Issue | Pull request |
|---|---|---|---|
${rows.join('\n')}`
    : 'None of what it brings is the line’s: no fix of the line’s merged since the pinned commit.';
  const mark = commit ? `\n<!-- factory: carried ${commit} ${all} -->` : '';
  return `${CARRIES_START}${mark}
### Carries

${said}
${CARRIES_END}`;
}

/** The Carries section a body holds, markers and all, if it holds one. */
export function carriesIn(body: string | null | undefined): string | undefined {
  const start = body?.indexOf(CARRIES_START) ?? -1;
  const end = body?.indexOf(CARRIES_END, start) ?? -1;
  if (!body || start === -1 || end === -1) return undefined;
  return body.slice(start, end + CARRIES_END.length);
}

/**
 * What the line last said a deploy pull request carries, by its body: the commit it said it of, and how many of its
 * work items, or undefined where it has said nothing the App marked.
 */
export function lineCarries(body: string | null | undefined): { commit: string; count: number } | undefined {
  const [, commit, count] = CARRIED_MARK.exec(carriesIn(body) ?? '') ?? [];
  return commit && count ? { commit, count: Number(count) } : undefined;
}

/** A body with its Carries section replaced by `section`, or with it added at the end where it has none. */
export function withCarries(body: string, section: string): string {
  const kept = carriesIn(body);
  return kept ? body.replace(kept, () => section) : `${body.trimEnd()}\n\n${section}`;
}

/** A commit of main's that a deploy brings: its message, and each of the deploy's pins whose range holds it. */
export interface Brought {
  sha: string;
  message: string;
  reaches: Pin[];
}

/**
 * The commits a deploy brings, newest first: every one read, and how many there are in all, leaving out the deploy
 * pull requests among them.
 */
export interface Brings {
  /** The pins whose range was read: each pin moved from a commit its pinned images' labels name. */
  pins: Pin[];
  /** The pins it moves from no commit it knows, whose changes are not listed. */
  unranged: Pin[];
  commits: Brought[];
  /** How many commits it brings: exact when every range was read whole, at least this many when not. */
  count: number;
  /** How many of the worker's own deploy pull requests merged in its ranges, left out of `commits` and `count`. */
  deploys: number;
  whole: boolean;
}

/** The most pull requests a deploy pull request lists: the rest are counted. */
export const MAX_BROUGHT = 50;

/** Where the list of pull requests starts and ends in a deploy pull request's body, so a pass can tell it is there. */
const BRINGS_START = '<!-- factory: brings -->';
const BRINGS_END = '<!-- factory: /brings -->';

/** Whether a body lists the pull requests its deploy brings. */
export const bringsIn = (body: string | null | undefined): boolean =>
  !!body && body.includes(BRINGS_START) && body.includes(BRINGS_END);

/**
 * The section of a deploy pull request's body that lists the pull requests it brings, newest first: each one's
 * number, the pins it reaches when the deploy moves more than one, and its type, scope and subject. A breaking change
 * is marked as its commit marks it, `feat!`. A commit with no pull request's number is named by its commit. The
 * worker's own deploy pull requests are not in it, nor in its counts; one that brings nothing else says so.
 */
export function bringsSection(target: DeployTarget, brings: Brings): string {
  const url = `https://github.com/${target.repo}`;
  // A pin with no range still counts: the column says which of the deploy's pins each pull request reaches.
  const several = brings.pins.length + brings.unranged.length > 1;
  const shown = brings.commits.slice(0, MAX_BROUGHT);
  const more = brings.count - shown.length;
  const head = several
    ? ['Pull request', 'Reaches', 'Type', 'Scope', 'Subject']
    : ['Pull request', 'Type', 'Scope', 'Subject'];
  const rows = shown.map(({ sha, message, reaches }) => {
    const { number, type, scope, breaking, subject } = conventional(message);
    const cells = [
      number ? `#${number}` : `[\`${sha.slice(0, 7)}\`](${url}/commit/${sha})`,
      ...(several ? [reaches.map((p) => p.what).join(', ')] : []),
      type ? `${plain(type)}${breaking ? '!' : ''}` : '–',
      scope ? plain(scope) : '–',
      plain(subject) || '–',
    ];
    return `| ${cells.join(' | ')} |`;
  });
  if (more > 0) {
    const cells = head.map(() => '');
    cells[head.length - 1] = `and ${brings.whole ? '' : 'at least '}${more} more`;
    rows.push(`| ${cells.join(' | ')} |`.replace(/ {2}/g, ' '));
  }
  // The app's one pin has no name of its own: it is the deploy.
  const names = (pins: readonly Pin[]) =>
    new Intl.ListFormat('en', { type: 'conjunction' }).format(pins.map((p) => p.what || 'the deploy'));
  const { pins: ranged, unranged } = brings;
  const said: string[] = [];
  if (ranged.length) {
    // With a pin it cannot list, it speaks only for the others, by name, so no sentence speaks for the whole deploy.
    const many = ranged.length > 1;
    const [who, since] = unranged.length
      ? [
          names(ranged).replace(/^./, (c) => c.toUpperCase()),
          `the commit${many ? 's' : ''} pinned for ${names(ranged)}`,
        ]
      : ['It', many ? 'the commits pinned now' : 'the pinned commit'];
    const all = `${brings.whole ? '' : 'at least '}${brings.count === 1 ? 'one pull request' : `${brings.count} pull requests`}`;
    const bring = who === 'It' || !many ? 'brings' : 'bring';
    said.push(
      brings.count
        ? `${who} ${bring} ${all} merged since ${since}, newest first:\n\n| ${head.join(' | ')} |\n|${head.map(() => '---').join('|')}|\n${rows.join('\n')}`
        : brings.whole
          ? `${who} ${bring} no pull request: ${brings.deploys ? 'only deploy pull requests' : 'nothing'} merged since ${since}.`
          : `${who} ${bring} no pull request among the commits read since ${since}, which were only deploy pull requests; the rest were not read.`,
    );
  }
  if (unranged.length) {
    const many = unranged.length > 1;
    said.push(
      `What ${names(unranged)} ${many ? 'bring' : 'brings'} is not listed: no commit is pinned for ${many ? 'them' : 'it'} to compare with.`,
    );
  }
  return `${BRINGS_START}
### Pull requests

${said.join('\n\n')}
${BRINGS_END}`;
}

/**
 * What a deploy pull request says: the commit each pin file runs, linked, with the changes since the one pinned now;
 * each image with the start of its digest, since the diff holds them in full; where Argo CD deploys them from; and,
 * when they were read, the pull requests it brings. With the body it had, it keeps that body's Carries section, until
 * the line says what the newer build carries.
 */
export function deployBody(
  target: DeployTarget,
  moves: readonly Pick<Move, 'pin' | 'proposal'>[],
  before?: string | null,
  brings?: Brings,
): string {
  const url = `https://github.com/${target.repo}`;
  const short = (sha: string) => sha.slice(0, 7);
  const at = ({ commit }: Proposal) => `[\`${short(commit)}\`](${url}/commit/${commit})`;
  const since = ({ commit, pinned }: Proposal) =>
    pinned ? `: [the changes since \`${short(pinned)}\`](${url}/compare/${pinned}...${commit})` : '';
  const [first] = moves;
  // One pin says its commit in a sentence; several are listed, each at its own commit.
  const runs =
    moves.length === 1 && first
      ? `Runs ${at(first.proposal)} on the ${target.profile} cluster${since(first.proposal)}.`
      : `Runs on the ${target.profile} cluster:

${moves.map(({ pin, proposal }) => `- ${pin.what} at ${at(proposal)}${since(proposal)}`).join('\n')}`;
  const digests = moves.flatMap((m) => m.proposal.digests);
  const rows = digests.map((d) => `| \`${d.name}\` | \`${d.digest.slice(0, 'sha256:'.length + 12)}…\` |`);
  const overlays = [...new Set(moves.map((m) => `\`${m.pin.file.split('/').slice(0, 3).join('/')}\``))];
  const them = digests.length === 1 ? 'it' : 'them';
  const body = `${runs}

| Image | Digest |
|---|---|
${rows.join('\n')}

Argo CD deploys ${them} from ${overlays.join(' and ')} once this merges. A newer build moves this pull request on rather than opening another.`;
  const listed = brings ? `${body}\n\n${bringsSection(target, brings)}` : body;
  const carries = carriesIn(before);
  return carries ? `${listed}\n\n${carries}` : listed;
}
