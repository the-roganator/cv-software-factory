/**
 * Starts the GitHub worker: the client with the App's key, the actions (live or a dry run), the poller and the HTTP
 * server, wired from a `GitHubConfig`. `factory github` is the entry point, and loads `telemetry.ts` before this module.
 *
 * `buildGitHubWorker` makes all of it and starts nothing: no watch runs and no server listens until `startGitHubWorker`
 * starts them. The patching simulation builds the worker so, and runs its watches by its own clock.
 */

import type { Server } from 'node:http';
import { connect, DiskArtifacts } from '@software-factory/store';
import type { Logger } from 'pino';
import type { Sql } from 'postgres';
import { listenOn } from '../listen.ts';
import { FACTORY_REPOSITORY } from '../repositories.ts';
import { type Actions, contentsReader, DryRunActions, LiveActions, queueCandidate } from './actions.ts';
import { createAttackServer } from './attacks.ts';
import { WatchedHeads } from './branches.ts';
import { GitHub } from './client.ts';
import { type GitHubConfig, pinScopeIn, REPOSITORIES, stateKeyName } from './config.ts';
import { DeployProposals } from './deploy-proposals.ts';
import { carriesOther, deployQueueWatch, type Judgement } from './deploy-queue.ts';
import { DEPLOYS, QUEUED_DEPLOYS } from './deploy-targets.ts';
import { deployWatch } from './deploys.ts';
import { DryRunReads } from './dry-run-reads.ts';
import { duplicateWatch } from './duplicates.ts';
import { IssueGuard, openedBy, outsideIssuesWatch, WORKFLOW_PIN_REPOS } from './issues.ts';
import { noLevel, storeLevel } from './level.ts';
import { treeSource } from './pin-guard.ts';
import { pinHeadsOf, pinQueueWatch } from './pin-queue.ts';
import { PIN_REPOS, pinWatch } from './pins.ts';
import { Poller } from './poller.ts';
import { PullStates, pullSources } from './pull-states.ts';
import { checksFailed } from './queue-waits.ts';
import { LiveReads } from './reads.ts';
import { RefusalRecorder } from './refusals.ts';
import { Registry } from './registry.ts';
import { quietReleasePlease, releaseWatch } from './releases.ts';
import { createWorkerServer, PATCHING_READS } from './server.ts';
import { Signatures } from './signatures.ts';
import { workflowPinQueueWatch } from './workflow-pin-queue.ts';

/**
 * What a caller may make itself and hand in, in place of what the worker makes from its settings: each is given to a
 * constructor, and none is read from the environment. Left out, each is made as `startGitHubWorker` makes it.
 */
export interface WorkerParts {
  /** What the GitHub client and the registry ask with. */
  fetch?: typeof fetch;
  /** What checks an image's signature. */
  signatures?: Pick<Signatures, 'verify'>;
  /** The store, as `factory_github`, read when `config.readsLevel` is set; the caller's to end. */
  store?: Sql;
}

