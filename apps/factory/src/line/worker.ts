/**
 * The line after triage: takes tickets, and the improvements Martin asks for, into Plan and carries each work item
 * through its agents' steps, the gates and review, to the merge queue or Martin's merge, and on to Release and Verify. What to do next is
 * decided from the work item's events (`machine.ts`); this module does it, and appends what happened. A merged work
 * item is held at Release until a release carries it, and waits there while the release runs; a promoted one waits at
 * Verify.
 *
 * - A step runs in a runner (`Steps`), and its handback becomes events: the agent's result read through its schema,
 *   what the result does in GitHub (both in the agent's module, `agents/`), and one `model.called` with the step's
 *   calls. A step that hands back nothing, ends unfinished, or hands back a result its schema refuses, has failed;
 *   the step runs again, as a new job, up to a limit.
 * - Only that counts against a step. When GitHub or the store fails while a handback's effects are done, the handback
 *   is kept (`Queue.keep`) and its effects are tried again later, without running the agent again; each write is
 *   recorded as it is begun and done, so none is done twice. After `LIMITS.effects` tries the work item holds.
 * - At most one step at a time in each of Plan, Build and Review, and a ticket comes onto the line only when nothing
 *   is in Plan or waiting for Build (`queue.ts`). Each work item is leased while it is acted on.
 * - At most one step at a time on the local model, whatever its stage: LM Studio answers one prediction at a time, so
 *   two steps on it would each take about twice as long. A step whose agent `policy/models.ts` sends there waits
 *   while another such step runs, and the next pass tries again. Steps on Claude never wait on it.
 * - A move follows the scan until its change merges: when triage joins a signal that names another target or other
 *   findings, the line writes the move's issue again, in place, and records what it names, before any other step; and
 *   where a pull request is open for the older target, Build starts afresh on it, from main with the pin step's move
 *   to the new one, pushed to the same pull request (`#pushAfresh`).
 * - It reads its pull requests' gates and merges through the GitHub worker about once a minute (`gates.ts`).
 * - About as often, for a change that passed its gates and review, it reads the review gate's verdict on its head and
 *   whether it conflicts with main, and adds it to the merge queue when the verdict and Martin's autonomy level
 *   allow, or holds it for his merge, saying why (`merging.ts`). A verdict that held it is recorded as the
 *   gate's refusal, once for each head, signed by the GitHub worker and verified with its key. Once it is in the queue,
 *   the line reads the queue as it reads the gates, and records the queue taking it out without merging it.
 * - About as often, it tells the app's deploy pull request which work items it carries: those whose fixes merged
 *   between the commit the app runs and the one the pull request runs, as a release starting records them. It says
 *   so only when the list, or the pull request, has changed since it last did. Not with `only`: a soak of one work
 *   item says nothing of the others. And it records, on each work item held for a deploy that the pull request
 *   carries, where that pull request stands: its checks running, passed or failed, merged, or closed (`deploy.ts`),
 *   with `only` too, for that work item. Once its checks have passed, it adds that pull request to the merge queue
 *   itself, once for each head, when the review gate passed the head as an exact pin and Martin's autonomy level
 *   allows it, and records the queue taking it out; otherwise it waits for Martin, saying why.
 * - An improvement, once a release that carries it is promoted, is handed over: one comment on its issue says it is in
 *   the app behind its flag, off, and that Martin widens it from the console, and its row on the line ends. No sense
 *   looks at it: it has no signal. The work item stays open, for the flag pass below.
 * - About every thirty seconds, while the line runs, it judges each improvement's work item at the stage Martin set its
 *   flag at, from the flags' events, not the ticket machine (`flags.ts`): a flag turned off closes its improvement as
 *   turned off, and its issue as not planned, and a flag at Share has its two sides compared on the traffic
 *   generator's requests, through Verify's Prometheus (`compare.ts`). Live and in a dry run, and with `only`, for that
 *   work item alone.
 * - About every thirty seconds, it reads the app's Rollout and its AnalysisRuns, and records each release on the work
 *   items it carries, or on the line when it carries none (`release.ts`). It changes nothing in Kubernetes. In a dry
 *   run, it answers for the releases of the dry run's merges, which never shipped.
 * - Once a release is promoted, it asks the sense that saw each work item's defect to look again (`verify.ts`), one
 *   look at a time for each work item, beside the steps. A look that cannot tell yet is tried again a few minutes
 *   later. A cleared signal closes the work item as verified, and its issue as completed with what cleared it; one
 *   that persists sends the work back to Plan, and the coder starts afresh, not from its old session.
 * - After each real release is promoted, and once as a hold or a wait starts, it asks the sense that saw each held or
 *   waiting work item's defect to look again at the version the stable Service runs (`lookDue`), one such look at a
 *   time across the line, beside Verify's, and takes no pictures: there is no fix to compare. A look that cannot tell
 *   is tried again a few minutes later, until the policy's wait. A cleared signal on a hold the line made itself, or on
 *   a waiting work item, closes it as verified: its issue as completed, and its pull request, if it has one open,
 *   unmerged, each saying what cleared it and on which release. A hold that waits on Martin's judgement records the
 *   look and stays; his closing its pull request while the clearance stands closes it as verified.
 * - As it takes a ticket whose signal was last seen on a version before the one the stable Service runs, before its
 *   issue opens and the planner starts, the sense looks again the same way (`atTake`); and as Verify clears a fix, at
 *   each open ticket it has not taken of the same sense and symptom (`#besideFix`; not with `only`). A cleared signal
 *   closes the ticket as verified, with no issue opened and nothing spent, naming the fixes the releases since its
 *   signal carried (`#carriedSince`), which every look again credits.
 * - After Plan, a work item whose spec's scope shares a file with the spec of another in flight waits, at its own
 *   stage, until each it waits on is verified or closed; then its sense looks again, and it closes as verified or goes
 *   on to Build. It holds up no other ticket. Not with `only`: a queue of one sees nothing else.
 * - A verified work item whose ticket triage reopened, because its signal came back, comes back into Plan for a fresh
 *   pass once its issue is open again, with a comment saying what came back.
 * - As it starts live, it ends what a dry run left on real tickets (`dryRunLeft`), which it could not carry on from:
 *   a work item whose pull request was the dry run's, merged or not, closes with no change, so the next signal of its
 *   defect opens a fresh ticket; a ticket the dry run verified, whose fix never shipped, reopens, and comes back into
 *   Plan as any reopened ticket does.
 * - What it takes is Martin's take (`policy/line.ts`), read each pass: every ticket, as with none set, the next few
 *   from when he chose them, or just one (`queue.ts`).
 * - With just one (`only`), it acts on that one work item, taking its ticket onto the line if it is not there: it
 *   starts no step for any other, reads nothing for it and appends nothing, so a soak can take one ticket end to end.
 *   It still watches the app's releases, and records one that carries that work item or none.
 * - With Martin's switch for new work off, it takes no new ticket and starts no agent's step; a step in hand finishes,
 *   and the rest goes on: Release, Verify, the looks again, and a kept handback's effects. Unlike stopping the line,
 *   it aborts nothing, and starting new work again needs no passkey.
 * - When the line stops, it stops every step in hand, wherever it is, and takes nothing new; their work is lost and
 *   nothing of it is recorded, so starting again runs those steps afresh from the last event. It still watches the
 *   app's releases, which only reads and records, so the abort Stop the line makes is recorded as it happens; a dry
 *   run's releases wait for the line to start again.
 * - A work item's runners' volume is deleted when it merges, as nothing after a merge needs it (a return to Plan
 *   starts afresh from main), so the work items waiting at Release and Verify hold none of the runners' quota; and
 *   when it ends, closed, if it has one still.
 *
 * In a dry run, a pull request's head is a commit GitHub never had: the GitHub worker says which real commit it went
 * on and what the dry run's commits were, and the runner makes them before the step starts.
 *
 * It acts in GitHub only through the GitHub worker, and every agent's model through the gateway: it holds no key.
 */
import type { KeyObject } from 'node:crypto';
import { hostname } from 'node:os';
import { trace } from '@opentelemetry/api';
import type {
  Ecosystem,
  Effort,
  Evidence,
  NewEvent,
  PayloadOf,
  RawEvent,
  SignalSource,
  SymptomClass,
} from '@software-factory/events';
import {
  cutAt,
  cutTo,
  pointsAtSomething,
  pointWords,
  ROUTE_SENSES,
  returnWords,
  type Severity,
  scopesOverlap,
  ticketSeverity,
  upcast,
  WORDS_LEAVE_HELD,
  workItemsWords,
} from '@software-factory/events';
import {
  askedByMartin,
  byMartin,
  type EventWriter,
  flagsTaken,
  fromMartin,
  IgnoredCommands,
  type JSONValue,
  LINE_ROLE,
  lastEnd,
  latestControls,
  lineState,
  sendSignal,
} from '@software-factory/store';
import { uuidFrom } from '@software-factory/triage/events';
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import { type Controls, controlsInForce, takeSet } from '../../../../policy/line.ts';
import { release as RELEASE } from '../../../../policy/release.ts';
import { sendCounts } from '../counts.ts';
import { DRY_RUN_NUMBERS_FROM } from '../github/actions.ts';
import { spentComment } from '../github/deploy-queue.ts';
import { type Carry, DEPLOYS, type DeployProposal, MAX_CARRIES } from '../github/deploys.ts';
import { workItemMark } from '../github/issue-mark.ts';
import { askedIn, daysFor } from '../github/made.ts';
import { failedChecks } from '../github/merging.ts';
import { finished, outcomeOf } from '../github/reads.ts';
import type {
  ActingFor,
  ActionArgs,
  ActionName,
  ActionResult,
  ReadArgs,
  ReadName,
  ReadResult,
} from '../github/server.ts';
import { GitHubWorkerError, issueGone } from '../github/worker-client.ts';
import type { PictureIndex } from '../pictures/index.ts';
import { APP_REPOSITORY } from '../repositories.ts';
import type { Step, StepOutcome, StepRequest } from '../runners/steps.ts';
import { verifyRefusal } from '../signed-refusals.ts';
import { ATTRIBUTES as A, inSpan } from '../spans.ts';
import { PassLog } from '../store-absence.ts';
import {
  type Bounds,
  boundsOn,
  count,
  type EffectsContext,
  holdDraft,
  LOCAL_MODEL_PACE,
  need,
  type StepContext,
  StepFailed,
  StepStale,
  stepFrom,
} from './agents/agent.ts';
import type { Request, Signal } from './agents/evidence.ts';
import { AGENTS, type Agents } from './agents/index.ts';
import { capOn, capsInForce, lastSeq } from './caps.ts';
import {
  buildsToRecord,
  type HeldForDeploy,
  latestBuild,
  latestDeploy,
  recordBuilds,
  recordDeploys,
} from './deploy.ts';
import { FlagPass } from './flags.ts';
import { asEvent, type Draft, gateEvents, gateRecord } from './gates.ts';
import { closeIssue, rejectedPullComment } from './issues.ts';
import {
  acceptedFindings,
  atMerge,
  atTake,
  closesOnAnswer,
  closesWhenCleared,
  decide,
  dryRunLeft,
  type Facts,
  fold,
  issueBehind,
  LIMITS,
  type LineAgent,
  type LineEvent,
  lookDue,
  type Next,
  needsHold,
  recordFirst,
  STAGE_OF,
  type WorkItemState,
} from './machine.ts';
import type { MergeFacts } from './merging.ts';
import {
  type Carrying,
  countRecorded,
  countStep,
  limitsFor,
  observeHolds,
  observeStages,
  observeTaken,
  type StepEnding,
  zeroCounts,
} from './metrics.ts';
import { stepCalls, workItemSpend } from './model-calls.ts';
import { disclosedMove, type GateCounts, moveIssue, movesAlone, versionsWords } from './moves.ts';
import { type Own, pagesFor } from './pictures.ts';
import { type Pending, Queue, type QueueItem, type Takes, takesOf } from './queue.ts';
import { type Carried, carried, Releases, type ReleaseWatchOptions } from './release.ts';
import { acceptedThreads, resolveThreads } from './review.ts';
import { recordSessions } from './sessions.ts';
import {
  closingComment,
  closingPullComment,
  type FirstSignal,
  type FlagChecksPort,
  type Look,
  type LookOptions,
  look,
  reopeningComment,
  type Target,
  type VerifyClients,
  whatCleared,
  whatClearedOnLook,
} from './verify.ts';

/** The runners, as the line uses them (`runners/steps.ts`). */
export interface Steps {
  run(request: StepRequest): Promise<StepOutcome>;
  finish(workItem: string): Promise<void>;
  cancel(): Promise<void>;
}

/** The GitHub worker, as the line uses it (`github/worker-client.ts`). */
export interface GitHubPort {
  /** `on` names the work item, and the agent, the action is for, for the worker's log of it. */
  act<K extends ActionName>(action: K, repo: string, args: ActionArgs[K], on?: ActingFor): Promise<ActionResult<K>>;
  read<K extends ReadName>(read: K, repo: string, args: ReadArgs[K]): Promise<ReadResult<K>>;
}

export interface LineOptions {
  /** As the line's role (`factory_line`). */
  sql: Sql;
  events: Pick<EventWriter, 'append'>;
  steps: Steps;
  github: GitHubPort;
  log: Logger;
  /** The app's repository, as `owner/name`. */
  repo?: string;
  agents?: Agents;
  /** Who this worker is, as its leases name it: by default its host, which in the cluster is its pod. */
  me?: string;
  now?: () => Date;
  /** How often the gates and merges are read. */
  gatesEveryMs?: number;
  /** How often the line looks at the app's deploy pull request, to say what it carries. */
  deployEveryMs?: number;
  /** The app's Rollout, and Prometheus, for the line's watch of its releases; null, as by default, watches none. */
  release?: ReleaseWatchOptions | null;
  /** How often the line reads the app's release. */
  releaseEveryMs?: number;
  /** How often the line judges each improvement's work item at its flag's stage (`flags.ts`). */
  flagsEveryMs?: number;
  /** How often the line reads the pull requests Martin's Claude Code sessions opened (`sessions.ts`). */
  sessionsEveryMs?: number;
  /**
   * Whether the line runs a dry run (LINE_MODE=dry-run): then it answers for the release of each merge the dry run
   * made, which never shipped, by its own word.
   */
  dryRun?: boolean;
  /** How long a dry run's release takes over each move: to start after the merge, each step, and its promotion. */
  dryRunReleaseMs?: number;
  /**
   * Where Verify looks: the probes worker, Prometheus, Loki and Tempo. A sense with none waits at Verify. Without
   * Tempo, the agreement check judges a missing log on the metrics and the log alone, and a wrong metric waits.
   */
  verify?: VerifyClients;
  /** The probes worker, which checks each improvement's flag at Off, Checks and Preview (`flags.ts`): none, they wait. */
  flagChecks?: FlagChecksPort | null;
  /**
   * The index of the pictures the probes worker took while each canary ran (`pictures/`), for the pages a verification
   * compares with the version before; null, as by default, compares none. The line's event writer must know the
   * pictures' artifacts (`IndexedArtifacts`).
   */
  pictures?: Pick<PictureIndex, 'of' | 'lookOf'> | null;
  /** How long the line waits to look again when a sense could not tell (`policy/release.ts`'s `verify`). */
  verifyEveryMs?: number;
  /** How long after the promotion a sense may go on not telling before the work item holds for Martin. */
  verifyWaitMs?: number;
  /**
   * False for a line that takes no work and only stops the steps in hand (the step API's) when the line stops.
   */
  takesWork?: boolean;
  /**
   * The most one work item may spend on models: the gateway's cap, from the same profile (policy/spend.ts), until
   * `settings` gives the one in force. Null, as by default, holds nothing for spend: the gateway still refuses the
   * calls, and the step fails.
   */
  workItemLimitUsd?: number | null;
  /**
   * Where each agent's calls go, as the gateway sends them, until `settings` says where they go now: a step on a local
   * model has longer bounds (`boundsOn`). By default, a provider that is not local.
   */
  providerOf?: (agent: LineAgent) => Provider;
  /** Martin's settings, read at each pass, so each step starts under those in force; null, as by default, for none. */
  settings?: LineSettings | null;
  /**
   * The GitHub worker's public key (the ConfigMap `refusal-key`), to verify the review gate's refusal it signs; null,
   * as by default, records none.
   */
  refusalKey?: KeyObject | null;
}

type Provider = 'anthropic' | 'bedrock' | 'local';

/** What GitHub says of a pull request ready to merge: `MergeFacts` without Martin's controls, which are read each pass. */
type MergeRead = Omit<MergeFacts, 'autonomy' | 'now'>;

/** Martin's settings, as the line reads them (`../settings.ts`): checked against policy, as the gateway checks them. */
export interface LineSettings {
  /** Where each agent's calls go now, and a work item's cap now. */
  now(): Promise<{ providerOf: (agent: LineAgent) => Provider; workItemLimitUsd: number }>;
  /** The effort a job's calls were sent at, if its agent was on Claude: the settings the gateway read for it. */
  effortOf(job: string, agent: LineAgent): Promise<Effort | undefined>;
  /**
   * Appends a spend hold only while the cap in force still holds the work item, read as the hold is appended, so a
   * save that raises the cap meanwhile is not missed; false, and nothing appended, when it no longer does.
   */
  holdForSpend?(hold: NewEvent, spentUsd: number): Promise<boolean>;
}

export { APP_REPOSITORY };

/** How long `run` waits between passes when no append wakes it first. */
export const WAKE_MS = 15_000;
/** How long a work item stays leased for an action that is not a step. */
const ACTION_LEASE_SECONDS = 300;
/** A step's lease: its deadline, ten minutes to prepare, and some to spare. */
export const leaseFor = (deadlineSeconds: number) => deadlineSeconds + 900;
/** The lease for a handback's effects, renewed before them: a few writes in GitHub, each up to two minutes. */
const EFFECTS_LEASE_SECONDS = 900;
/** The lease for a look at Verify: the probes' half hour for a crawl run up to four times, and some to spare. */
const VERIFY_LEASE_SECONDS = 2700;
/** How long the line waits before trying a handback's effects again: doubling from 30 seconds, to 10 minutes. */
const retryAfterMs = (tries: number) => Math.min(30_000 * 2 ** (tries - 1), 600_000);

/**
 * The GitHub worker's refusal to write an issue again (`guardIssueAsked` in `github/server.ts`): it carries the pin
 * watch's label, which someone gave it, or is a pull request. Asking again would be refused again.
 */
const issueRefused = (error: unknown) => error instanceof GitHubWorkerError && error.kind === 'branch-refused';

/**
 * The dependency signal (its seq) the agents are told up to: the one the row names as the one the work item's issue
 * was last written from, so no agent's public words name a move or an advisory the issue does not. As a rule it is the
 * newest, since the issue is written again before any step (`issueBehind`); it is older when the issue could not be
 * written again. None, and so the newest signal, for a dry run's issue, which GitHub never had, and for a row that
 * names no signal.
 */
