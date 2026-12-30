/**
 * The line after triage (docs/COMPONENTS/ORCHESTRATOR.md#the-line): takes tickets, and the improvements Martin asks
 * for, into Plan, and carries each work item through its agents' steps, the gates and review to its merge, and on
 * through Release and Verify (docs/COMPONENTS/RELEASE-AND-VERIFY.md). What to do next is decided from the work item's
 * events (`machine.ts`); this module does it, each larger part (a step, a look, the pull request) in a class of its own.
 *
 * `run` makes a pass (`tick`) at every append to the store, and every `WAKE_MS`. A pass starts steps and looks and
 * does not wait for them (`#inFlight`), and each work item is leased while it is acted on (`queue.ts`).
 *
 * It acts in GitHub only through the GitHub worker, and its agents reach a model only through the gateway: it holds no
 * key to either.
 */
import type { KeyObject } from 'node:crypto';
import { hostname } from 'node:os';
import { cutTo, returnWords, workItemsWords } from '@software-factory/events';
import { type EventWriter, IgnoredCommands, latestControls, lineState } from '@software-factory/store';
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import { type Controls, controlsInForce, takeSet } from '../../../../policy/line.ts';
import { release as RELEASE } from '../../../../policy/release.ts';
import { sendCounts } from '../counts.ts';
import { DRY_RUN_NUMBERS_FROM } from '../github/actions.ts';
import { failedChecks } from '../github/merging.ts';
import { spentComment } from '../github/queue-comments.ts';
import { issueGone } from '../github/worker-client.ts';
import type { PictureIndex } from '../pictures/index.ts';
import { APP_REPOSITORY } from '../repositories.ts';
import { ATTRIBUTES as A, inSpan } from '../spans.ts';
import { PassLog } from '../store-absence.ts';
import { AgentSteps, providerOfStep } from './agent-steps.ts';
import { holdDraft, LOCAL_MODEL_PACE } from './agents/agent.ts';
import { AGENTS, type Agents } from './agents/index.ts';
import { capOn, capsInForce } from './caps.ts';
import { Closing } from './closing.ts';
import type { LineContext } from './context.ts';
import { DeployPass } from './deploy-pass.ts';
import { DryRuns } from './dry-runs.ts';
import { FactsReader } from './facts.ts';
import { FlagPass } from './flags.ts';
import { asEvent } from './gates.ts';
import { openImprovementIssue, openTicketIssue, recordIssue } from './issues.ts';
import { Looks } from './looks.ts';
import { decide, type LineAgent, type Next, recordFirst, STAGE_OF } from './machine.ts';
import {
  type Carrying,
  countRecorded,
  countStep,
  limitsFor,
  observeHolds,
  observeStages,
  observeTaken,
  zeroCounts,
} from './metrics.ts';
import type { GitHubPort, LineSettings, Provider, Steps } from './ports.ts';
import { PullRequests } from './pull-requests.ts';
import {
  ACTION_LEASE_SECONDS,
  EFFECTS_LEASE_SECONDS,
  leaseFor,
  Queue,
  type QueueItem,
  type Takes,
  takesOf,
  VERIFY_LEASE_SECONDS,
} from './queue.ts';
import { Releases, type ReleaseWatchOptions } from './release.ts';
import { acceptedThreads, resolveThreads } from './review.ts';
import { recordSessions } from './sessions.ts';
import { acceptedFindings, fold, type WorkItemState } from './state.ts';
import type { FlagChecksPort, VerifyClients } from './verify.ts';
import { reopeningComment } from './verify-words.ts';
import { WorkItems } from './work-items.ts';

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

export { APP_REPOSITORY };

/** How long `run` waits between passes when no append wakes it first. */
export const WAKE_MS = 15_000;