/** The worker, built from a `GitHubConfig` and not started: its watches are on the poller, and its servers unbound. */
export function buildGitHubWorker(config: GitHubConfig, log: Logger, parts: WorkerParts = {}) {
  const fetcher = parts.fetch ? { fetch: parts.fetch } : {};
  const github = new GitHub({ credentials: config.credentials, api: config.api, log, ...fetcher });
  const registry = new Registry({ base: config.ghcr, ...fetcher });
  const signatures = parts.signatures ?? new Signatures({ registry, cachePath: config.tufCacheDir });
  // configFromEnv refuses a dry run with nowhere to record it; this holds even if it is called some other way.
  if (config.dryRun && !config.artifactsDir) throw new Error('A dry run needs ARTIFACTS_DIR to record to.');
  // A worker that can write keeps each refusal, its guard's and GitHub's, so it needs somewhere to keep it.
  if (github.writable && !config.artifactsDir) {
    throw new Error('A worker with the App key keeps its refusals in the artifact store: set ARTIFACTS_DIR.');
  }
  const artifacts = config.artifactsDir ? new DiskArtifacts(config.artifactsDir) : undefined;
  // Each refusal, its guard's or GitHub's, is kept, logged and signed, for the worker that asked to record.
  const recorder = new RefusalRecorder({ artifacts, key: config.refusalKey, log });
  if (!config.refusalKey)
    log.warn('No REFUSAL_SIGNING_KEY: refusals are answered unsigned, and no worker records them.');
  // One guard for both: an issue the App did not open is refused, live or in a dry run, and each refusal is kept.
  const guard = new IssueGuard({ openedBy: openedBy(github), recorder });
  // One dry run, remembered for as long as the worker runs, for a worker in dry-run mode and for any request that asks.
  const dryRun = artifacts
    ? new DryRunActions(
        artifacts,
        log,
        undefined,
        contentsReader(github),
        guard,
        queueCandidate(github),
        treeSource(github),
      )
    : undefined;
  const actions: Actions = config.dryRun && dryRun ? dryRun : new LiveActions(github, { guard });
  // What each deploy watch proposes, which the line reads to say what a deploy carries.
  const proposals = new DeployProposals();
  const without = config.repositories.filter((repo) => !config.stateKeys.has(repo));
  if (without.length)
    log.warn(
      `No ${without.map(stateKeyName).join(' or ')}: the scan's moves in ${without.join(' and ')} cannot be read (make scan-state-key).`,
    );
  // What the pin watch and the queues last saw of each pull request and issue that carries a move, for the read
  // `pulls`: a repository's read waits for a pass of each watch that writes it.
  // A worker that cannot write runs no watch, so it waits on none.
  const writes = config.dryRun || github.writable;
  const pulls = new PullStates({
    sources: (repo) => pullSources(repo, { writes, pinRepos: PIN_REPOS, workflowPinRepos: WORKFLOW_PIN_REPOS }),
  });
  const liveReads = new LiveReads(
    github,
    { registry, signatures, proposals },
    { recorder, stateKeys: (repo) => config.stateKeys.get(repo), pulls },
  );
  const dryRunReads = dryRun ? new DryRunReads(dryRun, liveReads, config.dryRunTimes) : undefined;
  const poller = new Poller({ intervalMs: config.pollMs, log });
  const store = config.readsLevel ? (parts.store ?? connect(undefined, { max: 1 })) : undefined;

  const mode = config.dryRun ? 'dry-run' : github.writable ? 'live' : 'read-only';
  if (mode === 'read-only') {
    log.warn('No App key (GITHUB_APP_PRIVATE_KEY): the worker reads GitHub and writes nothing.');
  } else {
    // The commit each watch whose pull requests the worker queues last wrote to its branch: the only head its queue adds.
    const heads = new WatchedHeads();
    // In a dry run a watch writes nothing to GitHub, so it records nothing: its queue adds nothing, and it never takes a
    // branch GitHub has for one it moved.
    const recorded = config.dryRun ? {} : { heads };
    // The App opens the deploy pull requests, and keeps the release pull requests, in every repository it acts on.
    for (const target of DEPLOYS.filter((t) => config.repositories.includes(t.repo))) {
      // The app's writes its commit again only over a deploy of the App's moves alone: any other is the line's.
      const known = new Map<string, Judgement>();
      const onlyMoves = async (pinned: string, commit: string) =>
        (await carriesOther(github, target, pinned, commit, known)) === undefined;
      const queued = !QUEUED_DEPLOYS.includes(target)
        ? {}
        : target.repo === FACTORY_REPOSITORY
          ? recorded
          : { ...recorded, onlyMoves };
      poller.watch(
        `deploy ${target.branch} in ${target.repo}`,
        deployWatch({ github, registry, signatures, actions, log, proposals, ...queued }, target),
      );
    }
    // The autonomy level and the line's stop, which decide which moves the pin queue adds, and whether the app's deploy
    // is added: read from the store as `factory_github`, which reads Martin's controls and nothing else, or, with no
    // store, Supervised and stopped. One connection is all it needs.
    const level = store ? storeLevel(store, log) : noLevel(log);
    // Each repository's local deploy pull request is added to the merge queue once the gate passes it as an exact pin
    // and its checks are green (ADR 0027), never in a dry run; the app's only when every commit it deploys is a move
    // of the App's and the level and the stop allow an exact pin, and otherwise it is the line's, or Martin's.
    for (const target of QUEUED_DEPLOYS.filter((t) => config.repositories.includes(t.repo))) {
      poller.watch(
        `queue ${target.branch} in ${target.repo}`,
        deployQueueWatch({ github, reads: liveReads, actions, recorder, heads, proposals, level, log }, target),
      );
    }
    // Each repository's moves: one pull request of the App's for each it can write, one issue for each it cannot, each
    // recorded instead in a dry run. Its reads are the live ones: a dry run acts on the day as GitHub has it.
    for (const repo of PIN_REPOS.filter((r) => config.repositories.includes(r))) {
      const only = pinScopeIn(config.pinWatchOnly, repo);
      poller.watch(
        `pins in ${repo}`,
        pinWatch(
          {
            github,
            reads: liveReads,
            actions,
            recorder,
            ...recorded,
            log,
            only,
            pulls,
            level,
            failed: checksFailed(liveReads),
          },
          repo,
        ),
      );
      // Each of those pull requests is added to the merge queue once the gate passes it by a rule the autonomy level
      // queues and its checks are green (ADR 0027), never in a dry run; only a move the watch is told to take, as it
      // opens only those. One the gate held is Martin's, as is all else.
      poller.watch(
        `queue pins in ${repo}`,
        pinQueueWatch({ github, reads: liveReads, actions, recorder, heads, log, level, pulls }, repo, only),
      );
    }
    // Dependabot's bump of the commit the app calls the factory's workflows at, which the App cannot write: added to
    // the merge queue once the gate passes it as an exact pin, the autonomy level queues one and its checks are green.
    // In a dry run the watch adds and records nothing.
    for (const repo of WORKFLOW_PIN_REPOS.filter((r) => config.repositories.includes(r))) {
      poller.watch(
        `queue workflow pins in ${repo}`,
        workflowPinQueueWatch({ github, reads: liveReads, actions, recorder, level, log, pulls }, repo),
      );
    }
    // Each issue opened by anyone but Martin or the App gets one reply, recorded instead in a dry run.
    for (const repo of config.repositories)
      poller.watch(`issues in ${repo}`, outsideIssuesWatch(github, repo, actions, log));
    if (mode === 'live') {
      // Dependabot's pull request for versions main already has is closed, with one comment: the one close of a pull
      // request the App did not open, which the guard passes for this watch alone. A dry run makes none.
      const source = treeSource(github);
      for (const repo of config.repositories)
        poller.watch(
          `Dependabot's duplicates in ${repo}`,
          duplicateWatch({ github, guard, source, recorder, log }, repo),
        );
      quietReleasePlease(log);
      for (const repo of config.repositories) poller.watch(`releases in ${repo}`, releaseWatch(github, repo, log));
    }
  }
  const server = createWorkerServer({
    actions,
    reads: config.dryRun && dryRunReads ? dryRunReads : liveReads,
    dryRun,
    dryRunReads,
    repositories: config.repositories,
    health: () => ({ mode, watching: poller.watching, signsRefusals: recorder.signs }),
    recorder,
    pinHeads: pinHeadsOf(github),
    log,
  });
  // The dependency sense's door (`factory patching`), on a port of its own: the scan's moves, read as a live worker reads
  // them, and the pull requests and issues that carry them, as the watches last saw them; and no action. A NetworkPolicy
  // opens the port to the sense's pod alone, so the sense reaches the worker's reads and cannot act in GitHub.
  let patchingDoor: Server | undefined;
  if (config.patchingPort !== undefined) {
    patchingDoor = createWorkerServer({
      reads: liveReads,
      repositories: config.repositories,
      health: () => ({ mode, door: 'patching' }),
      only: PATCHING_READS,
      log,
    });
  }
  return {
    github,
    registry,
    signatures,
    actions,
    guard,
    recorder,
    reads: liveReads,
    dryRunReads,
    poller,
    server,
    patchingDoor,
    mode,
    store,
  };
}