const toldUpTo = (item: Pick<QueueItem, 'issue' | 'issueSignal'>): number | undefined =>
  item.issue !== null && item.issue < DRY_RUN_NUMBERS_FROM && item.issueSignal !== null ? item.issueSignal : undefined;

/** A move's ticket, not an improvement's: one whose issue is written from its dependency signal. */
const movedBy = (state: WorkItemState) =>
  !state.request && state.ticket !== undefined && 'ecosystem' in state.ticket.fingerprint;

/**
 * The app's own words as plain text in an issue's Markdown: a page's passage or a link's words may hold anything the
 * app shows, and an `@name` there would notify that account, or a bracket make a link.
 */
const asText = (words: string) => words.replace(/[\\`*_[\]<>#|~@]/g, '\\$&');

export class Line {
  readonly #o: Required<Omit<LineOptions, 'me'>>;
  readonly #queue: Queue;
  readonly #releases: Releases;
  /**
   * The steps in hand, by work item, with the stage each holds, and whether it is an agent's step on the local model
   * (not a kept handback's effects, which call no model).
   */
  readonly #inFlight = new Map<
    string,
    {
      stage: 'plan' | 'build' | 'review' | 'verify' | 'recheck';
      local?: boolean;
      done: Promise<void>;
      /** Stops an agent's step on this work item alone, as Martin's close does: the line's stop stops them all. */
      stop?: AbortController;
    }
  >();
  /** When each work item whose last look, at Verify or again, could not tell may be looked at again. */
  readonly #lookAgainAt = new Map<string, number>();
  /** The open tickets the sense is looking at again beside a verified fix, which no other look or step may take up. */
  readonly #beside = new Set<string>();
  /** The latest real promotion, read once a pass; undefined until it is read. */
  #promotion: Promise<Promotion | undefined> | undefined;
  /** The work items in flight, with their specs' scopes and what each waits on, read once a pass, or after a wait. */
  #flight: Promise<InFlight[]> | undefined;
  #stopped = false;
  /** Aborted when the line stops, which stops every step started before, wherever it is. */
  #halt = new AbortController();
  #gatesReadAt = Number.NEGATIVE_INFINITY;
  /** The merged work items whose volume this worker has deleted, until a step makes one again. */
  readonly #volumeGone = new Set<string>();
  /**
   * The dependency signal (its seq) each move's issue could not be written again for, by work item: not asked again
   * until triage joins another. A line that restarts asks once more, and is answered the same.
   */
  readonly #unwritten = new Map<string, number>();
  #deployReadAt = Number.NEGATIVE_INFINITY;
  #releaseReadAt = Number.NEGATIVE_INFINITY;
  readonly #flags: FlagPass;
  #flagsReadAt = Number.NEGATIVE_INFINITY;
  #sessionsReadAt = Number.NEGATIVE_INFINITY;
  /** What the deploy pull request was last told it carries, with its number and commit; unknown after a start. */
  #described: string | undefined;
  /** Whether what dry runs left has been ended: by a live line, once; a dry run leaves it. */
  #dryRunsEnded: boolean;
  /** The work items whose dry run's leftovers could not be ended on the last try, which wait for the next. */
  readonly #dryRunLeft = new Set<string>();
  /** Martin's commands that a role not his appended: ignored, and each logged once. */
  readonly #ignored: IgnoredCommands;
  /** The work items the line acts on under Just one, as this pass read Martin's take; none until the first pass. */
  #only: readonly string[] | null = null;
  /** What the line takes, as this pass read it. */
  #takes: Takes | undefined;
  /** Whether agents take new work, as this pass read Martin's switch. */
  #newWork = true;
  /** The settings in force, as this pass read them; until the first pass, the options'. */
  #inForce: Awaited<ReturnType<LineSettings['now']>> | undefined;
  /** Martin's autonomy level, as this pass read it: policy's default until the first. */
  #merging: Pick<Controls, 'autonomy'> = { autonomy: 'supervised' };
  /** What GitHub said of each pull request ready to merge, read at most once in `gatesEveryMs`, by work item. */
  readonly #mergeRead = new Map<string, { at: number; number: number; facts: Promise<MergeRead | null> }>();

  constructor(options: LineOptions) {
    this.#o = {
      repo: APP_REPOSITORY,
      agents: AGENTS,
      now: () => new Date(),
      gatesEveryMs: 60_000,
      deployEveryMs: 60_000,
      release: null,
      releaseEveryMs: 30_000,
      flagsEveryMs: 30_000,
      sessionsEveryMs: 60_000,
      dryRun: false,
      dryRunReleaseMs: 60_000,
      verify: {},
      flagChecks: null,
      pictures: null,
      verifyEveryMs: RELEASE.verify.everyMinutes * 60_000,
      verifyWaitMs: RELEASE.verify.waitHours * 60 * 60_000,
      takesWork: true,
      workItemLimitUsd: null,
      providerOf: () => 'anthropic',
      settings: null,
      refusalKey: null,
      ...options,
    };
    this.#ignored = new IgnoredCommands(this.#o.sql, this.#o.log);
    this.#queue = new Queue(options.sql, options.me ?? `line-${hostname()}`);
    this.#releases = new Releases({
      sql: this.#o.sql,
      events: this.#o.events,
      github: this.#o.github,
      repo: this.#o.repo,
      log: this.#o.log,
      now: this.#o.now,
      watch: this.#o.release,
      dryRun: this.#o.dryRun,
      dryRunEveryMs: this.#o.dryRunReleaseMs,
      only: null,
    });
    this.#flags = new FlagPass({
      sql: this.#o.sql,
      events: this.#o.events,
      log: this.#o.log,
      now: this.#o.now,
      prometheus: this.#o.verify.prometheus ?? null,
      releaseEveryMs: this.#o.releaseEveryMs,
      probes: this.#o.flagChecks,
      github: this.#o.github,
      repo: this.#o.repo,
    });
    this.#dryRunsEnded = this.#o.dryRun;
  }

  /**
   * One pass: stops what is in hand if the line has stopped; otherwise reads the gates when they are due, takes a
   * ticket if there is room, and starts whatever each work item needs next. Steps carry on after it returns.
   */
  async tick(): Promise<void> {
    await this.#ignored.check();
    // Martin's controls in force now: what the line takes, and whether agents take new work. Read first, so the release
    // watch records by the take in force while the line is stopped too.
    if (this.#o.takesWork) {
      const chosen = await latestControls(this.#o.sql);
      const inForce = controlsInForce(chosen);
      this.#control(inForce, takeSet(chosen) ? 'set' : inForce.outside.includes('take') ? 'outside' : 'none');
    }
    const state = await lineState(this.#o.sql);
    if (state !== 'running') {
      if (!this.#stopped) {
        this.#stopped = true;
        if (state === 'not-started') {
          this.#o.log.info('the line has not started: it waits for Martin to start it, and takes nothing until then');
        } else {
          this.#o.log.warn({ steps: [...this.#inFlight.keys()] }, 'the line stopped: deleting the steps in hand');
        }
        // A step still preparing has no Jobs yet: the signal stops it before it makes them.
        this.#halt.abort();
        await this.#o.steps.cancel();
      }
      if (this.#o.takesWork) {
        await this.#watchReleases(true);
        await this.#recordSessions();
      }
      return;
    }
    if (this.#stopped) {
      this.#o.log.info('the line started: carrying on from the last events');
      this.#halt = new AbortController();
    }
    this.#stopped = false;
    if (!this.#o.takesWork) return;
    // Every step this pass starts runs under the settings in force now: an append, Martin's settings among them, wakes it.
    if (this.#o.settings) this.#inForce = await this.#o.settings.now();
    this.#promotion = undefined;
    this.#flight = undefined;
    if (!this.#dryRunsEnded) {
      await this.#endDryRuns();
      // Without knowing what a dry run left, the line would carry on from it.
      if (!this.#dryRunsEnded && !this.#dryRunLeft.size) return;
    }
    if (this.#o.now().getTime() - this.#gatesReadAt >= this.#o.gatesEveryMs) {
      this.#gatesReadAt = this.#o.now().getTime();
      await this.#readGates();
    }
    if (this.#o.now().getTime() - this.#deployReadAt >= this.#o.deployEveryMs) {
      this.#deployReadAt = this.#o.now().getTime();
      await this.#deploy().catch((error: unknown) =>
        this.#o.log.warn({ err: error }, 'could not read the deploy pull request'),
      );
    }
    await this.#watchReleases(false);
    await this.#recordSessions();
    await this.#judgeFlags();
    await this.#reopen();
    // With agents taking no new work, no ticket comes onto the line.
    const taken = this.#newWork ? await this.#queue.admit() : undefined;
    if (taken) this.#o.log.info({ workItem: taken }, 'a work item came onto the line');
    // Once a pass: a closed work item the pass could not end is tried again on the next.
    const ending = await this.#endClosed();
    for (const item of await this.#queue.free()) {
      if (this.#inFlight.has(item.workItem) || this.#dryRunLeft.has(item.workItem) || ending.has(item.workItem))
        continue;
      await this.#advance(item).catch((error: unknown) =>
        this.#o.log.error({ workItem: item.workItem, err: error }, 'could not move a work item on'),
      );
    }
  }

  /**
   * Acts on Martin's controls from this pass on: what the line takes, his take or, with none set, every ticket, and
   * whether agents take new work.
   */
  #control(
    { take, newWork, autonomy }: Pick<Controls, 'take' | 'newWork' | 'autonomy'>,
    /** Whether the take in force is Martin's, or he has set none, or his is outside policy: every ticket, for either. */
    set: 'set' | 'none' | 'outside',
  ): void {
    if (autonomy !== this.#merging.autonomy) {
      this.#o.log.info({ autonomy }, 'the line merges as Martin set its autonomy');
    }
    this.#merging = { autonomy };
    const takes = takesOf(take);
    if (JSON.stringify(takes) !== JSON.stringify(this.#takes) || newWork !== this.#newWork) {
      this.#o.log.info(
        { take, newWork, set },
        set === 'set'
          ? 'the line takes what Martin set it to take'
          : set === 'none'
            ? 'the line takes every ticket: Martin has set no take'
            : 'the line takes every ticket: what Martin set it to take is outside policy',
      );
    }
    this.#only = takes.only;
    this.#takes = takes;
    this.#newWork = newWork;
    this.#queue.takes(takes);
    this.#releases.actOn(takes.only);
  }

  /**
   * Ends each work item on the line that closed, whatever the line takes: one Martin closed himself, from the console or
   * his command line, while the line took another, would otherwise keep its row, its pull request and its issue open
   * for as long as the take leaves it out. An agent's step in hand on it is stopped, and the next pass ends it; one held
   * by another worker's lease is left to that worker. Says which it looked at.
   */
  async #endClosed(): Promise<Set<string>> {
    const looked = new Set<string>();
    for (const item of await this.#queue.closed()) {
      looked.add(item.workItem);
      const { workItem } = item;
      const running = this.#inFlight.get(workItem);
      if (running) {
        if (running.stop && !running.stop.signal.aborted) {
          this.#o.log.info({ workItem }, 'stopping the step on a work item Martin closed');
          running.stop.abort();
        }
        continue;
      }
      if (this.#dryRunLeft.has(workItem)) continue;
      await this.#advance(item).catch((error: unknown) =>
        this.#o.log.error({ workItem, err: error }, 'could not end a closed work item'),
      );
    }
    return looked;
  }

  /** Reads the app's releases when they are due: the Rollout alone while the line is stopped. */
  async #watchReleases(stopped: boolean): Promise<void> {
    if (this.#o.now().getTime() - this.#releaseReadAt < this.#o.releaseEveryMs) return;
    this.#releaseReadAt = this.#o.now().getTime();
    await this.#releases.pass({ dryRun: !stopped });
  }

  /**
   * Records the pull requests Martin's Claude Code sessions opened, each on the work item it names, when it is due
   * (`sessions.ts`): while the line is stopped too, as that is when he works in one. It moves nothing on the line.
   */
  async #recordSessions(): Promise<void> {
    if (this.#o.now().getTime() - this.#sessionsReadAt < this.#o.sessionsEveryMs) return;
    this.#sessionsReadAt = this.#o.now().getTime();
    const { sql, github, repo, log } = this.#o;
    await recordSessions({
      sql,
      github,
      repo,
      log,
      append: (workItem, drafts) => this.#append(workItem, drafts),
    }).catch((error: unknown) => log.warn({ err: error }, 'could not read the pull requests of Claude Code sessions'));
  }

  /** Judges each improvement's work item at its flag's stage when it is due (`flags.ts`), with `only` as this pass read it. */
  async #judgeFlags(): Promise<void> {
    if (this.#o.now().getTime() - this.#flagsReadAt < this.#o.flagsEveryMs) return;
    this.#flagsReadAt = this.#o.now().getTime();
    await this.#flags
      .pass(this.#only)
      .catch((error: unknown) => this.#o.log.warn({ err: error }, 'could not judge the flags'));
  }

  /**
   * Ends what dry runs left on the line (`dryRunLeft`), as a live line starts. A work item it cannot end now, because
   * GitHub or the store failed or another worker holds it, is tried again on the next pass, and until then the line
   * reads no gates and starts nothing for it. The passes stop trying once nothing is left. A reopened work item waiting
   * to come back into Plan is left to that: taking it back forgets a dry run's issue, and opens a new one.
   */
  async #endDryRuns(): Promise<void> {
    const items = await this.#queue.all().catch((error: unknown) => {
      this.#o.log.warn({ err: error }, 'could not read what dry runs left');
      return undefined;
    });
    if (!items) return;
    this.#dryRunLeft.clear();
    for (const item of items) {
      if (item.waiting) continue;
      await this.#endDryRun(item).catch((error: unknown) => {
        this.#dryRunLeft.add(item.workItem);
        this.#o.log.warn({ workItem: item.workItem, err: error }, 'could not end what a dry run left');
      });
    }
    this.#dryRunsEnded = this.#dryRunLeft.size === 0;
  }

  async #endDryRun(item: QueueItem): Promise<void> {
    const { workItem } = item;
    const { events } = await this.#events(workItem);
    const left = dryRunLeft(events, item.issue);
    if (!left) return;
    if (left.end === 'reopen') {
      // As triage reopens a ticket whose signal came back: the line takes it back into Plan on this pass (`#reopen`).
      const first = await this.#firstSignal(workItem);
      if (!first) {
        this.#o.log.warn({ workItem }, 'a ticket a dry run verified has no signal to reopen it on');
        return;
      }
      // A move's ticket reopens on its move, its fingerprint, where any other's reopens on its route.
      const fingerprint = fold(events).ticket?.fingerprint;
      const move = first.sense === 'dependency' && fingerprint && 'ecosystem' in fingerprint ? fingerprint : undefined;
      if (first.sense === 'dependency' && !move) {
        this.#o.log.warn({ workItem }, 'a dependency’s signal a dry run verified has no move’s ticket to reopen');
        return;
      }
      await this.#append(workItem, [
        {
          type: 'work-item.reopened',
          actor: 'factory',
          summary: 'Reopened: the dry run’s fix never shipped',
          payload: {
            sense: first.sense,
            check: cutAt(first.check, 80),
            ...(move ? { move: { name: move.name, ecosystem: move.ecosystem } } : { route: first.route }),
            version: left.against,
            reason: 'A dry run verified it, and its fix never shipped: the line, running live, takes it again',
            dryRun: true,
          },
        },
      ]);
      this.#o.log.info({ workItem }, 'reopened a ticket a dry run verified');
      return;
    }
    if (this.#inFlight.has(workItem)) throw new Error('a step is in hand');
    // An improvement the dry run handed over has ended on the line: it is held all the same, so no other line ends it.
    const claimed = await this.#queue.claim(workItem, ACTION_LEASE_SECONDS, { ended: item.stage === 'ended' });
    if (!claimed) throw new Error('another worker holds it');
    const improvement = fold(events).request !== undefined;
    try {
      // Read again under the lease: another line may have ended it before this one held it.
      const still = dryRunLeft((await this.#events(workItem)).events, claimed.issue);
      if (still?.end !== 'close') return;
      const reason = {
        merge: `A dry run merged its ${improvement ? 'improvement' : 'fix'}, which never shipped: the line, running live, closed it`,
        'pull-request': 'Its pull request was a dry run’s, which GitHub never had: the line, running live, closed it',
        issue: 'Its issue was a dry run’s, which GitHub never had: the line, running live, closed it',
      }[still.why];
      // A dry run's issue is one GitHub never had, as its pull request is.
      if (claimed.issue && claimed.issue < DRY_RUN_NUMBERS_FROM) {
        // An issue that is gone, or that the App may not change, has nothing to close.
        await closeIssue(
          this.#o.github,
          this.#o.repo,
          {
            number: claimed.issue,
            reason: 'not_planned',
            comment: [
              `${reason}.`,
              '',
              improvement
                ? `The factory’s work item #${workItem} is closed with no change: Martin asks for it again if he still wants it.`
                : `The factory’s work item #${workItem} is closed with no change: the next signal of this defect opens a fresh ticket.`,
            ].join('\n'),
          },
          workItem,
          this.#o.log,
        );
      }
      await this.#append(workItem, [
        {
          type: 'work-item.closed',
          actor: 'factory',
          summary: 'Closed: the dry run’s work never reached GitHub',
          payload: { outcome: 'no-change', reason },
        },
      ]);
      this.#o.log.info({ workItem, why: still.why }, 'closed a work item a dry run left');
    } finally {
      await this.#release(workItem);
    }
  }

  /**
   * Takes each reopened work item back into Plan, once its issue is open again, saying what came back. One whose issue
   * GitHub cannot open for now stays where it is, and is tried again on the next pass. One whose issue is gone, or
   * that the App may no longer open, comes back without it, and the line opens a new one as it enters Plan.
   */
  async #reopen(): Promise<void> {
    for (const item of await this.#queue.reopened()) {
      const { workItem } = item;
      if (this.#inFlight.has(workItem)) continue;
      let forgetIssue = false;
      try {
        const reopened = fold((await this.#events(workItem)).events).reopened.at(-1);
        // A dry run's issue is one GitHub never had: the line opens a new one.
        if (item.issue && item.issue >= DRY_RUN_NUMBERS_FROM) forgetIssue = true;
        else if (item.issue && reopened) {
          const comment = reopeningComment(reopened, workItem);
          await this.#o.github
            .act('reopenIssue', this.#o.repo, { number: item.issue, comment }, { workItem })
            .catch((error) => {
              if (!issueGone(error)) throw error;
              this.#o.log.warn({ workItem, issue: item.issue, err: error }, 'the issue cannot be reopened');
              forgetIssue = true;
            });
        }
        if (await this.#queue.revive(workItem, { forgetIssue })) {
          this.#o.log.info({ workItem, issue: item.issue }, 'a reopened work item came back onto the line');
        }
      } catch (error) {
        this.#o.log.warn({ workItem, err: error }, 'could not take a reopened work item back onto the line');
      }
    }
  }

  /** Waits for the steps in hand to end. */
  async idle(): Promise<void> {
    while (this.#inFlight.size) await Promise.all([...this.#inFlight.values()].map((s) => s.done));
  }

  /**
   * Runs until aborted, woken by every append (the line stopping or starting, a ticket opening) and every fifteen
   * seconds. Aborting stops the steps in hand, as stopping the line does, and lets go of every lease.
   */
  async run(abort: AbortSignal): Promise<void> {
    let wake = Promise.withResolvers<void>();
    const nudge = () => wake.resolve();
    const listening = await this.#o.sql.listen('events', nudge);
    abort.addEventListener('abort', nudge);
    // Every count from 0, so the first of each kind since the line started is counted: only on a line that takes
    // work, so a line that is off reads as nothing rather than as a quiet line.
    if (this.#o.takesWork) {
      zeroCounts({ providerOf: this.#o.providerOf, dryRun: this.#o.dryRun });
      await sendCounts();
    }
    // The stages as the store has them, while the line runs: with LINE_MODE off, nothing moves them. And each hold
    // that waits for Martin, and what the line is carrying against its limits, from the store too.
    const unobserved = this.#o.takesWork
      ? [observeStages(this.#o.sql), observeHolds(this.#o.sql), observeTaken(this.#o.sql, () => this.#carrying())]
      : [];
    const unobserve = () => {
      for (const stop of unobserved) stop();
    };
    try {
      const passes = linePasses(this.#o.log, this.#o.now);
      while (!abort.aborted) {
        await this.tick().then(
          () => passes.passed(),
          (error: unknown) => passes.failed(error),
        );
        const timer = setTimeout(nudge, WAKE_MS);
        await wake.promise;
        clearTimeout(timer);
        wake = Promise.withResolvers<void>();
      }
    } finally {
      unobserve();
      await listening.unlisten();
      if (this.#o.takesWork) {
        this.#halt.abort();
        await this.#o.steps.cancel();
        await this.idle();
        await this.#queue.releaseAll();
      }
    }
  }

  /** Does what a work item needs next, until it is waiting or a step has started. */
  async #advance(first: QueueItem): Promise<void> {
    let item: QueueItem | undefined = first;
    // A few quick actions in a row (open the issue, then start the planner), never a loop without end.
    for (let actions = 0; item && actions < 5; actions++) {
      // A ticket the line took while the sense looked at it beside another's fix: the look's to finish first.
      if (this.#beside.has(item.workItem)) return;
      const { events, last } = await this.#events(item.workItem);
      const decided = decide(events, await this.#facts(item, events));
      const { stage } = decided;
      const next = recordFirst(decided.next, fold(events), item.issue);
      if (fold(events).merged) await this.#dropVolume(item.workItem);
      // A kept handback is for the step the work item still needs, with nothing appended since; any other is over.
      const pending = item.effects;
      const kept =
        next.do === 'step' && pending?.agent === next.agent && pending.round === next.round && pending.since === last;
      if (pending && !kept) {
        await this.#queue.drop(item.workItem);
        item = { ...item, effects: null };
      }
      // The looks beside a verified fix count too: one look again at a time across the line.
      const rechecking = this.#beside.size > 0 || [...this.#inFlight.values()].some((s) => s.stage === 'recheck');
      if (
        next.do === 'wait' ||
        (next.do === 'verify' && !this.#lookDue(item.workItem)) ||
        (next.do === 'recheck' && (rechecking || !this.#lookDue(item.workItem)))
      ) {
        if (stage !== item.stage && (await this.#queue.claim(item.workItem, ACTION_LEASE_SECONDS))) {
          await this.#queue.release(item.workItem, stage);
        }
        return;
      }
      if (next.do === 'verify') {
        const claimed = await this.#queue.claim(item.workItem, VERIFY_LEASE_SECONDS);
        if (!claimed) return;
        await this.#queue.move(item.workItem, stage);
        const workItem = item.workItem;
        const look = { [A.workItem]: workItem, [A.release]: next.release.release };
        const done = inSpan('verify', look, () => this.#look(workItem, next.release, this.#halt.signal))
          .catch((error: unknown) => {
            this.#lookAgainAt.set(workItem, this.#o.now().getTime() + this.#o.verifyEveryMs);
            this.#o.log.warn({ workItem, err: error }, 'Verify could not look: it looks again later');
          })
          .then(() => this.#release(workItem))
          .catch((error: unknown) =>
            this.#o.log.error({ workItem, err: error }, 'could not let go of a work item after a look'),
          )
          .finally(() => this.#inFlight.delete(workItem));
        this.#inFlight.set(workItem, { stage: 'verify', done });
        return;
      }
      if (next.do === 'recheck') {
        const claimed = await this.#queue.claim(item.workItem, VERIFY_LEASE_SECONDS);
        if (!claimed) return;
        await this.#queue.move(item.workItem, stage);
        const workItem = item.workItem;
        const { for: occasion } = next;
        const done = inSpan('recheck', { [A.workItem]: workItem }, () =>
          this.#recheck(workItem, occasion, fold(events), this.#halt.signal),
        )
          .catch((error: unknown) => {
            this.#lookAgainAt.set(workItem, this.#o.now().getTime() + this.#o.verifyEveryMs);
            this.#o.log.warn({ workItem, err: error }, 'could not look again: it looks again later');
          })
          .then(() => this.#release(workItem))
          .catch((error: unknown) =>
            this.#o.log.error({ workItem, err: error }, 'could not let go of a work item after a look'),
          )
          .finally(() => this.#inFlight.delete(workItem));
        this.#inFlight.set(workItem, { stage: 'recheck', done });
        return;
      }
      if (next.do === 'step') {
        // One step at a time in each of Plan, Build and Review.
        if ([...this.#inFlight.values()].some((s) => s.stage === STAGE_OF[next.agent])) return;
        // With agents taking no new work, none starts; a kept handback's effects, of a step already run, go on.
        if (!kept && !this.#newWork) return;
        // And one at a time on the local model, which answers one prediction at a time. A kept handback calls no model.
        const provider = this.#providerOf(next.agent);
        const localBusy = () => provider === 'local' && [...this.#inFlight.values()].some((s) => s.local);
        if (!kept && localBusy()) {
          this.#o.log.debug({ workItem: item.workItem, agent: next.agent }, 'a step waits for the local model');
          return;
        }
        if (kept && pending?.retryAt && Date.parse(pending.retryAt) > this.#o.now().getTime()) return;
        // Behind a cap the gateway refuses every call, so a step would only fail: it waits for the cap to clear.
        if (!kept) {
          const cap = capOn(await capsInForce(this.#o.sql), provider);
          if (cap) {
            this.#o.log.debug({ workItem: item.workItem, agent: next.agent, cap: cap.reason }, 'a step waits at a cap');
            return;
          }
        }
        const seconds = kept ? EFFECTS_LEASE_SECONDS : leaseFor(this.#bounds(next.agent).deadlineSeconds);
        const claimed = await this.#queue.claim(item.workItem, seconds);
        if (!claimed) return;
        const workItem = item.workItem;
        // A kept handback dropped since it was read leaves the agent's step to run again, on its model.
        const effects = kept ? claimed.effects : null;
        if (!effects && (localBusy() || !this.#newWork)) {
          await this.#queue.release(workItem, item.stage);
          return;
        }
        // Then the step's lease must outlast its deadline, not the effects'.
        if (
          kept &&
          !effects &&
          !(await this.#queue.claim(workItem, leaseFor(this.#bounds(next.agent).deadlineSeconds)))
        ) {
          return;
        }
        const local = !effects && provider === 'local';
        await this.#queue.move(workItem, stage);
        this.#volumeGone.delete(workItem);
        const state = fold(events);
        const { agent, round } = next;
        // Only an agent's step can be stopped: a kept handback's effects run to their end.
        const stop = effects ? undefined : new AbortController();
        const done = (
          effects
            ? inSpan('step effects', { [A.workItem]: workItem, [A.agent]: agent, [A.job]: effects.job }, () =>
                this.#effects(claimed, state, effects).catch((error: unknown) => {
                  countStep(agent, providerOfStep(effects.called) ?? provider, 'errored');
                  throw error;
                }),
              ).finally(() => this.#release(workItem))
            : inSpan('step', { [A.workItem]: workItem, [A.agent]: agent }, () =>
                this.#step(
                  claimed,
                  agent,
                  round,
                  state,
                  last,
                  stop ? AbortSignal.any([this.#halt.signal, stop.signal]) : this.#halt.signal,
                ),
              )
        )
          .catch((error: unknown) => this.#o.log.error({ workItem, err: error }, 'a step could not be recorded'))
          .finally(() => this.#inFlight.delete(workItem));
        this.#inFlight.set(workItem, { stage: STAGE_OF[next.agent], local, done, ...(stop && { stop }) });
        return;
      }
      const claimed = await this.#queue.claim(item.workItem, ACTION_LEASE_SECONDS);
      if (!claimed) return;
      let acted: boolean | undefined;
      try {
        acted = await this.#act(claimed, next, fold(events));
      } catch (error) {
        await this.#release(item.workItem);
        throw error;
      }
      if (acted === false) {
        await this.#release(item.workItem);
        return;
      }
      if (next.do === 'finish' || next.do === 'hand-over') {
        await this.#queue.release(item.workItem, 'ended');
        return;
      }
      await this.#release(item.workItem);
      item = await this.#queue.get(item.workItem);
    }
  }

  /**
   * Deletes a merged work item's volume, once: a work item waiting for a release would otherwise hold a share of the
   * runners' quota (`deploy/base/runners/quota.yaml`) for as long as it waits. A failure is tried again next pass.
   */
  async #dropVolume(workItem: string): Promise<void> {
    if (this.#volumeGone.has(workItem)) return;
    try {
      await this.#o.steps.finish(workItem);
      this.#volumeGone.add(workItem);
    } catch (error) {
      this.#o.log.warn({ workItem, err: error }, 'could not delete a merged work item’s volume');
    }
  }

  /**
   * Lets go of a work item, at the stage its events now put it in. Never at its end: only finishing ends a work item,
   * once its volume has gone, so a work item that ended while a step was in hand is still taken up and finished.
   */
  async #release(workItem: string): Promise<void> {
    const item = await this.#queue.get(workItem);
    if (!item) return;
    const { events } = await this.#events(workItem);
    const { stage } = decide(events, await this.#facts(item, events));
    await this.#queue.release(workItem, stage === 'ended' ? item.stage : stage);
  }

  /**
   * An action that is not a step: quick, and done before the next. Gives back false when it did nothing, and the
   * work item waits for the line's next read of GitHub.
   */
  async #act(
    item: QueueItem,
    next: Exclude<Next, { do: 'step' | 'wait' | 'verify' | 'recheck' }>,
    state: WorkItemState,
  ): Promise<boolean | undefined> {
    const { workItem } = item;
    switch (next.do) {
      case 'open-issue': {
        // A move's issue and its record are written from one read of its newest dependency signal, so a scan appended
        // in between is never disclosed by the record when the issue did not name it.
        const dependency = movedBy(state) ? await this.#dependencySignal(workItem) : undefined;
        const issue = state.request
          ? await this.#openImprovementIssue(workItem)
          : await this.#openIssue(workItem, state, dependency?.signal);
        // The row names the issue first, with the signal it was written from, so a pass after a failure here goes on
        // with it; one whose record failed records it on the next pass, before the planner (`record-issue`), from
        // that same signal. A failure before the row names it (the store restarting, or the worker's answer lost) asks
        // the GitHub worker again on the next pass, which finds the issue by the work item's mark, opens no second,
        // and leaves it saying what that pass asks, from the signal the row then names.
        await this.#queue.setIssue(workItem, issue, movedBy(state) ? (dependency?.seq ?? 0) : null);
        this.#o.log.info({ workItem, issue }, 'opened the work item’s issue');
        if (issue < DRY_RUN_NUMBERS_FROM) await this.#recordIssue(workItem, state, issue, dependency?.signal);
        return;
      }
      case 'record-issue': {
        // The signal its issue was written from; 0 when it had none; unknown on a row named before the line kept it,
        // whose issue was written from the newest then.
        const dependency =
          !movedBy(state) || item.issueSignal === 0
            ? undefined
            : await this.#dependencySignal(workItem, item.issueSignal ?? undefined);
        await this.#recordIssue(workItem, state, next.issue, dependency?.signal);
        return;
      }
      case 'rewrite-issue': {
        // The issue and its record are written from one read of the newest dependency signal, as when it opened.
        const dependency = await this.#dependencySignal(workItem);
        const own = state.ticket;
        if (!dependency || !own) return false;
        const { body } = moveIssue(workItem, own, await this.#publicTicket(workItem, state), dependency.signal);
        // One GitHub no longer has, or that the App may no longer change, or that the GitHub worker refuses to write
        // (someone gave it the pin watch's label), is left as it is, and logged: asking again would not help, so it is
        // not asked again for this signal (`#unwritten`). The row goes on naming the signal the issue was last written
        // from, and nothing is recorded: the issue names what it named, and the agents are told no more (`toldUpTo`).
        const written = await this.#o.github
          .act('updateIssue', this.#o.repo, { number: next.issue, body }, { workItem })
          .then(() => true)
          .catch((error: unknown) => {
            if (!issueGone(error) && !issueRefused(error)) throw error;
            this.#o.log.warn({ workItem, issue: next.issue, err: error }, 'the issue cannot be written again');
            return false;
          });
        if (!written) {
          this.#unwritten.set(workItem, dependency.seq);
          return;
        }
        await this.#queue.setIssue(workItem, next.issue, dependency.seq);
        this.#o.log.info({ workItem, issue: next.issue }, 'wrote the work item’s issue again, for the newest scan');
        await this.#recordIssue(workItem, state, next.issue, dependency.signal, true);
        return;
      }
      case 'hand-over': {
        // Its volume first, gone at its merge as a rule: an ended row is never taken up again, so one that cannot be
        // deleted now keeps the row where it is, to try again on a later pass, before anything is said.
        await this.#dropVolume(workItem);
        if (!this.#volumeGone.has(workItem)) return false;
        // The row ends just after, so a crash, or a store that fails, in between asks again: the GitHub worker says
        // nothing an issue says already, word for word. An issue that is gone, or that the App may not change, leaves
        // nothing to say, and the hand-over goes on.
        if (item.issue) {
          const flag = state.spec?.flag;
          await this.#o.github
            .act(
              'comment',
              this.#o.repo,
              { number: item.issue, body: handOverComment(workItem, flag, next.release.version) },
              { workItem },
            )
            .catch((error) => {
              if (!issueGone(error)) throw error;
              this.#o.log.warn({ workItem, issue: item.issue, err: error }, 'the issue cannot be commented on');
            });
        }
        this.#o.log.info({ workItem, release: next.release.release }, 'handed a released improvement to its flag');
        return;
      }
      case 'return': {
        const { do: _, ...returned } = next;
        // A pull request ready for review (the describer readied it) goes back to draft before the work goes back to
        // Build, so that GitHub will not merge a round the reviewer has not seen. GitHub says whether it is ready, not
        // the events: whoever readied it, it goes back.
        if (next.to === 'build' && state.pullRequest) {
          const { number } = state.pullRequest;
          const pr = await this.#o.github.read('pullRequest', this.#o.repo, { number });
          // Merged or closed since the line last read it: there is nothing to send back. The next read of GitHub
          // records the merge, and the work item goes on to Release, or the close, which ends it.
          if (pr.state !== 'open') return false;
          if (!pr.draft) {
            await this.#o.github.act(
              'convertToDraft',
              this.#o.repo,
              { pullRequest: { number, url: '', nodeId: pr.nodeId } },
              { workItem },
            );
          }
        }
        // Back to Plan, the pass starts afresh, and its coder's first round with it.
        const payload = next.to === 'plan' ? returned : { ...returned, round: state.round + 1 };
        await this.#append(workItem, [
          {
            type: 'work.returned',
            actor: next.from === 'review' ? 'reviewer' : 'factory',
            // The console draws the same words, from the payload, in the return's pill on the line.
            summary: `#${workItem} · ${'round' in payload ? `round ${payload.round}` : 'to Plan'} · ${returnWords(payload)}`,
            payload,
          },
        ]);
        await this.#queue.moved(workItem);
        // The coder of a fresh pass starts a session of its own: the old one worked on a change that has merged.
        if (next.to === 'plan') await this.#queue.setSession(workItem, null);
        return;
      }
      case 'accept': {
        // The reply says when he gave the answer that approved it, so one asked for again after a failure reads the
        // same, and is made once.
        const number = state.pullRequest?.number;
        const at = await this.#answeredAt(workItem, next.answer);
        if (number === undefined || !at) throw new Error('an accepted review has no pull request, or no answer');
        const accepted = acceptedFindings(state);
        const threads = acceptedThreads(state.reviews, accepted, at, next.words);
        const resolved = await resolveThreads(threads, (batch) =>
          this.#o.github.act('resolveThreads', this.#o.repo, { number, threads: batch }, { workItem }),
        );
        const findings = accepted.blocking.length;
        const suggestions = accepted.suggestions.length;
        const what = acceptedWords(findings, suggestions);
        await this.#append(workItem, [
          {
            type: 'review.accepted',
            actor: 'factory',
            summary: resolved
              ? `Martin accepted review ${next.review} of PR #${number}: ${what} answered and resolved`
              : `Martin accepted review ${next.review} of PR #${number}: GitHub refused to resolve ${what.replace(/ (is|are)$/, '')}, which are left for him`,
            payload: {
              pullRequest: number,
              review: next.review,
              findings,
              suggestions,
              ...(resolved ? {} : { refused: true }),
            },
          },
        ]);
        return;
      }
      case 'hold': {
        const draft = holdDraft('factory', next.hold);
        const { spentUsd } = next.hold;
        const queue = next.hold.merge?.queue;
        if (next.hold.merge?.why === 'queue' && queue && failedChecks(queue.reason)) {
          // Out of tries: said on the pull request before the hold, so a comment that could not be made is tried
          // again on the next pass, and once the hold is made, never again. One the App may not make is only logged.
          const { pullRequest: number, head } = next.hold.merge;
          await this.#o.github
            .act('comment', this.#o.repo, { number, body: spentComment(head, queue.failed) }, { workItem })
            .catch((error) => {
              if (!issueGone(error)) throw error;
              this.#o.log.warn({ workItem, number, err: error }, 'the pull request cannot be commented on');
            });
        }
        const guard = this.#o.settings?.holdForSpend;
        if (next.hold.cause === 'spend' && spentUsd !== undefined && guard) {
          // The cap was raised since this pass read it: no hold, and the next pass decides again under the new one.
          if (!(await guard(asEvent(workItem, draft, this.#o.now().toISOString()), spentUsd))) return false;
          countRecorded([draft]);
        } else await this.#append(workItem, [draft]);
        await this.#queue.moved(workItem);
        return;
      }
      case 'enqueue':
        return await this.#enqueue(workItem, next);
      case 'refused': {
        await this.#append(workItem, [
          {
            type: 'action.refused',
            actor: 'factory',
            summary: `The review gate held PR #${state.pullRequest?.number ?? '?'} at ${next.head.slice(0, 7)}`,
            payload: next.refusal,
          },
        ]);
        this.#o.log.info({ workItem, head: next.head }, 'recorded the review gate’s refusal of a pull request’s head');
        return;
      }
      case 'wait-on': {
        const reason = waitReason(next.on, next.files);
        await this.#append(workItem, [
          {
            type: 'wait.started',
            actor: 'factory',
            summary: reason,
            payload: { on: next.on, files: next.files, reason },
          },
        ]);
        // Another work item checked after this one, in this pass, must see that this one waits.
        this.#flight = undefined;
        await this.#queue.moved(workItem);
        this.#o.log.info({ workItem, on: next.on, files: next.files }, 'a spec that overlaps waits');
        return;
      }
      case 'close': {
        // Its pull request first, unless it merged: nothing of the work item is left open for nobody to merge, and the
        // pull request says why. A dry run's number is one GitHub never had, so a live line asks nothing of it.
        // A merge before the close, or while it was asked, is seen: nothing more is closed, and the gates' read records
        // the merge, which the work item goes on from. Any other failure is thrown before the work item closes, and
        // the next pass tries again: it is still Martin's answer to act on, which the gates' read leaves to this.
        const { pull, left, merged } = await this.#closeOnGitHub(item, state, next.merged, next.reason);
        if (merged) return false;
        await this.#append(workItem, [
          {
            type: 'work-item.closed',
            actor: 'factory',
            summary: closedOnAnswer(next.merged, pull, left),
            payload: { outcome: 'no-change', reason: next.reason },
          },
        ]);
        return;
      }
      case 'verified': {
        // The issue first, with what cleared it: closing one already closed changes nothing, and says nothing again;
        // one that is gone, or that the App may not change, has nothing to close.
        const { rechecked } = next;
        const reason = rechecked ? whatClearedOnLook(rechecked) : whatCleared(next.verification, next.answer);
        if (item.issue) {
          await closeIssue(
            this.#o.github,
            this.#o.repo,
            {
              number: item.issue,
              reason: 'completed',
              comment: closingComment(next.verification, workItem, next.answer, rechecked),
            },
            workItem,
            this.#o.log,
          );
        }
        // A pull request for a defect that went another way is left for nobody to merge. Once it is closed, a crash
        // before the close below is caught as the gates are read: the pull request reads as closed unmerged, and the
        // clearance that stands closes the work item as verified.
        // One that is gone, or that the GitHub worker's guard or GitHub refused, is left as it is, as on Martin's Reject:
        // asking again would not help, and the work item closes all the same.
        if (rechecked && state.pullRequest && !state.merged) {
          const { number } = state.pullRequest;
          await this.#closePullRequest(workItem, number, closingPullComment(rechecked, workItem));
        }
        const summary = rechecked
          ? CLEARED_ON_LOOK[rechecked.for]
          : next.verification?.dryRun
            ? 'Verified by the dry run’s word, and closed'
            : 'Verified, and closed';
        await this.#append(workItem, [
          {
            type: 'work-item.closed',
            actor: 'factory',
            summary,
            payload: { outcome: 'verified', reason: cutTo(reason, 200) },
          },
        ]);
        this.#lookAgainAt.delete(workItem);
        return;
      }
      case 'finish':
        if (next.discarded !== undefined) await this.#closeDiscarded(item, state, next.discarded);
        if (next.left) {
          const { pullRequest, reason } = next.left;
          await this.#closePullRequest(workItem, pullRequest, closedWithComment(reason, workItem));
        }
        await this.#o.steps.finish(workItem);
        this.#o.log.info({ workItem }, 'the work item is over');
        return;
    }
  }

  /**
   * What Martin's own close leaves open, closed as the line closes on his rejection (`#closeOnGitHub`), with his reason.
   * His close is recorded already, so a merge GitHub made before it, which the admin service could not see, cannot stop
   * it: the work item stays closed, and the line says so, as nothing will release or verify that change.
   */
  async #closeDiscarded(item: QueueItem, state: WorkItemState, reason: string): Promise<void> {
    const { workItem } = item;
    const said = reason.startsWith('Martin closed it') ? reason : `Martin closed it: ${reason}`;
    const { pull, merged } = await this.#closeOnGitHub(item, state, false, said);
    if (merged) {
      this.#o.log.error(
        { workItem, pull },
        'Martin closed a work item whose pull request had merged: its change ships with nothing to verify it',
      );
    }
    this.#o.log.info({ workItem }, 'closed what Martin’s close of the work item left open');
  }

  /**
   * Closes on GitHub what a work item closing with no change leaves open: its pull request, unless it merged, with a
   * comment giving `reason`, and its issue, as not planned. Each is safe to ask again: closing one already closed or
   * merged changes nothing, and says nothing again. A dry run's number is one GitHub never had, so a live line asks
   * nothing of it. A pull request or issue that is gone, or that the GitHub worker's guard or GitHub refused (a refusal
   * the line records), is left as it is (`left` says why, for the pull request). The pull request is read after its
   * close, so a merge before it, or while it was asked, is seen (`merged`), and then the issue is left open. Any other
   * failure is thrown.
   */
  async #closeOnGitHub(
    item: QueueItem,
    state: WorkItemState,
    mergedAlready: boolean,
    reason: string,
  ): Promise<{ pull: number | undefined; left: string | undefined; merged: boolean }> {
    const { workItem } = item;
    const real = (number: number) => this.#o.dryRun || number < DRY_RUN_NUMBERS_FROM;
    const pull =
      !mergedAlready && state.pullRequest && real(state.pullRequest.number) ? state.pullRequest.number : undefined;
    let left: string | undefined;
    if (pull !== undefined) {
      left = await this.#closePullRequest(workItem, pull, rejectedPullComment(reason, workItem));
      if (left === undefined) {
        const pr = await this.#o.github.read('pullRequest', this.#o.repo, { number: pull });
        if (pr.merged) return { pull, left, merged: true };
      }
    }
    if (item.issue) {
      await closeIssue(
        this.#o.github,
        this.#o.repo,
        { number: item.issue, reason: 'not_planned' },
        workItem,
        this.#o.log,
      );
    }
    return { pull, left, merged: false };
  }

  /**
   * Closes a work item's pull request unmerged, with a comment, through the GitHub worker. Gives back why it is left
   * open when it is gone, or the worker's guard or GitHub refused it (`ISSUE_GONE`, the same answers as for an issue):
   * asking again would not help. Any other failure is thrown, for the next pass to try again.
   */
  async #closePullRequest(workItem: string, number: number, comment: string): Promise<string | undefined> {
    try {
      await this.#o.github.act('closePullRequest', this.#o.repo, { number, comment }, { workItem });
      return undefined;
    } catch (error) {
      if (!issueGone(error)) throw error;
      this.#o.log.warn({ workItem, number, err: error }, 'the pull request cannot be closed: left open');
      return messageOf(error);
    }
  }

  /**
   * Adds a pull request to the merge queue at the head the review gate judged, through the GitHub worker, and records
   * it. GitHub takes it only at that head, so a push since is refused (409): nothing is recorded, and the next read
   * decides again. One GitHub cannot add (422, as for a conflict), or that the worker's guard or GitHub refuses (403,
   * which the worker signs and the line relays as it relays any), holds it for Martin, saying so; the line does not try
   * that head again.
   */
  async #enqueue(workItem: string, next: Extract<Next, { do: 'enqueue' }>): Promise<boolean | undefined> {
    const { number, head, rule } = next;
    this.#mergeRead.delete(workItem);
    let enqueued: Pick<ActionResult<'enqueuePullRequest'>, 'position'>;
    try {
      enqueued = await this.#o.github.act(
        'enqueuePullRequest',
        this.#o.repo,
        { number, expectedHead: head },
        { workItem },
      );
    } catch (error) {
      if (!(error instanceof GitHubWorkerError) || ![403, 409, 422].includes(error.status)) throw error;
      if (error.status === 409) {
        this.#o.log.info({ workItem, number, err: error }, 'the pull request moved before it was queued: read again');
        return false;
      }
      // Already in the queue at that head: the line added it and stopped before recording it. Record it now.
      const already = error.status === 422 ? await this.#queuedAt(number, head) : null;
      // The queue could not be read: whether it is there is not known, so nothing is recorded and the next pass asks again.
      if (already === 'unread') return false;
      if (already) {
        enqueued = already;
      } else {
        const why = error.status === 422 ? 'GitHub could not add it' : 'it was refused';
        const reason = cutTo(
          `Pull request #${number} was not added to the merge queue, as ${why}: ${error.message}`,
          300,
        );
        await this.#append(workItem, [
          holdDraft('factory', {
            stage: 'review',
            kind: 'approval',
            cause: 'merge',
            reason,
            merge: { pullRequest: number, head, why: 'refused', rule, approving: false },
          }),
        ]);
        await this.#queue.moved(workItem);
        this.#o.log.warn({ workItem, number, err: error }, 'a pull request was not added to the merge queue: it waits');
        return;
      }
    }
    const dryRun = number >= DRY_RUN_NUMBERS_FROM;
    await this.#append(workItem, [
      {
        type: 'pull-request.enqueued',
        actor: 'factory',
        summary: `The factory added PR #${number} to the merge queue, as ${rule} passed it at ${head.slice(0, 7)}${dryRun ? ', in a dry run' : ''}`,
        payload: {
          number,
          commit: head,
          rule,
          ...(enqueued.position ? { position: enqueued.position } : {}),
          ...(dryRun ? { dryRun: true as const } : {}),
        },
      },
    ]);
    await this.#queue.moved(workItem);
    this.#o.log.info({ workItem, number, head, rule }, 'added a pull request to the merge queue');
    return;
  }

  /** A pull request's place in the merge queue, while it is there at that head; null when not; `unread` when unknown. */
  async #queuedAt(number: number, head: string): Promise<{ position: number | null } | 'unread' | null> {
    try {
      const queue = await this.#o.github.read('mergeQueue', this.#o.repo, { number });
      return queue.queued && queue.head === head ? { position: queue.queued.position } : null;
    } catch (error) {
      this.#o.log.warn({ number, err: error }, 'could not read the merge queue: asks again next pass');
      return 'unread';
    }
  }

  /** How a look reaches the app's scan of a release: the GitHub worker's moves, and its comparison of two commits. */
  #scans(): NonNullable<LookOptions['scans']> {
    return {
      moves: (repo) => this.#o.github.read('moves', repo, {}),
      // Whether main's later commit has the release's: GitHub's comparison of the two.
      carries: async (repo, base, head) =>
        ['ahead', 'identical'].includes((await this.#o.github.read('commits', repo, { base, head })).status),
    };
  }

  /** Whether a work item at Verify may be looked at: never twice at once, and not before a look that could not tell. */
  #lookDue(workItem: string): boolean {
    if (this.#inFlight.has(workItem)) return false;
    return (this.#lookAgainAt.get(workItem) ?? Number.NEGATIVE_INFINITY) <= this.#o.now().getTime();
  }

  /**
   * One look at Verify, by the sense of the ticket's first signal, at the version the stable Service runs. What it
   * found is appended, unless the line stopped meanwhile: a look is read-only, and the next start looks again.
   */
  async #look(workItem: string, promoted: PayloadOf<'release.promoted'>, signal: AbortSignal): Promise<void> {
    const target = await this.#target(workItem, promoted);
    const now = this.#o.now();
    const first = await this.#firstSignal(workItem);
    let found: Look;
    try {
      found = await look(first, target, {
        scans: this.#scans(),
        ...this.#o.verify,
        now,
        dryRun: this.#o.dryRun,
        signal,
      });
    } catch (error) {
      found = { kind: 'wait', why: `the sense could not be asked: ${messageOf(error)}` };
    }
    trace.getActiveSpan()?.setAttribute(A.outcome, found.kind === 'finished' ? found.verification.outcome : found.kind);
    if (signal.aborted) return;
    // A release promoted while the sense looked: what it saw was of a version no longer stable. Look again at once.
    if (found.kind === 'finished' && !target.dryRun) {
      const stable = await this.#target(workItem, promoted);
      if (stable.version !== target.version) {
        this.#o.log.info({ workItem, looked: target.version, stable: stable.version }, 'a release came between');
        return;
      }
    }
    // Read only when something is appended: a look that cannot tell yet comes round every few minutes. A hold
    // carries the screenshots alone, so only a verification names the other work items the release carried.
    const shown = (named = false) => this.#pictures(workItem, promoted, first, named);
    switch (found.kind) {
      case 'wait': {
        // A wait for a scan whose routine listing is whole has the policy's longer limit: the next day's scan's turn.
        // Scaled from Verify's own wait as the policy's is, so a run that shortens the one shortens both.
        const waitMs = found.listing
          ? (this.#o.verifyWaitMs * RELEASE.verify.listingWaitHours) / RELEASE.verify.waitHours
          : this.#o.verifyWaitMs;
        const hours = waitMs / 3_600_000;
        if (now.getTime() - target.at.getTime() < waitMs) {
          this.#lookAgainAt.set(workItem, now.getTime() + this.#o.verifyEveryMs);
          this.#o.log.info({ workItem, version: target.version, why: found.why }, 'Verify cannot tell yet');
          return;
        }
        // A sense that still cannot tell long after the release may never: Martin judges, told why.
        const what = found.listing ? 'No scan made a whole routine listing' : 'Verify could not tell';
        const reason = cutTo(`${what} in ${hours} hours after the release: ${found.why}`, 300);
        await this.#append(workItem, [
          {
            ...holdDraft('factory', { stage: 'verify', kind: 'held', cause: 'verify', reason }),
            artifacts: (await shown()).artifacts,
          },
        ]);
        await this.#queue.moved(workItem);
        return;
      }
      case 'hold':
        // Martin judges with the pictures before him: every page on the version before and on the fix's.
        await this.#append(workItem, [
          {
            ...holdDraft('factory', {
              stage: 'verify',
              kind: 'approval',
              cause: 'verify',
              reason: cutTo(found.reason, 300),
            }),
            artifacts: (await shown()).artifacts,
          },
        ]);
        await this.#queue.moved(workItem);
        return;
      case 'finished': {
        const { pages, artifacts } = await shown(true);
        const v = { ...found.verification, pages };
        const said = v.dryRun
          ? 'by the dry run’s word'
          : v.evidence?.kind === 'scan'
            ? 'by the scan of the release'
            : `by the ${v.sense ?? 'sense'}`;
        await this.#append(workItem, [
          {
            type: 'verification.finished',
            actor: v.sense && v.sense !== 'report' && !v.dryRun ? v.sense : 'factory',
            summary: `${v.outcome === 'cleared' ? 'Cleared' : 'Persists'} on ${v.version?.slice(0, 7)}, ${said}`,
            payload: v,
            artifacts,
          },
        ]);
        this.#lookAgainAt.delete(workItem);
        await this.#queue.moved(workItem);
        this.#o.log.info({ workItem, outcome: v.outcome, sense: v.sense, version: v.version }, 'verified a release');
        if (v.outcome === 'cleared' && !v.dryRun) await this.#besideFix(workItem, first, signal);
        return;
      }
    }
  }

  /**
   * The release to verify a work item's fix on: the latest promoted since the one that carried it, which the stable
   * Service runs and which carries the fix too, or the dry run's own.
   */
  async #target(workItem: string, promoted: PayloadOf<'release.promoted'>): Promise<Target> {
    const { sql } = this.#o;
    const [own] = await sql<{ seq: string; ts: Date }[]>`
      select seq, ts from events
      where work_item = ${workItem} and type = 'release.promoted' and payload->>'release' = ${promoted.release}
      order by seq desc limit 1`;
    if (!own) throw new Error(`Work item ${workItem} has no promotion of ${promoted.release}`);
    if (promoted.dryRun) {
      return { against: promoted.previous, dryRun: true, version: promoted.version, at: new Date(own.ts) };
    }
    const latest = await this.#latestPromotion(own.seq);
    return this.#stableTarget(
      latest ?? { ...promoted, at: new Date(own.ts), seq: own.seq },
      // The version before the fix: what the release that carried it replaced.
      promoted.previous,
    );
  }

  /** The latest real promotion, on any work item or the line, at or after `from` if given: what the stable Service runs. */
  async #latestPromotion(from?: string): Promise<Promotion | undefined> {
    const [latest] = await this.#o.sql<(Omit<Promotion, 'at'> & { at: Date })[]>`
      select payload->>'version' as version, payload->>'release' as release, payload->>'previous' as previous,
             payload->>'commit' as commit,
             (payload->>'watched')::boolean is not false as watched, ts as at, seq from events
      where type = 'release.promoted' and (payload->>'dryRun')::boolean is not true
        ${from === undefined ? this.#o.sql`` : this.#o.sql`and seq >= ${from}`}
      order by seq desc limit 1`;
    return latest && { ...latest, at: new Date(latest.at) };
  }

  /**
   * A real release as a sense looks at it, with the canary's analysis of its last step, on whichever work item (or
   * the line) has it: a release found live has none. `against` is the version the look compares with.
   */
  async #stableTarget(promotion: Promotion, against: string): Promise<Target> {
    const { release, watched } = promotion;
    const [step] = watched
      ? await this.#o.sql<{ measures: PayloadOf<'canary.stepped'>['analysis']['measures'] }[]>`
          select payload->'analysis'->'measures' as measures from events
          where type = 'canary.stepped' and payload->>'release' = ${release}
          order by seq desc limit 1`
      : [];
    // The image the release runs, as its start recorded it: what a move's scan must have read.
    const [started] = await this.#o.sql<{ digest: string | null; commit: string | null }[]>`
      select payload->'image'->>'digest' as digest, payload->>'commit' as commit from events
      where type = 'release.started' and payload->>'release' = ${release}
      order by seq desc limit 1`;
    return {
      against,
      dryRun: false,
      version: promotion.version,
      at: promotion.at,
      ...(started?.digest ? { digest: started.digest } : {}),
      ...(started?.commit || promotion.commit ? { commit: (started?.commit ?? promotion.commit) as string } : {}),
      ...(watched ? { analysis: { release, against: promotion.previous, measures: step?.measures ?? [] } } : {}),
    };
  }

  /**
   * One look again at a work item's signal, by the sense of the ticket's first signal, at the version the stable
   * Service runs, which did not carry its fix (`look`, as at Verify, with no pictures). What it found is appended,
   * unless the line stopped meanwhile or a release came between. A look that cannot tell is tried again later; at the
   * end of a wait, after the policy's wait from the wait's end, it is recorded as unsure, and the work item goes on to
   * Build. As the line takes a ticket, it is recorded as unsure at once, and the ticket goes on to Plan. Beside another's verified fix (`fix`),
   * only what cleared or persists is recorded: a ticket the sense could not tell of is looked at again as it is taken.
   */
  async #recheck(
    workItem: string,
    occasion: PayloadOf<'signal.rechecked'>['for'],
    state: WorkItemState,
    signal: AbortSignal,
  ): Promise<void> {
    const now = this.#o.now();
    const first = await this.#firstSignal(workItem);
    const sense = ROUTE_SENSES.find((one) => one === first?.sense);
    const base = {
      for: occasion,
      ...(sense ? { sense } : {}),
      check: cutAt(first?.check ?? 'the ticket’s signal', 120),
    };
    const promotion = await this.#latestPromotion();
    if (!promotion) {
      if (occasion !== 'wait') return;
      const why = 'no release of the app has been recorded';
      return this.#rechecked(workItem, { ...base, outcome: 'unsure', carried: [], why });
    }
    const target = await this.#stableTarget(promotion, promotion.previous);
    let found: Look;
    try {
      // A move's look again reads the scan of the release, as Verify's look does.
      found = await look(first, target, {
        scans: this.#scans(),
        ...this.#o.verify,
        now,
        dryRun: this.#o.dryRun,
        signal,
      });
    } catch (error) {
      found = { kind: 'wait', why: `the sense could not be asked: ${messageOf(error)}` };
    }
    trace.getActiveSpan()?.setAttribute(A.outcome, found.kind === 'finished' ? found.verification.outcome : found.kind);
    if (signal.aborted) return;
    // A release promoted while the sense looked: what it saw was of a version no longer stable. Look again.
    if (found.kind === 'finished' && (await this.#latestPromotion())?.release !== promotion.release) {
      this.#o.log.info({ workItem, looked: promotion.version }, 'a release came between');
      return;
    }
    if (occasion === 'fix' && found.kind !== 'finished') return;
    const looked = {
      release: promotion.release,
      version: promotion.version,
      against: promotion.previous,
      ...(await this.#carriedSince(workItem, promotion)),
    };
    switch (found.kind) {
      case 'finished': {
        const { outcome, evidence } = found.verification;
        if (outcome === 'cleared' || outcome === 'persists') {
          // A look again keeps a sense's evidence; the scan's counts are a verification's alone.
          const kept = evidence && evidence.kind !== 'scan' ? { evidence } : {};
          return this.#rechecked(workItem, { ...base, ...looked, outcome, ...kept });
        }
        return;
      }
      case 'hold':
        return this.#rechecked(workItem, { ...base, ...looked, outcome: 'unsure', why: cutTo(found.reason, 200) });
      case 'wait': {
        // A wait goes on for no longer than the policy's after the work it waited on ended; a hold's look stops there.
        // A ticket just taken waits for no sense: it goes on to Plan at once.
        const ended = occasion === 'wait' ? await this.#waitEnded(state) : undefined;
        if (occasion !== 'take' && (ended === undefined || now.getTime() - ended < this.#o.verifyWaitMs)) {
          this.#lookAgainAt.set(workItem, now.getTime() + this.#o.verifyEveryMs);
          this.#o.log.info({ workItem, version: target.version, why: found.why }, 'a look again cannot tell yet');
          return;
        }
        const hours = this.#o.verifyWaitMs / 3_600_000;
        const said =
          occasion === 'take'
            ? cutTo(`the sense could not tell: ${found.why}`, 200)
            : cutTo(`the sense could not tell in ${hours} hours: ${found.why}`, 200);
        return this.#rechecked(workItem, { ...base, ...looked, outcome: 'unsure', why: said });
      }
    }
  }

  /**
   * As Verify clears a fix, the sense looks again at each open ticket of the same sense and symptom that the line has
   * not taken, whose signal was last seen on a version before the one it verified: a fix may clear more than its own
   * ticket, as one change can fix one defect on several pages. One that cleared closes as verified, naming the fixes
   * the releases since carried; one still seen waits to be taken, and is not looked at again for that release.
   */
  async #besideFix(workItem: string, first: FirstSignal | undefined, signal: AbortSignal): Promise<void> {
    // Just one leaves every other work item as it is.
    if (this.#only !== null || !first?.symptom || first.sense === 'report' || first.sense === 'planner') return;
    const promotion = await this.#latestPromotion();
    if (!promotion) return;
    const { sql } = this.#o;
    const rows = await sql<{ work_item: string }[]>`
      select t.work_item from events t
      cross join lateral (
        select s.payload from events s
        where s.work_item = t.work_item and s.type = 'signal.received' order by s.seq limit 1
      ) opener
      where t.type = 'ticket.opened' and not t.sample and t.work_item <> ${workItem}
        and opener.payload->>'sense' = ${first.sense} and opener.payload->>'symptom' = ${first.symptom}
        and ${lastEnd(sql, 't.work_item')} is distinct from 'work-item.closed'
        and not exists (select 1 from line l where l.work_item = t.work_item)
      order by t.seq limit ${BESIDE_A_FIX * 5}`;
    const stable = { release: promotion.release, version: promotion.version, due: true };
    let looked = 0;
    for (const { work_item: other } of rows) {
      if (signal.aborted || looked >= BESIDE_A_FIX) return;
      const before = fold((await this.#events(other)).events);
      if (!atTake(before) || !lookDue(before, stable)) continue;
      looked += 1;
      this.#beside.add(other);
      try {
        await inSpan('recheck', { [A.workItem]: other }, () => this.#recheck(other, 'fix', before, signal));
        const after = fold((await this.#events(other)).events);
        // Taken meanwhile, the line closes it on the clearance as it comes to it.
        if (!after.cleared || after.closed || (await this.#queue.get(other))) continue;
        await this.#act(untaken(other), { do: 'verified', verification: undefined, rechecked: after.cleared }, after);
        this.#o.log.info({ workItem, also: other }, 'a ticket beside a verified fix cleared too');
      } catch (error) {
        this.#o.log.warn({ workItem, other, err: error }, 'could not look again at a ticket beside a verified fix');
      } finally {
        this.#beside.delete(other);
      }
    }
  }

  /** Appends a look again, and lets the work item move on from it. */
  async #rechecked(workItem: string, payload: PayloadOf<'signal.rechecked'>): Promise<void> {
    await this.#append(workItem, [
      {
        type: 'signal.rechecked',
        actor: payload.sense && payload.sense !== 'report' ? payload.sense : 'factory',
        summary: recheckedLine(payload),
        payload,
      },
    ]);
    this.#lookAgainAt.delete(workItem);
    await this.#queue.moved(workItem);
    this.#o.log.info(
      { workItem, for: payload.for, outcome: payload.outcome, version: payload.version },
      'looked again at a signal',
    );
  }

  /** The work items a release carried, as its start recorded them, but this one, oldest first. */
  async #carriedBy(release: string, workItem: string): Promise<string[]> {
    const rows = await this.#o.sql<{ work_item: string }[]>`
      select distinct work_item, work_item::bigint as number from events
      where type = 'release.started' and payload->>'release' = ${release} and work_item is not null
        and work_item <> ${workItem}
      order by number limit 20`;
    return rows.map((row) => row.work_item);
  }

  /**
   * What a look again at `promotion` credits: the work items, but this one, carried by every real release promoted
   * since the version the ticket's signal was last seen on became the stable one, up to and with that one, oldest
   * first, each with the pull request it merged, and that version. The signal is the sense's that looks, the ticket's
   * first (`#firstSignal`): another sense's, joined to the ticket since, says nothing of what that one saw. It goes
   * by the versions, not by when triage
   * recorded the signal, which may be late: after a promotion, on the version before it. A version the line never
   * saw promoted counts from the first release that replaced it, or, with none, from the first signal on it. Its own release, if it had one, carried its fix: not another's.
   */
  async #carriedSince(
    workItem: string,
    promotion: Promotion,
  ): Promise<Pick<PayloadOf<'signal.rechecked'>, 'carried' | 'since' | 'merged'>> {
    const { sql } = this.#o;
    const [seen] = await sql<{ version: string; from: string }[]>`
      with last as (
        select payload->>'version' as version, payload->>'sense' as sense from events
        where work_item = ${workItem} and type = 'signal.received'
          and payload->>'sense' = (
            select payload->>'sense' from events
            where work_item = ${workItem} and type = 'signal.received' order by seq limit 1)
        order by seq desc limit 1
      )
      select last.version, coalesce(
        (select max(p.seq) from events p
         where p.type = 'release.promoted' and (p.payload->>'dryRun')::boolean is not true and p.seq <= ${promotion.seq}
           and (starts_with(p.payload->>'version', last.version) or starts_with(last.version, p.payload->>'version'))),
        (select min(p.seq) - 1 from events p
         where p.type = 'release.promoted' and (p.payload->>'dryRun')::boolean is not true and p.seq <= ${promotion.seq}
           and (starts_with(p.payload->>'previous', last.version) or starts_with(last.version, p.payload->>'previous'))),
        (select min(e.seq) from events e
         where e.work_item = ${workItem} and e.type = 'signal.received' and e.payload->>'version' = last.version
           and e.payload->>'sense' = last.sense)
      )::text as from
      from last`;
    const rows = await sql<{ work_item: string; pull_request: number | null }[]>`
      with releases as (
        select distinct payload->>'release' as release from events
        where type = 'release.promoted' and (payload->>'dryRun')::boolean is not true
          and seq > ${seen?.from ?? '0'} and seq <= ${promotion.seq}
      ), carried as (
        select distinct s.work_item from events s join releases r on s.payload->>'release' = r.release
        where s.type = 'release.started' and s.work_item is not null and s.work_item <> ${workItem}
      )
      select c.work_item, (
        select (m.payload->>'number')::int from events m
        where m.work_item = c.work_item and m.type = 'pull-request.merged' order by m.seq desc limit 1
      ) as pull_request
      from carried c order by c.work_item::bigint limit 20`;
    const merged = rows.flatMap((row) =>
      row.pull_request === null ? [] : [{ workItem: row.work_item, pullRequest: row.pull_request }],
    );
    return {
      carried: rows.map((row) => row.work_item),
      ...(seen ? { since: seen.version } : {}),
      ...(merged.length ? { merged } : {}),
    };
  }

  /** When the last of the work items a work item waited on closed, or undefined while one is open. */
  async #waitEnded(state: WorkItemState): Promise<number | undefined> {
    const closed = await this.#closedAt(state.waiting?.on ?? []);
    const times = Object.values(closed).map((c) => (c ? Date.parse(c.closedAt) : Number.NaN));
    return times.length && times.every((t) => !Number.isNaN(t)) ? Math.max(...times) : undefined;
  }

  /**
   * The pages pictured while the release that carried the fix ran as a canary beside the version before, with the
   * ticket's own marked, and, when `named`, each other work item's the release carried named (`pictures.ts`). A dry
   * run's release never ran, and has none.
   */
  async #pictures(
    workItem: string,
    promoted: PayloadOf<'release.promoted'>,
    first: FirstSignal | undefined,
    named: boolean,
  ) {
    const { pictures } = this.#o;
    if (!pictures || promoted.dryRun) return { pages: [], artifacts: [] };
    // The ticket's own page: where its sense last boxed its check, with the elements it boxed, and its route.
    const ownOf = async (signal: FirstSignal | undefined): Promise<Own> => {
      // A move is on no page: a dependency's ticket has no page of its own.
      const look =
        signal && signal.sense !== 'dependency' && (await pictures.lookOf(signal.sense, signal.check, signal.route));
      return {
        route: signal?.route ?? '*',
        ...(look && { path: look.path, selectors: look.elements.map((e) => e.selector) }),
      };
    };
    try {
      const taken = await pictures.of(promoted.version, promoted.previous);
      if (!taken.length) return { pages: [], artifacts: [] };
      const others = named ? await this.#othersOwn(promoted.release, workItem, ownOf) : [];
      const shown = pagesFor(taken, await ownOf(first), others);
      if (first && !shown.pages.some((p) => p.intended)) {
        this.#o.log.info({ release: promoted.release, route: first.route }, 'no page pictured is the ticket’s own');
      }
      return shown;
    } catch (error) {
      this.#o.log.warn({ release: promoted.release, err: error }, 'the release’s pictures could not be read');
      return { pages: [], artifacts: [] };
    }
  }

  /**
   * The other work items a release carried, each with its own page, to name on the pages a verification compares.
   * Only a label: one that cannot be read leaves every page unnamed, and the ticket's own pages as they are.
   */
  async #othersOwn(release: string, workItem: string, ownOf: (signal: FirstSignal | undefined) => Promise<Own>) {
    try {
      return await Promise.all(
        (await this.#carriedBy(release, workItem)).map(async (other) => ({
          workItem: other,
          own: await ownOf(await this.#firstSignal(other)),
        })),
      );
    } catch (error) {
      this.#o.log.warn({ release, err: error }, 'the other work items the release carried could not be read');
      return [];
    }
  }

  /**
   * The move a dependency's work item names, for the pin step: its newest target, from the last signal triage joined
   * to it (a target that changed since the work item opened joins as a later signal), or as it was opened when no
   * signal names one. None for any other work item. A routine update, as that signal says of it (an outdated
   * dependency, where a vulnerable one's names what the scan found), is marked so: the pin step moves it to exactly
   * its target, as the review gate makes it again (scripts/move.ts). With `upTo`, no signal after it is read: the move
   * is the one the work item's issue names (`toldUpTo`).
   */
  async #moveOf(workItem: string, upTo?: number): Promise<Step['move']> {
    type Named = { name: string; ecosystem: Ecosystem; from: string; to: string };
    const told = upTo === undefined ? this.#o.sql`` : this.#o.sql`and seq <= ${upTo}`;
    const [row] = await this.#o.sql<{ moved: Named | null; symptom: string | null; dependency: Named | null }[]>`
      select (select payload->'move' from events
               where work_item = ${workItem} and type = 'signal.received' and payload ? 'move' ${told}
               order by seq desc limit 1) as moved,
             (select payload->>'symptom' from events
               where work_item = ${workItem} and type = 'signal.received' and payload ? 'move' ${told}
               order by seq desc limit 1) as symptom,
             (select payload->'dependency' from events
               where work_item = ${workItem} and type = 'work-item.opened' order by seq limit 1) as dependency`;
    if (!row?.dependency) return undefined;
    const { ecosystem, name, from, to } = row.moved ?? row.dependency;
    return { ecosystem, name, from, to, ...(row.symptom === 'outdated-dependency' ? { routine: true } : {}) };
  }

  /**
   * How the newest scan of main made a repository's moves, for the pin step to make one the same: the time it judged
   * them, and the digest its `pins` job was given for each tag it asked (github/made.ts's `askedIn`). It is the run the
   * review gate makes the move again from (scripts/moves.ts), read through the GitHub worker as the gate reads it from
   * GitHub. None where that run wrote no moves, or the read failed: the pin step then makes the move as of now and asks
   * each registry, and the gate holds it if a release or a tag moved between the two, never passes it.
   *
   * And the days that scan's move waited (`daysFor`), which the pin step holds the move to as the gate does. None
   * where that scan lists no such move: the step then holds it a routine update's days, the longest a move that
   * crosses no major waits, and lets nothing in sooner.
   */
  async #madeAs(
    repo: string,
    sent: NonNullable<Step['move']>,
  ): Promise<{ made: Step['made']; days?: number | number[] } | undefined> {
    try {
      const moves = await this.#o.github.read('moves', repo, {});
      if (!moves.file) return undefined;
      const days = daysFor(sent, moves.moves);
      return {
        made: { at: moves.file.judged, asked: moves.made ? askedIn(moves.made) : [] },
        ...(days !== undefined ? { days } : {}),
      };
    } catch (error) {
      this.#o.log.warn({ repo, err: error }, 'could not read the scan’s moves: the pin step makes the move as of now');
      return undefined;
    }
  }

  /** The ticket's first signal: its sense, check, route and evidence, never a report's words. */
  async #firstSignal(workItem: string): Promise<FirstSignal | undefined> {
    type Row = {
      sense: SignalSource;
      check: string;
      route: string | null;
      symptom: SymptomClass | null;
      evidence: Evidence[] | null;
      move: { repository: string; name: string; ecosystem?: string; from?: string; to?: string } | null;
    };
    const read = (newest: boolean) => this.#o.sql<Row[]>`
      select payload->>'sense' as sense, payload->>'check' as check, payload->>'route' as route,
             payload->>'symptom' as symptom, payload->'evidence' as evidence, payload->'move' as move
      from events where work_item = ${workItem} and type = 'signal.received'
        ${newest ? this.#o.sql`and payload->>'sense' = 'dependency'` : this.#o.sql``}
      order by seq ${newest ? this.#o.sql`desc` : this.#o.sql``} limit 1`;
    let [row] = await read(false);
    // A dependency's is verified by the move's newest signal: triage joins a changed target or changed findings as a
    // later signal, and the pin step moved to that one. Only the dependency sense's: another sense's, joined to the
    // same ticket, names no move.
    if (row?.sense === 'dependency') [row] = await read(true);
    return (
      row && {
        sense: row.sense,
        check: row.check,
        // A dependency's names a move, on no page: Verify reads the scan of the release, not a route.
        route: row.route ?? '*',
        ...(row.symptom ? { symptom: row.symptom } : {}),
        evidence: row.evidence ?? [],
        ...(row.move
          ? {
              move: {
                repository: row.move.repository,
                name: row.move.name,
                // What a routine update's is looked for by in the scan of the release (verify.ts's `byScan`).
                ...(row.move.ecosystem ? { ecosystem: row.move.ecosystem } : {}),
                ...(row.move.from ? { from: row.move.from } : {}),
                ...(row.move.to ? { to: row.move.to } : {}),
              },
            }
          : {}),
      }
    );
  }

  /** Runs one agent's step, and does what its handback says. `since` is the last event as the step starts. */
  async #step(
    item: QueueItem,
    agent: LineAgent,
    round: number,
    state: WorkItemState,
    since: number,
    signal: AbortSignal,
  ): Promise<void> {
    const { workItem } = item;
    const definition = this.#o.agents[agent];
    // Where its calls go as it starts, which a later pass's settings do not change.
    const provider = this.#providerOf(agent);
    const bounds = boundsOn(definition, provider);
    try {
      // A cap set after this, while the step runs, ends it without a result: that is the cap's, not the step's.
      const from = await lastSeq(this.#o.sql);
      const attempt = await this.#queue.startStep(workItem);
      // Before a pull request, a step starts from main; after, from the pull request's head, and its diff is taken
      // against the pull request's base. A step that reads the change measures it from where the pull request's
      // branch left its base, as GitHub's diff does: main may have moved on since. A step that plans the change
      // starts from there, which the change's tests are judged against, and is told of the work so far.
      const { github, repo } = this.#o;
      const number = state.pullRequest?.number;
      const open = number ? await github.read('pullRequest', repo, { number }) : undefined;
      // A move's pull request whose pins are an older target's than its issue names (`behind`) is built afresh, as a
      // first round is: from main, on the pin step's move to the newest target, by a coder with no session of the rounds
      // before, whose work is not under it. Its push lands on the same pull request (`#pushAfresh`).
      const afresh = agent === 'coder' && state.behind;
      // The planner that writes the spec again for the new target plans as a first plan does, from main: Build will
      // start there, and nothing the pull request holds of the older target is the work so far.
      const anew = agent === 'planner' && state.behind && state.specBehind;
      // Merged or closed since the line last read it: the next read of GitHub records that, and nothing is built.
      if (afresh && open?.state !== 'open') return;
      const pr = afresh || anew ? undefined : open;
      const head = pr ? pr.head.sha : await github.read('head', repo, { branch: 'main' });
      const reads = pr && definition.readsChange;
      const plans = pr && definition.plansFromBase;
      const compared = reads || plans ? await github.read('comparison', repo, { base: pr.base.ref, head }) : undefined;
      const commit = plans && compared ? compared.mergeBase : head;
      const base = compared ? compared.mergeBase : (pr?.base.sha ?? commit);
      const change =
        plans && compared ? { pullRequest: pr.number, files: compared.files.map((f) => f.path) } : undefined;
      // A pull request's head is checked out as GitHub has it; a dry run's, which GitHub never had, as the real
      // commit under it with the dry run's commits made on it in the runner.
      const checkout = pr ? await github.read('checkout', repo, { sha: commit }) : { commit, commits: [] };
      // A dependency's move is the pin step's to write, before the coder's first round, and before each round that
      // builds its pull request afresh: any other round starts from the pull request's head, which has the pins.
      const sent = agent === 'coder' && !pr ? await this.#moveOf(workItem, toldUpTo(item)) : undefined;
      // Made as the scan made it, as the review gate makes it again: as of its time, with its answers, and with the
      // days its move waited.
      const scan = sent ? await this.#madeAs(repo, sent) : undefined;
      const made = scan?.made;
      const move = sent && scan?.days !== undefined ? { ...sent, days: scan.days } : sent;
      // A move whose spec asks for nothing but the move is the pin step's alone: no agent runs, and the line makes the
      // commit from its patch. The coder runs on a move only for a criterion a test shows, or when the work comes back.
      const alone = move !== undefined && state.spec !== undefined && movesAlone(state.spec);
      // A scan triage joined since the line decided on this step is the issue's to name first: the step waits for the
      // pass that writes it, so no agent is told a move its issue has not named, and the pin step writes none.
      const now = fold((await this.#events(workItem)).events);
      if (issueBehind(now, { issue: item.issue, scanSince: await this.#scanSince(item, now) })) return;
      let started: Awaited<ReturnType<typeof definition.start>>;
      try {
        const told = afresh ? { ...item, session: null } : item;
        started = await definition.start({ ...this.#context(told, round, state, commit, base), change, move });
      } catch (error) {
        if (!(error instanceof StepFailed)) throw error;
        return await this.#failed(workItem, agent, null, [], error.message);
      }
      const outcome = await this.#o.steps.run({
        ...stepFrom(
          { ...definition, maxTurns: bounds.maxTurns },
          {
            repository: repo,
            commit: checkout.commit,
            commits: checkout.commits,
            base: reads ? base : undefined,
            prompt: started.prompt,
            resume: started.resume,
            move,
            made,
          },
        ),
        workItem,
        round,
        attempt,
        deadlineSeconds: bounds.deadlineSeconds,
        signal,
        ...(alone ? { pinsOnly: true } : {}),
      });
      trace.getActiveSpan()?.setAttributes({
        [A.job]: outcome.job,
        [A.outcome]: outcome.kind === 'handed-back' ? outcome.handback.ending : outcome.kind,
      });
      if (outcome.kind === 'held') {
        // No agent ran: the move needs a file only Martin may change, and the work item waits for him, told which.
        const protectedPaths = await github.read('protectedPaths', repo, { ref: commit });
        const hold = needsHold([{ path: outcome.path, reason: outcome.reason }], protectedPaths);
        await this.#append(workItem, [holdDraft('factory', { ...hold, reason: cutTo(outcome.reason, 300) })]);
        await this.#queue.moved(workItem);
        countStep(agent, provider, 'held');
        this.#o.log.info({ workItem, agent, job: outcome.job, reason: outcome.reason }, 'the pins wait for Martin');
        return;
      }
      if (outcome.kind === 'pinned') {
        // A move main already has is done, not failed: another change made it, and nothing is left to make.
        if (!outcome.pins && move) {
          return await this.#madeAlready(item, agent, provider, outcome.job, move, commit);
        }
        this.#o.log.info({ workItem, agent, job: outcome.job }, 'the move asks for nothing but its pins: no coder');
        // The move is the whole change, as a coder says it (`{"moved": true}`): the line titles and notes it.
        const moved: Pending = {
          agent,
          round,
          job: outcome.job,
          since,
          commit,
          base,
          handback: { ending: 'finished', patch: '', note: '', turns: 0, session: null, result: { moved: true } },
          pinned: { pins: outcome.pins, alone: true },
          ...(move ? { move } : {}),
          called: [],
          begun: [],
          done: {},
          tries: 0,
          failure: null,
          retryAt: null,
        };
        await this.#queue.keep(workItem, moved);
        await this.#effects(item, state, moved);
        return;
      }
      if (outcome.kind === 'stopped') {
        countStep(agent, provider, 'stopped');
        this.#o.log.info(
          { workItem, agent, job: outcome.job },
          'a step stopped, with the line or as Martin closed its work item: nothing of it is recorded',
        );
        return;
      }
      const effort = await this.#o.settings?.effortOf(outcome.job, agent);
      const calls = await stepCalls(this.#o.sql, outcome.job, agent, bounds.maxTurns, effort);
      const called: Draft[] = calls
        ? [{ type: 'model.called', actor: agent, summary: calledLine(agent, calls), payload: calls }]
        : [];
      const unfinished =
        outcome.kind === 'failed' || outcome.handback.ending !== 'finished' || outcome.handback.error !== undefined;
      const cap = unfinished && capOn(await capsInForce(this.#o.sql, from), provider);
      if (cap) {
        await this.#append(workItem, called);
        countStep(agent, providerOfStep(called) ?? provider, 'capped');
        this.#o.log.info(
          { workItem, agent, job: outcome.job, cap: cap.reason },
          'a step ended at a cap; it runs again when the cap clears',
        );
        return;
      }
      if (outcome.kind === 'failed') return await this.#failed(workItem, agent, outcome.job, called, outcome.reason);
      const { handback } = outcome;
      // A result written before the agent ran out of turns, or failed, is not one to act on.
      if (handback.ending !== 'finished') {
        const ended = handback.ending === 'max-turns' ? 'ran out of turns' : 'failed';
        const why = handback.error ? `: ${handback.error}` : '';
        return await this.#failed(workItem, agent, outcome.job, called, `The ${agent} ${ended}${why}`, handback.ending);
      }
      const pending: Pending = {
        agent,
        round,
        job: outcome.job,
        since,
        commit,
        base,
        handback,
        ...(outcome.pins || outcome.lockfile
          ? {
              pinned: {
                ...(outcome.pins ? { pins: outcome.pins } : {}),
                ...(outcome.lockfile ? { lockfile: outcome.lockfile } : {}),
              },
            }
          : {}),
        ...(move ? { move } : {}),
        called,
        begun: [],
        done: {},
        tries: 0,
        failure: null,
        retryAt: null,
      };
      await this.#queue.keep(workItem, pending);
      await this.#effects(item, state, pending);
    } catch (error) {
      countStep(agent, provider, 'errored');
      throw error;
    } finally {
      await this.#release(workItem);
    }
  }

  /**
   * Does what a kept handback says, in GitHub and as events. A `StepFailed` counts against the step, and a
   * `StepStale` runs it again uncounted; anything else (GitHub or the store failing) keeps the handback for another
   * try, without the agent.
   */
  async #effects(item: QueueItem, state: WorkItemState, pending: Pending): Promise<void> {
    const { workItem } = item;
    const { agent } = pending;
    const provider = providerOfStep(pending.called) ?? this.#providerOf(agent);
    // The lease outlasts the writes, however long the agent took.
    await this.#queue.claim(workItem, EFFECTS_LEASE_SECONDS);
    let drafts: Draft[];
    try {
      const context = this.#effectsContext(item, state, pending);
      const started = await this.#o.agents[agent].start(context);
      drafts = await started.finish(pending.handback, context);
    } catch (error) {
      if (error instanceof StepFailed)
        return await this.#failed(workItem, agent, pending.job, pending.called, error.message);
      if (error instanceof StepStale) {
        await this.#append(workItem, pending.called);
        await this.#queue.drop(workItem);
        countStep(agent, provider, 'stale');
        this.#o.log.info({ workItem, agent, job: pending.job, reason: error.message }, 'a step is out of date: again');
        return;
      }
      const reason = messageOf(error);
      const tries = pending.tries + 1;
      if (tries >= LIMITS.effects) {
        const hold = holdDraft('factory', {
          stage: STAGE_OF[agent],
          kind: 'held',
          cause: 'failures',
          reason: cutTo(`The ${agent}'s work could not be put in GitHub ${tries} times: ${reason}`, 300),
        });
        await this.#append(workItem, [...pending.called, hold]);
        await this.#queue.moved(workItem);
        countStep(agent, provider, 'effects-failed');
        this.#o.log.warn({ workItem, agent, job: pending.job, reason }, 'a step’s effects kept failing: held');
        return;
      }
      const retryAt = new Date(this.#o.now().getTime() + retryAfterMs(tries));
      await this.#queue.effectsFailed(workItem, reason, retryAt);
      this.#o.log.warn({ workItem, agent, job: pending.job, reason, tries }, 'a step’s effects failed: trying again');
      return;
    }
    await this.#append(workItem, [...pending.called, ...drafts]);
    await this.#queue.moved(workItem);
    countStep(agent, provider, 'done');
    this.#o.log.info({ workItem, agent, job: pending.job, events: drafts.map((d) => d.type) }, 'a step is done');
  }

  /** An agent's turns and deadline, on the model its calls go to. */
  #bounds(agent: LineAgent): Bounds {
    return boundsOn(this.#o.agents[agent], this.#providerOf(agent));
  }

  /**
   * What the line is carrying, as this pass read Martin's controls and the settings in force: the work items it acts
   * on under Just one, whether agents take new work, and each stage's limit, longer where its agents run on the local
   * model.
   */
  #carrying(): Carrying {
    return {
      only: this.#only,
      newWork: this.#newWork,
      limits: limitsFor((agent) => this.#providerOf(agent), LOCAL_MODEL_PACE.deadline),
    };
  }

  /** Where an agent's calls go under the settings in force. */
  #providerOf(agent: LineAgent): Provider {
    return (this.#inForce?.providerOf ?? this.#o.providerOf)(agent);
  }

  /**
   * A move the pin step found main has already, as the second of two moves that overlap finds it once the first merged:
   * nothing is left to make, so the work item closes with no change of its own, and its issue as completed, saying so.
   * A pull request it has open, built afresh for a newer target that main has since, closes as the work item finishes
   * (`finish`), after the close is recorded.
   */
  async #madeAlready(
    item: QueueItem,
    agent: LineAgent,
    provider: Provider,
    job: string,
    move: NonNullable<Step['move']>,
    commit: string,
  ): Promise<void> {
    const { workItem } = item;
    const reason = cutTo(
      `Main already has its move, at ${commit.slice(0, 7)}: ${move.name} at ${versionsWords(move.to)}`,
      200,
    );
    if (item.issue) {
      const comment = [
        `Main already has this move, at ${commit.slice(0, 7)}: \`${move.name}\` at ${versionsWords(move.to)}. Another change made it.`,
        '',
        `The factory’s work item #${workItem} is closed with no change of its own.`,
      ].join('\n');
      // One that is gone, or that the App may not change, has nothing to close.
      await closeIssue(
        this.#o.github,
        this.#o.repo,
        { number: item.issue, reason: 'completed', comment },
        workItem,
        this.#o.log,
      );
    }
    await this.#append(workItem, [
      {
        type: 'work-item.closed',
        actor: 'factory',
        summary: 'Closed: main already has its move',
        payload: { outcome: 'no-change', reason },
      },
    ]);
    await this.#queue.moved(workItem);
    countStep(agent, provider, 'done');
    this.#o.log.info({ workItem, agent, job, commit }, 'main already has the move: closed');
  }

  /**
   * A failed attempt at a step: its calls are recorded, and it counts towards holding the work item. `counted` says
   * how it failed, for the line's count of steps: out of turns (`max-turns`), or any other way.
   */
  async #failed(
    workItem: string,
    agent: LineAgent,
    job: string | null,
    called: Draft[],
    reason: string,
    counted: Extract<StepEnding, 'failed' | 'max-turns'> = 'failed',
  ) {
    // However its agent ended, a step that counts as failed is one on its span.
    trace.getActiveSpan()?.setAttribute(A.outcome, 'failed');
    await this.#append(workItem, called);
    await this.#queue.failed(workItem, reason);
    countStep(agent, providerOfStep(called) ?? this.#providerOf(agent), counted);
    this.#o.log.warn({ workItem, agent, job, reason }, 'a step failed');
  }

  #context(item: QueueItem, round: number, state: WorkItemState, commit: string, base: string): StepContext {
    const { workItem } = item;
    return {
      workItem,
      issue: item.issue,
      round,
      state,
      commit,
      base,
      session: item.session,
      failure: item.failure,
      ticket: () => this.#toldTicket(workItem, state),
      request: () => this.#publicRequest(workItem),
      signals: () => this.#signals(workItem, toldUpTo(item)),
      scanCounts: (commit) => this.#scanCounts(workItem, commit),
      flagsTaken: () => flagsTaken(this.#o.sql, workItem),
      read: (read, args) => this.#o.github.read(read, this.#o.repo, args),
    };
  }

  #effectsContext(item: QueueItem, state: WorkItemState, pending: Pending): EffectsContext {
    const { workItem } = item;
    const { github, repo } = this.#o;
    const on = { workItem, agent: pending.agent };
    // The coder's push of a pull request built afresh, and nothing else of its step's, goes another way to GitHub.
    const afresh = pending.agent === 'coder' && state.behind ? state.pullRequest : undefined;
    const act = async <K extends ActionName>(action: K, args: ActionArgs[K]): Promise<ActionResult<K>> => {
      if (afresh && 'branch' in args && args.branch === afresh.branch) {
        // The branch is never set back to where the step started: the push below takes it straight to the new head.
        if (action === 'setBranch') return undefined as ActionResult<K>;
        if (action === 'applyPatch') {
          return (await this.#pushAfresh(afresh, args as ActionArgs['applyPatch'], on)) as ActionResult<K>;
        }
      }
      return github.act(action, repo, args, on);
    };
    return {
      ...this.#context(item, pending.round, state, pending.commit, pending.base),
      move: pending.move,
      once: async <T>(name: string, write: (again: boolean) => Promise<T>): Promise<T> => {
        // What a write gave back is kept as JSON, and given back as it was kept.
        if (Object.hasOwn(pending.done, name)) return pending.done[name] as T;
        const again = pending.begun.includes(name);
        if (!again) {
          await this.#queue.begun(workItem, name);
          pending.begun.push(name);
        }
        const result = await write(again);
        const kept = (result ?? null) as JSONValue;
        await this.#queue.done(workItem, name, kept);
        pending.done[name] = kept;
        return result;
      },
      act,
      // Its id is the same each time, and the inbox keeps the first: leaving it again does nothing.
      leaveSignal: async (key, signal) => {
        const observedAt = this.#o.now().toISOString();
        await sendSignal(this.#o.sql, { ...signal, observedAt }, signalId(workItem, key));
      },
      keepSession: (session) => this.#queue.setSession(workItem, session),
      pinned: pending.pinned ?? {},
      log: this.#o.log,
    };
  }

  /**
   * The push of a move's pull request built afresh: the step's commit, made on main as the step started from it, where
   * the pull request's branch has the rounds before. The commit is made off to the side, so the branch goes from its
   * older head straight to the new one: set back to main first, it would be level with its base, and GitHub closes a
   * pull request with nothing in it. The pull request then takes the commit's title, which names the newer target; its
   * description the coder's push has made a draft's again (`agents/coder.ts`), and the describer writes it once the
   * new head has passed its gates and review. Done again whole after
   * a failure part way: the branch off to the side starts again from main each time.
   */
  async #pushAfresh(
    pull: PayloadOf<'pull-request.pushed'>,
    patch: ActionArgs['applyPatch'],
    on: ActingFor,
  ): Promise<string> {
    const { github, repo } = this.#o;
    const aside = `${pull.branch}-afresh`;
    await github.act('setBranch', repo, { branch: aside, sha: patch.expectedHead, force: true }, on);
    const head = await github.act('applyPatch', repo, { ...patch, branch: aside }, on);
    await github.act('setBranch', repo, { branch: pull.branch, sha: head, force: true }, on);
    await github.act('deleteBranch', repo, { branch: aside }, on);
    const [title = pull.title] = patch.message.split('\n');
    await github.act('updatePullRequest', repo, { number: pull.number, title }, on);
    return head;
  }

  /**
   * Opens the ticket's issue in the app's repository, from the ticket's public view; a move's from the ticket's own
   * payload and its newest dependency signal's scan (`moveIssue`), since the issue is where its package and advisories
   * first become public. Every issue's body ends in the work item's mark (`github/issue-mark.ts`): asked again for the
   * same work item, the GitHub worker gives back the issue it opened, and opens no second.
   */
  async #openIssue(workItem: string, state: WorkItemState, signal: Signal | undefined): Promise<number> {
    const ticket = await this.#publicTicket(workItem, state);
    const own = state.ticket;
    if (own && 'ecosystem' in own.fingerprint) {
      return this.#o.github.act('openIssue', this.#o.repo, moveIssue(workItem, own, ticket, signal), { workItem });
    }
    const where =
      'class' in ticket.fingerprint
        ? `\`${ticket.fingerprint.class}\` on \`${ticket.fingerprint.route}\``
        : 'ecosystem' in ticket.fingerprint
          ? `the move of \`${ticket.fingerprint.name}\`, in ${ticket.fingerprint.ecosystem}`
          : `the words “${asText(ticket.fingerprint.text)}” on \`${ticket.fingerprint.page}\``;
    const body = [
      `The factory’s ticket #${workItem}: ${where}.`,
      '',
      `- Category: ${ticket.category}`,
      `- Severity: ${ticket.severity}`,
      ...(ticket.points && pointsAtSomething(ticket.points)
        ? [`- A visitor reported ${asText(pointWords(ticket.points))}, as the factory read the page`]
        : []),
      ...(ticket.traces.length ? [`- Traces: ${ticket.traces.map((t) => `\`${t}\``).join(', ')}`] : []),
      '',
      'The factory is working on it: its fix will come as a pull request that refers here. The issue closes when the fix is verified in production.',
      '',
      workItemMark(workItem),
    ].join('\n');
    return this.#o.github.act('openIssue', this.#o.repo, { title: ticket.title, body }, { workItem });
  }

  /**
   * Records the work item's issue, which GitHub has, as `issue.opened`: for a move, what its issue named, from the same
   * ticket and the signal its issue was written from (`disclosedMove`); with none, the package alone, which every move's
   * issue names. It is the moment of the move's disclosure in public, and recorded again each time the line writes the
   * issue again for a newer scan (`again`): what the issue names now.
   */
  async #recordIssue(
    workItem: string,
    state: WorkItemState,
    issue: number,
    signal: Signal | undefined,
    again = false,
  ): Promise<void> {
    const own = state.request ? undefined : state.ticket;
    const move = own && 'ecosystem' in own.fingerprint ? disclosedMove(own.fingerprint, signal) : undefined;
    await this.#append(workItem, [
      {
        type: 'issue.opened',
        actor: 'factory',
        summary: again
          ? `Wrote issue #${issue} in ${this.#o.repo} again, for the scan’s newer move`
          : `Opened issue #${issue} in ${this.#o.repo}`,
        payload: { repository: this.#o.repo, number: issue, ...(move && { move }) },
      },
    ]);
  }

  /**
   * Opens an improvement's issue in the app's repository, from the public views of its opening and Martin's request:
   * the title, and his words as anyone may read them.
   */
  async #openImprovementIssue(workItem: string): Promise<number> {
    const request = await this.#publicRequest(workItem);
    const quoted = request.words
      .split('\n')
      .map((line) => `> ${line}`.trimEnd())
      .join('\n');
    const body = [
      `The factory’s improvement #${workItem}. Martin asked for this improvement:`,
      '',
      quoted,
      '',
      'The factory is planning it: Martin approves its spec before any code is written, and its change comes as a pull request that refers here, behind a feature flag that stays off until he turns it on.',
      '',
      workItemMark(workItem),
    ].join('\n');
    return this.#o.github.act('openIssue', this.#o.repo, { title: request.title, body }, { workItem });
  }

  /**
   * Reads the pull request of every work item nobody is acting on, and appends what its gates and merge say that it
   * has not recorded. One with a step in hand, or a handback whose effects are not done, is left until they are: a
   * coder may have pushed its commit and not yet recorded the push, and gates read on that commit first would be
   * judged against the push before it. The lease alone does not say so: it may run out while GitHub is slow.
   */
  async #readGates(): Promise<void> {
    const { github, repo, log } = this.#o;
    let required: string[] | undefined;
    for (const item of await this.#queue.free()) {
      if (this.#inFlight.has(item.workItem) || item.effects || this.#dryRunLeft.has(item.workItem)) continue;
      try {
        const { raw } = await this.#raw(item.workItem);
        const state = fold(raw as LineEvent[]);
        // Once merged, the pull request has nothing more to say: the release carries the work item on.
        if (!state.pullRequest || state.merged) continue;
        const pr = await github.read('pullRequest', repo, { number: state.pullRequest.number });
        // Martin's answer closes it: the line's close does, its pull request with it, with his reason, so one closed is
        // the line's close, caught here after a crash. A merge is still recorded: the work item goes on from it.
        if (closesOnAnswer(state) && !pr.merged) continue;
        // A merged pull request's checks too, on its head, once GitHub names the merge commit: what they did since the
        // last read is recorded with the merge, which waits for that commit.
        const runs =
          pr.state === 'open' || pr.mergeCommit ? await github.read('checkRuns', repo, { sha: pr.head.sha }) : [];
        required ??= await github.read('requiredChecks', repo, { branch: 'main' });
        // A clearance that stands on the hold makes a close unmerged a verified one, and its issue closes completed.
        const cleared = state.hold ? state.cleared : undefined;
        // The line closes the pull request of a hold of its own itself: one closed under such a hold was its close,
        // caught here after a crash; any other is Martin's.
        const drafts = gateEvents(
          pr,
          runs,
          required,
          gateRecord(raw),
          cleared && {
            look: cleared,
            by: closesWhenCleared(state) ? 'factory' : 'martin',
          },
        );
        const verified = drafts.some((d) => d.type === 'work-item.closed' && d.payload.outcome === 'verified');
        if (cleared && verified && item.issue) {
          await closeIssue(
            github,
            repo,
            {
              number: item.issue,
              reason: 'completed',
              comment: closingComment(undefined, item.workItem, undefined, cleared),
            },
            item.workItem,
            log,
          );
        }
        // In the merge queue, the queue's word on it: taken out without a merge is recorded, and holds it for Martin.
        if (!drafts.length && state.enqueued && pr.state === 'open') {
          const out = await this.#dequeued(item.workItem, state.enqueued);
          // Out of the queue, its head's checks are the line's to judge again: what they did while it was there is
          // recorded with its leaving, before anything adds it again.
          if (out) drafts.push(out, ...gateEvents(pr, runs, required, gateRecord([...raw, out])));
        }
        if (drafts.length) await this.#append(item.workItem, drafts);
      } catch (error) {
        log.warn({ workItem: item.workItem, err: error }, 'could not read a pull request’s gates');
      }
    }
  }

  /**
   * The merge queue's taking out of a pull request the line added to it, as an event, or undefined while it is still
   * in the queue or merged. Only a removal since the line added it counts: GitHub's timeline names who added it each
   * time, and the line's is its last addition, made no earlier than a minute before the line recorded it (the store's
   * clock and GitHub's are not one).
   */
  async #dequeued(workItem: string, enqueued: PayloadOf<'pull-request.enqueued'>): Promise<Draft | undefined> {
    const queue = await this.#o.github.read('mergeQueue', this.#o.repo, { number: enqueued.number });
    if (queue.state !== 'open' || queue.queued || !queue.removed || !queue.added) return undefined;
    // A removal for a push names the new head, not the one queued: the line's addition below ties it to this enqueue.
    if (queue.removed.reason?.toLowerCase() === 'merged') return undefined;
    const [recorded] = await this.#o.sql<{ ts: Date }[]>`
      select ts from events where work_item = ${workItem} and type = 'pull-request.enqueued' order by seq desc limit 1`;
    if (recorded && Date.parse(queue.added.at) < new Date(recorded.ts).getTime() - 60_000) return undefined;
    const failed = queue.checks
      .filter((run) => finished(run) && outcomeOf(run.conclusion) === 'failure')
      .map((run) => cutAt(run.name, 80))
      .slice(0, 40);
    const reason = cutAt((queue.removed.reason ?? 'unknown').toLowerCase(), 60);
    return {
      type: 'pull-request.dequeued',
      actor: 'actions',
      summary: `The merge queue took PR #${enqueued.number} out (${reason})${failed.length ? `: ${failed[0]} failed` : ''}`,
      payload: {
        number: enqueued.number,
        commit: enqueued.commit,
        reason,
        ...(queue.removed.by ? { by: cutAt(queue.removed.by, 39) } : {}),
        ...(queue.removed.commit ? { queueCommit: queue.removed.commit } : {}),
        failed,
      },
    };
  }

  /**
   * The app's deploy pull request, once a minute: tells it what it carries, unless the line acts on one work item only,
   * and records where it stands for each held work item it carries (`deploy.ts`), that one's included, adding it to the
   * merge queue once its checks have passed when the gate passed it as an exact pin and Martin's controls allow. What it
   * carries is read once for both; a failure of one leaves the other to go on. Then whether the newest build, which no
   * pull request may carry yet, is signed, for each held work item it carries and the pull request does not.
   */
  async #deploy(): Promise<void> {
    const { github, repo, log } = this.#o;
    const target = DEPLOYS.find((t) => t.repo === repo);
    if (!target) return;
    const proposal = await github.read('deployProposal', repo, { branch: target.branch });
    // Without a commit to start from, or with one GitHub never had, there is no range to look in.
    // A failure to work out what it carries leaves the records of pull requests already known to be read.
    const carries = proposal
      ? await carried(this.#o, proposal.commit, proposal.pinned ?? undefined).catch((error: unknown) => {
          log.warn({ err: error }, 'could not work out what the deploy pull request carries');
          return undefined;
        })
      : undefined;
    if (this.#only === null && proposal && carries) {
      await this.#describeDeploy(proposal, carries).catch((error: unknown) =>
        log.warn({ err: error }, 'could not say what the deploy pull request carries'),
      );
    }
    const held: HeldForDeploy[] = [];
    for (const item of await this.#queue.free()) {
      if (item.stage !== 'held' || this.#inFlight.has(item.workItem) || this.#dryRunLeft.has(item.workItem)) continue;
      const { raw } = await this.#raw(item.workItem);
      const { hold } = fold(raw as LineEvent[]);
      if (hold?.cause === 'deploy') {
        held.push({ workItem: item.workItem, recorded: latestDeploy(raw, hold), build: latestBuild(raw, hold) });
      }
    }
    if (!held.length) return;
    await recordDeploys(
      {
        github,
        repo,
        log,
        append: (workItem, drafts) => this.#append(workItem, drafts),
        now: this.#o.now,
        // The app's deploy pull request alone may go to the merge queue by the line: the factory's are Martin's. Acting
        // on those Martin chose, the line adds it only when it carries no other, as the release watch leaves a release
        // that carries another to the whole line.
        ...(repo === APP_REPOSITORY ? { merging: this.#merging } : {}),
        mayEnqueue: this.#only === null || (carries ?? []).every((c) => this.#only?.includes(c.workItem)),
      },
      proposal,
      new Set((carries ?? []).map((c) => c.workItem)),
      held,
    );
    await this.#builds(target.branch, proposal, carries, held);
  }

  /**
   * Records whether the deploy watch's newest build is signed on each held work item it carries and the open proposal
   * does not (`recordBuilds`). Not while what the proposal carries is unknown: a work item it carries waits for its
   * pull request, not its build.
   */
  async #builds(
    branch: string,
    proposal: DeployProposal | null,
    carries: Carried[] | undefined,
    held: HeldForDeploy[],
  ): Promise<void> {
    const { github, repo, log } = this.#o;
    if (proposal && !carries) return;
    try {
      const build = await github.read('deployBuild', repo, { branch });
      const byProposal = new Set((carries ?? []).map((c) => c.workItem));
      if (!buildsToRecord(build, held, byProposal) || !build) return;
      const byBuild = await carried(this.#o, build.commit, build.pinned ?? undefined);
      if (!byBuild) return;
      await recordBuilds(
        { append: (workItem, drafts) => this.#append(workItem, drafts), log },
        build,
        new Set(byBuild.map((c) => c.workItem)),
        byProposal,
        held,
      );
    } catch (error) {
      log.warn({ err: error }, 'could not read whether the build that carries the held work items is signed');
    }
  }

  /**
   * Tells the app's open deploy pull request which work items it carries (`carried`): each whose latest fix merged
   * after the commit the app runs (the last promoted release's, else the one pinned now), up to the one the pull
   * request runs. A dry run's merge commit, which GitHub never had, is in no range. The worker leaves a body that says
   * the same as it is; the line does not ask again until the list or the pull request changes.
   */
  async #describeDeploy(proposal: DeployProposal, carries: Carried[]): Promise<void> {
    const { github, repo, log } = this.#o;
    // The latest merges by name, and the rest counted.
    const named: Carry[] = carries
      .slice(-MAX_CARRIES)
      .map((c) => ({ ...c, title: c.title ?? `Work item ${c.workItem}` }));
    const more = carries.length - named.length;
    const deploy = { number: proposal.number, commit: proposal.commit, carries: named, ...(more ? { more } : {}) };
    const said = JSON.stringify(deploy);
    if (said === this.#described) return;
    let changed: boolean;
    try {
      // It names no work item: a deploy carries many.
      changed = await github.act('describeDeploy', repo, deploy);
    } catch (error) {
      // Merged or moved on since the watch last looked: its next pass says which pull request is open.
      if ((error as { status?: number }).status === 409) {
        log.debug({ number: proposal.number, commit: proposal.commit }, 'the deploy pull request moved on: later');
        return;
      }
      throw error;
    }
    this.#described = said;
    if (changed) {
      log.info(
        { number: proposal.number, commit: proposal.commit, carries: named.map((c) => c.workItem) },
        'said what the deploy pull request carries',
      );
    }
  }

  /**
   * The ticket as an agent is told it: its public view, severity rated as there, but for a move's, whose title and
   * fingerprint come from its own payload, since the public view may withhold the package until the issue names it,
   * which it has by the time any agent runs. Both are fixed fields (the move's name and ecosystem), never an advisory's
   * words.
   */
  async #toldTicket(workItem: string, state: WorkItemState): Promise<PayloadOf<'ticket.opened'>> {
    const ticket = await this.#publicTicket(workItem, state);
    const own = state.ticket;
    return own && 'ecosystem' in own.fingerprint
      ? { ...ticket, title: own.title, fingerprint: own.fingerprint }
      : ticket;
  }

  /**
   * The ticket as its public view has it: what anyone may read, and so what may reach GitHub or an agent. Its severity
   * is the worst of its opening's and every rating's since (`ticket.rated`, public whole).
   */
  async #publicTicket(workItem: string, state: WorkItemState): Promise<PayloadOf<'ticket.opened'>> {
    const rows = await this.#o.sql<
      { type: string; public: { payload: PayloadOf<'ticket.opened'> | PayloadOf<'ticket.rated'> } }[]
    >`
      select type, public from events where work_item = ${workItem} and type in ('ticket.opened', 'ticket.rated')
      order by seq`;
    const opened = rows.find((row) => row.type === 'ticket.opened')?.public.payload as PayloadOf<'ticket.opened'>;
    if (!opened) return need(state.ticket, 'a ticket');
    const rated = rows.flatMap((row) => (row.type === 'ticket.rated' ? [row.public.payload.severity as Severity] : []));
    return { ...opened, severity: ticketSeverity(opened.severity, rated) };
  }

  /**
   * Martin's request for an improvement, as the public views of its opening and his request have it: what anyone may
   * read, and so what may reach GitHub or an agent. Only from his roles, as the queue took it.
   */
  async #publicRequest(workItem: string): Promise<Request> {
    const { sql } = this.#o;
    const [row] = await sql<{ title: string; words: string }[]>`
      select o.public->'payload'->>'title' as title, r.public->'payload'->>'words' as words
      from events r join events o on o.work_item = r.work_item and o.type = 'work-item.opened'
      where r.work_item = ${workItem} and r.type = 'improvement.requested' and ${byMartin(sql, 'r')}
        and o.payload->>'kind' = 'improvement' and ${byMartin(sql, 'o')}
      order by r.seq limit 1`;
    if (!row) throw new StepFailed('The work item has no request of Martin’s');
    return row;
  }

  /**
   * A move's dependency signal, as its own payload: the newest, or the one at `seq`, which the row names as the one its
   * issue was written from. None when there is none. A signal carrying a visitor's report is passed over, as `#signals`
   * passes it over.
   */
  async #dependencySignal(workItem: string, seq?: number): Promise<{ seq: number; signal: Signal } | undefined> {
    const [row] = await this.#o.sql<{ seq: string; payload: PayloadOf<'signal.received'> }[]>`
      select seq, payload from events
      where work_item = ${workItem} and type = 'signal.received' and payload->>'sense' = 'dependency'
        and not payload ? 'report'
        ${seq === undefined ? this.#o.sql`` : this.#o.sql`and seq = ${seq}`}
      order by seq desc limit 1`;
    if (!row) return undefined;
    const { report: _report, ...signal } = row.payload;
    return { seq: Number(row.seq), signal };
  }

  /**
   * What each sense saw, from their public views. A visitor's report is left out whole, not only its text. A
   * dependency's signal is told from its payload, which names the package and the advisories its public view may
   * withhold: by the time an agent runs, the work item's issue has named them (`#openIssue`), and every word of it is
   * a fixed field the schema bounds, never an advisory's text. Of a dependency's signals only the newest is told: triage
   * joins a changed target or changed findings as a later signal, and the move is to that one (`#moveOf`). With `upTo`,
   * the newest is the newest up to it, and none after it is told: the one the work item's issue names (`toldUpTo`).
   */
  async #signals(workItem: string, upTo?: number): Promise<Signal[]> {
    const rows = await this.#o.sql<
      { seq: string; payload: PayloadOf<'signal.received'>; public: { payload: PayloadOf<'signal.received'> } }[]
    >`
      select seq, payload, public from events
      where work_item = ${workItem} and type = 'signal.received' order by seq`;
    const told = rows
      .map((row) => ({
        seq: Number(row.seq),
        payload: row.payload.sense === 'dependency' ? row.payload : row.public.payload,
      }))
      .filter(({ payload }) => payload.sense !== 'report' && !payload.report)
      .map(({ seq, payload: { report: _report, ...signal } }) => ({ seq, signal }));
    const newest = told.findLast(
      ({ seq, signal }) => signal.sense === 'dependency' && (upTo === undefined || seq <= upTo),
    );
    return told.filter((each) => each.signal.sense !== 'dependency' || each === newest).map(({ signal }) => signal);
  }

  /** What the scan gates counted on a commit, as `gate.finished` recorded it: the last record of each check. */
  async #scanCounts(workItem: string, commit: string): Promise<GateCounts[]> {
    const rows = await this.#o.sql<{ check: string; findings: GateCounts['findings'] }[]>`
      select distinct on (payload->>'check') payload->>'check' as check, payload->'findings' as findings
      from events
      where work_item = ${workItem} and type = 'gate.finished' and payload->>'commit' = ${commit}
        and payload ? 'findings'
      order by payload->>'check', seq desc`;
    return rows.map(({ check, findings }) => ({ check, findings }));
  }

  /**
   * A work item's events, upcast, and the last of them by its place in the store: Martin's answers only from his roles,
   * and the planner's specs only as the line recorded them (or from before the store recorded who appended each), so
   * no other worker can put a spec in front of Martin's approval, or the coder. Never the record of a session's pull
   * request (`sessions.ts`), which is no news of the work item: one appended while a step's handback is kept must not
   * make that handback out of date, or the step would run again.
   */
  async #raw(workItem: string): Promise<{ raw: { type: string; payload: unknown }[]; last: number }> {
    const { sql } = this.#o;
    const rows = await sql<RawEvent[]>`
      select e.seq, e.type, e.version, e.payload from events e
      where e.work_item = ${workItem} and ${fromMartin(sql, 'e')}
        and (e.type <> 'spec.written' or e.appended_by is null or e.appended_by = ${LINE_ROLE})
        and e.type <> 'session.changed'
      order by e.seq`;
    const raw = rows.flatMap((row) => {
      const read = upcast({ ...row, seq: Number(row.seq) });
      return read.ok ? [{ type: read.event.type, payload: read.event.payload }] : [];
    });
    return { raw, last: Number(rows.at(-1)?.seq ?? 0) };
  }

  /**
   * What the line knows of a work item beside its events: its row in the queue, its spend against the cap, and for a
   * held or waiting one, or one at the point after Plan where its spec is checked, what the rest of the line says.
   */
  /**
   * Whether triage has joined a dependency signal to a move since the one its row names as the one its issue was last
   * written for (`Facts.scanSince`). Asked of the store only for a move with a signal and a recorded issue, unmerged.
   * Not for a signal the issue could not be written for (`#unwritten`): it is asked again when triage joins another.
   */
  async #scanSince(item: QueueItem, state: WorkItemState): Promise<boolean> {
    if (!state.scanned || state.merged || item.issue === null || state.issueRecorded !== item.issue) return false;
    const newest = await this.#dependencySignal(item.workItem);
    if (newest === undefined || newest.seq === this.#unwritten.get(item.workItem)) return false;
    return newest.seq !== item.issueSignal;
  }

  async #facts(item: QueueItem, events: readonly LineEvent[]): Promise<Facts> {
    const facts: Facts = { ...item };
    const limitUsd = this.#inForce?.workItemLimitUsd ?? this.#o.workItemLimitUsd;
    if (limitUsd !== null) facts.spend = { spentUsd: await workItemSpend(this.#o.sql, item.workItem), limitUsd };
    const s = fold(events);
    if (s.closed) return facts;
    facts.scanSince = await this.#scanSince(item, s);
    const waits = !s.hold && s.waiting !== undefined && !s.waiting.ended;
    // A ticket just taken, before its issue or the planner: not once a step has failed or handed back work.
    const taken = !s.spec && atTake(s) && item.issue === null && item.failures === 0 && item.effects === null;
    if ((s.hold && !WORDS_LEAVE_HELD.includes(s.hold.cause)) || waits || taken) {
      this.#promotion ??= this.#latestPromotion().catch((error: unknown) => {
        // A read that failed is read again, not kept for the pass.
        this.#promotion = undefined;
        throw error;
      });
      const promotion = await this.#promotion;
      if (promotion && taken) {
        facts.stable = { release: promotion.release, version: promotion.version, due: true };
      } else if (promotion) {
        const [started] = await this.#o.sql<{ ts: Date }[]>`
          select ts from events where work_item = ${item.workItem} and type = ${s.hold ? 'hold.started' : 'wait.started'}
          order by seq desc limit 1`;
        const from = Math.max(promotion.at.getTime(), started ? new Date(started.ts).getTime() : 0);
        const due = this.#o.now().getTime() - from < this.#o.verifyWaitMs;
        facts.stable = { release: promotion.release, version: promotion.version, due };
      }
    }
    if (waits) facts.waitedOn = await this.#closedAt(s.waiting?.on ?? []);
    // Once, before the coder's first round: not after a coder's step has failed, or handed back work not yet done.
    const started = item.failures > 0 || item.effects !== null;
    const atCheck = !s.hold && !s.merged && s.spec && !s.waiting && !s.pullRequest && !s.rebuild && !started;
    if (atCheck && s.spec) facts.overlaps = await this.#overlaps(item.workItem, s.spec.scope);
    if (s.pullRequest && !s.merged && !s.enqueued && atMerge(s, events, facts)) {
      facts.merge = await this.#mergeFacts(item.workItem, s.pullRequest.number);
    }
    return facts;
  }

  /**
   * What GitHub says now of a pull request ready to merge, with the controls in force: the review gate's verdict on its
   * head, from the review App's check alone, and whether it conflicts with main. Read at most once in `gatesEveryMs`,
   * as the gates are, and again after the line acts on it. The gate's refusal comes with the verdict only once it
   * verifies with the GitHub worker's key. Null when GitHub cannot be read: the change waits, and nothing is held for
   * want of a read.
   */
  async #mergeFacts(workItem: string, number: number): Promise<MergeFacts | null> {
    const known = await this.#mergeReadOf(workItem, number);
    if (!known) return null;
    const { at, read } = known;
    const now = this.#o.now();
    // How long ago the gates passed, as the store said when it was read, and the time since by the line's own clock.
    const gatesPassedMsAgo = read.gatesPassedMsAgo === null ? null : read.gatesPassedMsAgo + (now.getTime() - at);
    // The controls as they are this pass, never as they were when GitHub was read: Martin's change applies at once.
    return { ...read, ...this.#merging, gatesPassedMsAgo, now };
  }

  /**
   * How long ago, in milliseconds by the store's own clock, the store appended the line's latest record of its gates
   * passing on a commit of a work item, or null if it has none: neither the line's clock nor its memory times it.
   */
  async #gatesPassedAgo(workItem: string, commit: string): Promise<number | null> {
    const [row] = await this.#o.sql<{ ago: string }[]>`
      select (extract(epoch from clock_timestamp() - appended_at) * 1000)::bigint as ago from events
      where work_item = ${workItem} and type = 'gates.finished' and appended_by = ${LINE_ROLE}
        and payload->>'commit' = ${commit} and payload->>'conclusion' = 'passed'
      order by seq desc limit 1`;
    return row ? Number(row.ago) : null;
  }

  /**
   * What GitHub says, and for a pending verdict how long ago the store recorded the line's gates passing at its head,
   * cached for `gatesEveryMs` with when it was read: the part of `MergeFacts` that is not Martin's controls or the time.
   */
  async #mergeReadOf(workItem: string, number: number): Promise<{ at: number; read: MergeRead } | null> {
    const now = this.#o.now().getTime();
    const known = this.#mergeRead.get(workItem);
    if (known && known.number === number && now - known.at < this.#o.gatesEveryMs) {
      const read = await known.facts;
      return read && { at: known.at, read };
    }
    const { github, repo, log } = this.#o;
    const facts = (async (): Promise<MergeRead | null> => {
      const [verdict, mergeable] = await Promise.all([
        github.read('reviewVerdict', repo, { number }),
        github.read('mergeability', repo, { number }),
      ]);
      const pending = verdict.judged?.pending !== undefined;
      // A hold that only waits is no refusal: none is verified or recorded for it, whatever the worker sent.
      const refusal =
        verdict.refusal && !pending ? this.#gateRefusal(workItem, number, verdict.head, verdict.refusal) : undefined;
      // A pending verdict's wait is timed from the store's own time for the line's gates passing at this head.
      const gatesPassedMsAgo = pending ? await this.#gatesPassedAgo(workItem, verdict.head) : null;
      const check = verdict.check && {
        status: verdict.check.status,
        conclusion: verdict.check.conclusion,
        title: verdict.check.title,
        url: verdict.check.url,
        completedAt: verdict.check.completedAt,
      };
      return {
        head: verdict.head,
        check,
        judged: verdict.judged,
        problem: verdict.problem,
        ...(refusal ? { refusal } : {}),
        gatesPassedMsAgo,
        // What GitHub said of another head says nothing of this one.
        conflicts: mergeable.head === verdict.head ? mergeable.conflicts : null,
      };
    })().catch((error: unknown) => {
      log.warn({ workItem, err: error }, 'could not read whether a pull request may merge: it waits');
      this.#mergeRead.delete(workItem);
      return null;
    });
    this.#mergeRead.set(workItem, { at: now, number, facts });
    const read = await facts;
    return read && { at: now, read };
  }

  /**
   * The review gate's refusal of a pull request's head, as the GitHub worker signed it, ready to append, if it verifies
   * with the worker's key and is of that pull request at that head; otherwise logged, and undefined.
   */
  #gateRefusal(
    workItem: string,
    number: number,
    head: string,
    answer: unknown,
  ): PayloadOf<'action.refused'> | undefined {
    const key = this.#o.refusalKey;
    if (!key) {
      this.#o.log.warn(
        { workItem, number },
        'the review gate held a pull request, and with no key to verify it, it is not recorded',
      );
      return undefined;
    }
    const verified = verifyRefusal(key, answer);
    const of = verified.ok
      ? verified.refusal.payload.mechanism === 'review-gate' &&
        verified.refusal.repo === this.#o.repo &&
        verified.refusal.number === number &&
        verified.refusal.payload.subject?.kind === 'commit' &&
        verified.refusal.payload.subject.name === head
      : false;
    if (!verified.ok || !of) {
      this.#o.log.warn(
        { workItem, number, why: verified.ok ? 'it is not of this pull request at its head' : verified.why },
        'the review gate’s refusal does not verify: not recorded',
      );
      return undefined;
    }
    const { payload, record, signature } = verified.refusal;
    return { ...payload, record, signature };
  }

  /** For each work item, when it last closed, or null while it is open, or reopened since. */
  async #closedAt(workItems: readonly string[]): Promise<Record<string, { closedAt: string } | null>> {
    const sql = this.#o.sql;
    const rows = await sql<{ work_item: string; type: string; ts: Date }[]>`
      select distinct on (work_item) work_item, type, ts from events
      where work_item = any(${workItems as string[]}) and type in ('work-item.closed', 'work-item.reopened')
      order by work_item, seq desc`;
    const closed: Record<string, { closedAt: string } | null> = Object.fromEntries(workItems.map((w) => [w, null]));
    for (const row of rows) {
      if (row.type === 'work-item.closed') closed[row.work_item] = { closedAt: new Date(row.ts).toISOString() };
    }
    // An improvement handed over to its flag stays open, for the flag pass, while its row on the line has ended: its
    // change is released, so a wait on it is over then. Not a reopened ticket's ended row, which comes back.
    const handedOver = await sql<{ work_item: string; moved_at: Date }[]>`
      select l.work_item, l.moved_at from line l
      where l.work_item = any(${workItems as string[]}) and l.stage = 'ended'
        and ${lastEnd(sql, 'l.work_item')} is distinct from 'work-item.reopened'
        and ${askedByMartin(sql, 'l.work_item')}`;
    for (const row of handedOver) closed[row.work_item] ??= { closedAt: new Date(row.moved_at).toISOString() };
    return closed;
  }

  /**
   * The work items in flight whose latest specs share files with this scope, each with the entries of it they share:
   * every other on the line that has not ended or closed and has a spec, in any pass, but those that wait on this one,
   * directly or through others. Under Just one, only the others chosen: the rest stand still, and waiting on one would
   * never end.
   */
  async #overlaps(workItem: string, scope: readonly string[]): Promise<{ workItem: string; files: string[] }[]> {
    this.#flight ??= this.#readFlight();
    const only = this.#only;
    const acted = (other: string) => only === null || only.includes(other);
    const flight = (await this.#flight).filter((f) => acted(f.workItem));
    const waitsOn = new Map(flight.map((f) => [f.workItem, f.waitsOn.filter(acted)]));
    const reaches = (from: string, seen = new Set<string>()): boolean => {
      if (from === workItem) return true;
      if (seen.has(from)) return false;
      seen.add(from);
      return (waitsOn.get(from) ?? []).some((next) => reaches(next, seen));
    };
    return flight.flatMap((other) => {
      if (other.workItem === workItem || !other.scope || reaches(other.workItem)) return [];
      const files = scopesOverlap(scope, other.scope);
      return files.length ? [{ workItem: other.workItem, files }] : [];
    });
  }

  async #readFlight(): Promise<InFlight[]> {
    const rows = (await this.#queue.all()).filter((row) => row.stage !== 'ended' && !row.waiting);
    const folded = await Promise.all(
      rows.map(async (row) => ({ workItem: row.workItem, s: fold((await this.#events(row.workItem)).events) })),
    );
    return folded.flatMap(({ workItem, s }) =>
      s.closed
        ? []
        : [{ workItem, scope: s.lastSpec?.scope, waitsOn: s.waiting && !s.waiting.ended ? s.waiting.on : [] }],
    );
  }

  /**
   * When Martin gave one of his answers to the work item's holds, by its place among them from 0, as the line reads
   * them: only from his roles.
   */
  async #answeredAt(workItem: string, answer: number): Promise<Date | undefined> {
    const { sql } = this.#o;
    const [row] = await sql<{ ts: Date }[]>`
      select e.ts from events e
      where e.work_item = ${workItem} and e.type = 'hold.answered' and ${fromMartin(sql, 'e')}
      order by e.seq offset ${answer} limit 1`;
    return row ? new Date(row.ts) : undefined;
  }

  async #events(workItem: string): Promise<{ events: LineEvent[]; last: number }> {
    const { raw, last } = await this.#raw(workItem);
    return { events: raw as LineEvent[], last };
  }

  async #append(workItem: string, drafts: Draft[]): Promise<void> {
    if (!drafts.length) return;
    const ts = this.#o.now().toISOString();
    await this.#o.events.append(drafts.map((draft) => asEvent(workItem, draft, ts)));
    countRecorded(drafts);
  }
}

/** How a work item a look again cleared closes, by when the sense looked, as its event's summary says it. */
const CLEARED_ON_LOOK: Record<PayloadOf<'signal.rechecked'>['for'], string> = {
  release: 'Verified on a release that did not carry its fix, and closed',
  wait: 'Verified on a release that did not carry its fix, and closed',
  take: 'Verified as the line took it, on a release since its signal, and closed',
  fix: 'Verified beside another work item’s fix, and closed',
};

/** The most open tickets the sense looks at again beside one verified fix, of five times as many it reads. */
const BESIDE_A_FIX = 10;

/** A ticket the line has not taken, as closing it reads it: no row, so no issue, step or pull request. */
const untaken = (workItem: string): QueueItem => ({
  workItem,
  stage: 'plan',
  steps: 0,
  failures: 0,
  failure: null,
  issue: null,
  issueSignal: null,
  session: null,
  effects: null,
});

/** A real release's promotion, as a look reads it: the latest is what the stable Service runs. */
interface Promotion {
  release: string;
  version: string;
  /** The app's commit the release runs, as its promotion names it: none before release.promoted version 2. */
  commit?: string | null | undefined;
  previous: string;
  watched: boolean;
  at: Date;
  seq: string;
}

/** A work item in flight, as a spec after Plan is checked against it. */
interface InFlight {
  workItem: string;
  scope: string[] | undefined;
  waitsOn: string[];
}

/** The threads a review Martin accepted had answered, in a few words: "the threads of its 2 blocking findings are". */
function acceptedWords(findings: number, suggestions: number): string {
  const counted = (n: number, one: string, many: string) => (n === 1 ? `its ${one}` : `its ${n} ${many}`);
  const of = [
    findings ? counted(findings, 'blocking finding', 'blocking findings') : '',
    suggestions ? counted(suggestions, 'suggestion', 'suggestions') : '',
  ].filter(Boolean);
  const one = findings + suggestions === 1;
  return `the ${one ? 'thread' : 'threads'} of ${of.join(' and ')} ${one ? 'is' : 'are'}`;
}

/** Why a work item waits, in a line: "Waits for #1028, whose spec also changes src/example.ts". */
export function waitReason(on: readonly string[], files: readonly string[]): string {
  const who = workItemsWords(on, '').replace(/^work items? /, '');
  const what = files.length > 2 ? `${files.slice(0, 2).join(', ')} and ${files.length - 2} more` : files.join(' and ');
  return cutTo(`Waits for ${who}, whose spec${on.length > 1 ? 's also change' : ' also changes'} ${what}`, 300);
}

/**
 * What the line says on an improvement's issue as it hands it over: where its change is, and what is Martin's from
 * here. The flag is the spec's, which the planner names in every improvement's spec.
 */
export function handOverComment(workItem: string, flag: string | undefined, version: string): string {
  const behind = flag ? `behind its flag, \`${flag}\`` : 'behind its flag';
  return [
    `Released in ${version}, ${behind}, which is off: nobody sees the change yet.`,
    '',
    `Martin widens the flag a stage at a time from the factory’s console, and the factory checks each stage before the next. The factory’s improvement #${workItem} stays open while he does.`,
  ].join('\n');
}

/** A look again, in a line, as its event's summary says it. */
function recheckedLine(r: PayloadOf<'signal.rechecked'>): string {
  const on = r.version ? ` on ${r.version.slice(0, 7)}` : '';
  const by = r.sense ? `, by the ${r.sense}` : '';
  if (r.for === 'take') {
    if (r.outcome === 'cleared') return `Gone${on} as the line took it${by}`;
    if (r.outcome === 'persists') return `Still seen${on} as the line took it${by}: on to Plan`;
    return `As the line took it, the sense could not tell${on}: on to Plan`;
  }
  if (r.for === 'fix') {
    return r.outcome === 'cleared'
      ? `Cleared${on} beside a verified fix${by}`
      : `Still seen${on} beside a verified fix${by}`;
  }
  if (r.for === 'wait') {
    if (r.outcome === 'cleared') return `Its wait over, cleared${on}${by}`;
    if (r.outcome === 'persists') return `Its wait over, still seen${on}${by}: on to Build`;
    return `Its wait over, the sense could not tell${on}: on to Build`;
  }
  if (r.outcome === 'cleared') return `Cleared${on} on a release that did not carry its fix${by}`;
  if (r.outcome === 'persists') return `Still seen${on}${by}`;
  return `The sense could not tell${on}`;
}

/** The provider a step's calls went to, as its `model.called` says, if it made any. */
function providerOfStep(called: readonly Draft[]): 'anthropic' | 'bedrock' | 'local' | undefined {
  const calls = called.find((draft) => draft.type === 'model.called');
  return calls ? (calls.payload as PayloadOf<'model.called'>).provider : undefined;
}

/**
 * How the line says each pass ended (`run`): a store restarting, as patching Postgres restarts it, fails a pass or two,
 * which is a warning, not a fault, for a minute; any other failure is an error.
 */
export const linePasses = (log: Logger, now: () => Date) =>
  new PassLog(log, now, {
    away: 'a pass of the line could not reach the store: the next pass tries again',
    stillAway: 'a pass of the line failed: the store has been away for over a minute',
    failed: 'a pass of the line failed',
    back: (seconds) => `the line reached the store again, after ${seconds} s`,
  });

/** The inbox id of a signal the line leaves for a work item: the same key always gives the same id. */
export const signalId = (workItem: string, key: string) => uuidFrom(`line:${workItem}:${key}`);

/** An error's own message, for an event: its causes are for the log, where they can name the cluster's addresses. */
/** The comment on a pull request a work item leaves open as it closes with no change: the close's own reason. */
const closedWithComment = (reason: string, workItem: string) =>
  [`${reason}.`, '', `The factory’s work item #${workItem} is closed with no change of its own.`].join('\n');

const messageOf = (error: unknown) => (error as Error)?.message ?? String(error);

/** The summary of a work item closed on Martin's answer: what became of its pull request, and why if it is open. */
function closedOnAnswer(merged: boolean, pull: number | undefined, left: string | undefined): string {
  if (merged) return 'Closed after its merge, as Martin answered';
  if (pull === undefined) return 'Closed unmerged, as Martin answered';
  if (left === undefined) return `Closed with PR #${pull} unmerged, as Martin answered`;
  return cutTo(`Closed as Martin answered, but PR #${pull} could not be closed and is still open: ${left}`, 200);
}

const calledLine = (agent: LineAgent, calls: PayloadOf<'model.called'>) =>
  `${agent[0]?.toUpperCase()}${agent.slice(1)} called ${calls.model} ${count(calls.calls, 'time')}`;