export class Line {
  readonly #o: Required<Omit<LineOptions, 'me'>>;
  readonly #context: LineContext;
  readonly #queue: Queue;
  readonly #workItems: WorkItems;
  readonly #pullRequests: PullRequests;
  readonly #closing: Closing;
  readonly #looks: Looks;
  readonly #agentSteps: AgentSteps;
  readonly #facts: FactsReader;
  readonly #dryRuns: DryRuns;
  readonly #deploys: DeployPass;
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
  #stopped = false;
  /** Aborted when the line stops, which stops every step started before, wherever it is. */
  #halt = new AbortController();
  #gatesReadAt = Number.NEGATIVE_INFINITY;
  /** The merged work items whose volume this worker has deleted, until a step makes one again. */
  readonly #volumeGone = new Set<string>();
  #deployReadAt = Number.NEGATIVE_INFINITY;
  #releaseReadAt = Number.NEGATIVE_INFINITY;
  readonly #flags: FlagPass;
  #flagsReadAt = Number.NEGATIVE_INFINITY;
  #sessionsReadAt = Number.NEGATIVE_INFINITY;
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
    this.#workItems = new WorkItems({ sql: this.#o.sql, events: this.#o.events, now: this.#o.now });
    const { sql, github, repo, log, now, dryRun, verifyEveryMs, verifyWaitMs } = this.#o;
    const context: LineContext = { sql, github, repo, log, now, queue: this.#queue, workItems: this.#workItems };
    this.#context = context;
    // What this pass read of Martin's controls and settings, and the steps in hand now, each asked for as it is needed.
    const merging = () => this.#merging;
    const only = () => this.#only;
    const inHand = (workItem: string) => this.#inFlight.has(workItem);
    const leftAlone = (workItem: string) => inHand(workItem) || this.#dryRuns.left.has(workItem);
    const letGo = (workItem: string) => this.#release(workItem);
    this.#pullRequests = new PullRequests({
      ...context,
      gatesEveryMs: this.#o.gatesEveryMs,
      refusalKey: this.#o.refusalKey,
      merging,
      leftAlone,
    });
    this.#closing = new Closing({ ...context, pullRequests: this.#pullRequests, dryRun });
    this.#looks = new Looks({
      ...context,
      closing: this.#closing,
      clients: this.#o.verify,
      pictures: this.#o.pictures,
      dryRun,
      verifyEveryMs,
      verifyWaitMs,
      only,
    });
    this.#agentSteps = new AgentSteps({
      ...context,
      steps: this.#o.steps,
      agents: this.#o.agents,
      settings: this.#o.settings,
      providerOf: (agent) => this.#providerOf(agent),
      letGo,
    });
    this.#facts = new FactsReader({
      ...context,
      pullRequests: this.#pullRequests,
      verifyWaitMs,
      workItemLimitUsd: () => this.#inForce?.workItemLimitUsd ?? this.#o.workItemLimitUsd,
      only,
    });
    this.#dryRuns = new DryRuns({ ...context, dryRun, inHand, letGo });
    this.#deploys = new DeployPass({ ...context, merging, only, leftAlone });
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
    this.#facts.newPass();
    if (!this.#dryRuns.ended) {
      await this.#dryRuns.end();
      // Without knowing what a dry run left, the line would carry on from it.
      if (!this.#dryRuns.ended && !this.#dryRuns.left.size) return;
    }
    if (this.#o.now().getTime() - this.#gatesReadAt >= this.#o.gatesEveryMs) {
      this.#gatesReadAt = this.#o.now().getTime();
      await this.#pullRequests.readGates();
    }
    if (this.#o.now().getTime() - this.#deployReadAt >= this.#o.deployEveryMs) {
      this.#deployReadAt = this.#o.now().getTime();
      await this.#deploys
        .pass()
        .catch((error: unknown) => this.#o.log.warn({ err: error }, 'could not read the deploy pull request'));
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
      if (this.#inFlight.has(item.workItem) || this.#dryRuns.left.has(item.workItem) || ending.has(item.workItem))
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
      if (this.#dryRuns.left.has(workItem)) continue;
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
      append: (workItem, drafts) => this.#workItems.append(workItem, drafts),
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
        const reopened = fold((await this.#workItems.events(workItem)).events).reopened.at(-1);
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
      if (this.#looks.beside.has(item.workItem)) return;
      const { events, last } = await this.#workItems.events(item.workItem);
      const decided = decide(events, await this.#facts.of(item, events));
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
      const rechecking = this.#looks.beside.size > 0 || [...this.#inFlight.values()].some((s) => s.stage === 'recheck');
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
        const done = inSpan('verify', look, () => this.#looks.verify(workItem, next.release, this.#halt.signal))
          .catch((error: unknown) => {
            this.#looks.later(workItem);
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
          this.#looks.recheck(workItem, occasion, fold(events), this.#halt.signal),
        )
          .catch((error: unknown) => {
            this.#looks.later(workItem);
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
        const seconds = kept ? EFFECTS_LEASE_SECONDS : leaseFor(this.#agentSteps.bounds(next.agent).deadlineSeconds);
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
          !(await this.#queue.claim(workItem, leaseFor(this.#agentSteps.bounds(next.agent).deadlineSeconds)))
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
                this.#agentSteps.effects(claimed, state, effects).catch((error: unknown) => {
                  countStep(agent, providerOfStep(effects.called) ?? provider, 'errored');
                  throw error;
                }),
              ).finally(() => this.#release(workItem))
            : inSpan('step', { [A.workItem]: workItem, [A.agent]: agent }, () =>
                this.#agentSteps.run(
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
    const { events } = await this.#workItems.events(workItem);
    const { stage } = decide(events, await this.#facts.of(item, events));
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
        const issue = state.request
          ? await openImprovementIssue(this.#context, workItem)
          : await openTicketIssue(this.#context, workItem, state);
        // The row names the issue first, so a pass after a failure here goes on with it; one whose record failed
        // records it on the next pass, before the planner (`record-issue`). A failure before the row names it (the
        // store restarting, or the worker's answer lost) asks the GitHub worker again on the next pass, which finds the
        // issue by the work item's mark, and opens no second.
        await this.#queue.setIssue(workItem, issue);
        this.#o.log.info({ workItem, issue }, 'opened the work item’s issue');
        if (issue < DRY_RUN_NUMBERS_FROM) await recordIssue(this.#context, workItem, issue);
        return;
      }
      case 'record-issue':
        await recordIssue(this.#context, workItem, next.issue);
        return;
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
        await this.#workItems.append(workItem, [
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
        const at = await this.#workItems.answeredAt(workItem, next.answer);
        if (number === undefined || !at) throw new Error('an accepted review has no pull request, or no answer');
        const accepted = acceptedFindings(state);
        const threads = acceptedThreads(state.reviews, accepted, at, next.words);
        const resolved = await resolveThreads(threads, (batch) =>
          this.#o.github.act('resolveThreads', this.#o.repo, { number, threads: batch }, { workItem }),
        );
        const findings = accepted.blocking.length;
        const suggestions = accepted.suggestions.length;
        const what = acceptedWords(findings, suggestions);
        await this.#workItems.append(workItem, [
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
        } else await this.#workItems.append(workItem, [draft]);
        await this.#queue.moved(workItem);
        return;
      }
      case 'enqueue':
        return await this.#pullRequests.enqueue(workItem, next);
      case 'refused': {
        await this.#workItems.append(workItem, [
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
        await this.#workItems.append(workItem, [
          {
            type: 'wait.started',
            actor: 'factory',
            summary: reason,
            payload: { on: next.on, files: next.files, reason },
          },
        ]);
        // Another work item checked after this one, in this pass, must see that this one waits.
        this.#facts.waitStarted();
        await this.#queue.moved(workItem);
        this.#o.log.info({ workItem, on: next.on, files: next.files }, 'a spec that overlaps waits');
        return;
      }
      case 'close':
        return await this.#closing.rejected(item, next, state);
      case 'verified':
        await this.#closing.verified(item, next, state);
        this.#looks.forget(workItem);
        return;
      case 'finish':
        if (next.discarded !== undefined) await this.#closing.discarded(item, state, next.discarded);
        await this.#o.steps.finish(workItem);
        this.#o.log.info({ workItem }, 'the work item is over');
        return;
    }
  }

  /** Whether a work item at Verify may be looked at: never twice at once, and not before a look that could not tell. */
  #lookDue(workItem: string): boolean {
    if (this.#inFlight.has(workItem)) return false;
    return this.#looks.due(workItem);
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