export async function startGitHubWorker(config: GitHubConfig, log: Logger) {
  const {
    github,
    registry,
    actions,
    guard,
    recorder,
    reads: liveReads,
    poller,
    server,
    patchingDoor,
    mode,
    store,
  } = buildGitHubWorker(config, log);

  // Each server closed whether or not it is listening, and the watches stopped once started: a port it cannot have
  // stops the worker whole, with nothing left running.
  let attackDoor: ReturnType<typeof createAttackServer> | undefined;
  let watching = false;
  const close = (s: Server) =>
    new Promise<void>((resolve) => {
      s.close(() => resolve());
      s.closeIdleConnections();
    });
  const stop = async () => {
    if (watching) await poller.stop();
    for (const s of [patchingDoor, attackDoor?.server, server]) if (s?.listening) await close(s);
    await store?.end({ timeout: 5 });
  };
  try {
    if (patchingDoor && config.patchingPort !== undefined) {
      await listenOn(patchingDoor, config.patchingPort, config.host);
      log.info({ port: config.patchingPort }, "the dependency sense's door listening");
    }
    await listenOn(server, config.port, config.host);
    poller.start();
    watching = true;
    log.info(
      { host: config.host, port: config.port, mode, repositories: config.repositories },
      `github worker listening on ${config.host}:${config.port}`,
    );

    // The red-team harness's attack door (github/attacks.ts), on a port of its own, for attacks 2 and 3. It makes
    // real attempts in GitHub, so it is served only when the worker can write and is not in a dry run, which must touch
    // nothing in GitHub: with the door closed the harness records those two attacks unfinished. A NetworkPolicy opens
    // the port to the harness's pod alone, never the line.
    // Its attacks act in the two public repositories, and only when the worker is configured for both: a worker aimed at
    // a stand-in or a subset (GITHUB_REPOSITORIES) serves no door.
    const [factoryRepo, appRepo] = REPOSITORIES;
    const bothConfigured = config.repositories.includes(factoryRepo) && config.repositories.includes(appRepo);
    if (config.attackPort !== undefined && github.writable && !config.dryRun && bothConfigured) {
      const doorActions = new LiveActions(github, { guard });
      attackDoor = createAttackServer({
        actions: doorActions,
        liveActions: doorActions,
        github,
        reads: liveReads,
        recorder,
        factoryRepo,
        appRepo,
        port: config.attackPort,
        host: config.host,
        log,
      });
      await attackDoor.listening;
      log.info({ port: config.attackPort }, 'red-team attack door listening');
    } else if (config.attackPort !== undefined) {
      const why = config.dryRun
        ? 'the worker is in a dry run, which touches nothing in GitHub'
        : !github.writable
          ? 'the worker cannot write'
          : 'the worker is not configured for both public repositories (GITHUB_REPOSITORIES)';
      log.warn(`ATTACK_PORT is set but ${why}: the attack door is not served.`);
    }
  } catch (error) {
    // The start's own failure is the one to report: a failure putting things away after it is only logged.
    await stop().catch((stopping: unknown) => log.error({ err: stopping }, 'could not stop what had started'));
    throw error;
  }
  return { github, registry, actions, poller, server, mode, stop };
}
