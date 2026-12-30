/**
 * `factory line`: the line (docs/COMPONENTS/ORCHESTRATOR.md), and Martin's commands to it from his own command line.
 * Its settings are docs/COMPONENTS/FACTORY-COMMAND.md#settings.
 *
 *     factory line serve
 *     factory line (stop | start) [--reason <why>]
 *     factory line take (every | next <how many> | one <work item> | drop <work item>)
 *     factory line new-work (on | off)
 *     factory line close <work item> [--reason <why>]
 *     factory line bench [<agent> [<fixture>]] [--commit <sha>]
 *     factory line soak-check [--since <time>] [--no-spend] [--json]
 */
import { parseArgs } from 'node:util';
import { type NewEvent, VERSIONS } from '@software-factory/events';
import { connect, DiskArtifacts, EventWriter, latestControls, lineState, lockAppends } from '@software-factory/store';
import { CLOSE_REASON_CHARS } from '../admin/close.ts';
import type { Change } from '../admin/line.ts';
import { rolloutRefOf } from '../release/rollout-ref.ts';

export const USAGE = `  factory line stop [--reason <why>]
  factory line start [--reason <why>]
  factory line take (every | next <how many> | one <work item> | drop <work item>)
  factory line new-work (on | off)
  factory line close <work item> [--reason <why>]
  factory line serve
  factory line bench [<agent> [<fixture>]] [--commit <sha>]
  factory line soak-check [--since <time>] [--no-spend] [--json]`;

export async function run(args: string[]): Promise<number> {
  if (args[0] === 'bench') return bench(args.slice(1));
  if (args[0] === 'soak-check') return soakCheck(args.slice(1));
  if (args[0] === 'take') return setTake(args.slice(1));
  if (args[0] === 'new-work') return setNewWork(args.slice(1));
  if (args[0] === 'close') return close(args.slice(1));
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: {
      reason: { type: 'string' },
    },
  });
  const [command] = positionals;
  if (command === 'serve') return serve();
  if (command !== 'stop' && command !== 'start') {
    console.log(`Usage:\n${USAGE}`);
    return 2;
  }
  const { DATABASE_URL } = process.env;
  // `make` gives it Martin's own role, `factory_operator`: the workers heed a stop or a start from none but his roles.
  const sql = connect(DATABASE_URL);
  // Line events carry no artifacts, so the writer never looks in the artifact store.
  const writer = new EventWriter(sql, { kind: 'real', artifacts: new DiskArtifacts('/nonexistent') });
  const event = (type: 'line.stopped' | 'line.started', summary: string, payload: object) =>
    ({
      id: crypto.randomUUID(),
      ts: new Date().toISOString(),
      work_item: null,
      type,
      version: VERSIONS[type],
      actor: 'martin',
      summary,
      payload,
      artifacts: [],
    }) as NewEvent;
  try {
    if (command === 'stop') {
      const reason = values.reason?.trim() || 'Martin stopped the line';
      // Read and appended under the lock every append takes, so a start that commits meanwhile is either seen, and
      // stopped, or not yet there, and nothing to stop.
      const stopped = await sql.begin(async (tx) => {
        await lockAppends(tx);
        // As the console's Stop refuses it: a new store's line takes nothing until Martin first starts it.
        if ((await lineState(tx)) === 'not-started') return false;
        await writer.appendWithin(tx, event('line.stopped', `The line stopped: ${reason}`, { reason }));
        return true;
      });
      console.log(
        stopped
          ? 'The line is stopped. Workers finish what they hold and take nothing new.'
          : 'The line has not started: there is nothing to stop. Workers take nothing until it starts.',
      );
    } else {
      const reason = values.reason?.trim();
      await writer.append(event('line.started', 'The line started', reason ? { reason } : {}));
      console.log('The line is running. Workers take what waited in the inbox.');
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  } finally {
    await sql.end();
  }
}

/** A change of what the line takes. */
type TakeAsked = Extract<Change, { take: unknown }>;

/** What `take` asks for, as the console's Controls send it. */
export function takeAsked(args: string[]): TakeAsked | undefined {
  const [kind, value, ...rest] = args;
  if (rest.length) return undefined;
  if (kind === 'every' && value === undefined) return { take: { kind: 'every' } };
  if (kind === 'next' && value !== undefined && /^\d{1,3}$/.test(value)) {
    return { take: { kind: 'next-few', count: Number(value) } };
  }
  if (kind === 'one' && value !== undefined && /^#?\d{1,12}$/.test(value)) {
    return { take: { kind: 'just-one', add: value.replace(/^#/, '') } };
  }
  if (kind === 'drop' && value !== undefined && /^#?\d{1,12}$/.test(value)) {
    return { take: { kind: 'just-one', remove: value.replace(/^#/, '') } };
  }
  return undefined;
}

/** Sets what the line takes, as Martin's change of its controls, keeping every other control as it stands. */
async function setTake(args: string[]): Promise<number> {
  const asked = takeAsked(args);
  if (!asked) {
    console.log(`Usage:\n  factory line take (every | next <how many> | one <work item> | drop <work item>)`);
    return 2;
  }
  return changeControl(asked, 'The line takes that already: nothing changed.');
}

/** What `new-work` asks for, as the console's switch sends it. */
export function newWorkAsked(args: string[]): Extract<Change, { newWork: unknown }> | undefined {
  const [value, ...rest] = args;
  if (rest.length || (value !== 'on' && value !== 'off')) return undefined;
  return { newWork: value === 'on' };
}

/** Turns the switch for new work on or off, as Martin's change of the line's controls, keeping every other control. */
async function setNewWork(args: string[]): Promise<number> {
  const asked = newWorkAsked(args);
  if (!asked) {
    console.log(`Usage:\n  factory line new-work (on | off)`);
    return 2;
  }
  return changeControl(
    asked,
    asked.newWork
      ? 'Agents take new work already: nothing changed.'
      : 'Agents take no new work already: nothing changed.',
  );
}

/** Makes one change of the line's controls as Martin's, through the console's check, or says it was so already. */
async function changeControl(asked: Change, already: string): Promise<number> {
  const { changedEvent, changeSummary, decideChange } = await import('../admin/line.ts');
  const { appendMartins, Refused } = await import('../admin/store.ts');
  const sql = connect(process.env.DATABASE_URL);
  try {
    const { change } = await sql.begin(async (tx) => {
      const decided = await decideChange(tx, asked);
      if (decided.change) await appendMartins(sql, tx, [changedEvent(decided.controls, decided.change)]);
      return decided;
    });
    console.log(change ? `${changeSummary(change)}.` : already);
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return error instanceof Refused ? 2 : 1;
  } finally {
    await sql.end();
  }
}

/** The work item `close` names and the reason, if given, or none: an unknown option, or a reason too long, is none. */
export function closeAsked(args: string[]): { workItem: string; reason: string | undefined } | undefined {
  let parsed: ReturnType<typeof parseArgs<{ allowPositionals: true; options: { reason: { type: 'string' } } }>>;
  try {
    parsed = parseArgs({ args, allowPositionals: true, options: { reason: { type: 'string' } } });
  } catch {
    return undefined;
  }
  const [given, ...rest] = parsed.positionals;
  if (!given || rest.length || !/^#?\d{1,12}$/.test(given)) return undefined;
  const reason = parsed.values.reason?.trim() || undefined;
  return (reason?.length ?? 0) <= CLOSE_REASON_CHARS ? { workItem: given.replace(/^#/, ''), reason } : undefined;
}

/**
 * Closes a work item as Martin's discard, with his reason or none, taken by the line or not, or refuses having changed
 * nothing: as the console's Close does (`admin/close.ts`), whose rules it shares.
 */
async function close(args: string[]): Promise<number> {
  const asked = closeAsked(args);
  if (!asked) {
    console.log(
      `Usage:\n  factory line close <work item> [--reason <why>]   (the reason at most ${CLOSE_REASON_CHARS} characters)`,
    );
    return 2;
  }
  const { workItem, reason } = asked;
  const { appendMartins, Refused } = await import('../admin/store.ts');
  const { decideClose } = await import('../admin/close.ts');
  const { controlsInForce } = await import('../../../../policy/line.ts');
  const sql = connect(process.env.DATABASE_URL);
  try {
    const refused = await sql.begin(async (tx) => {
      await lockAppends(tx);
      try {
        await appendMartins(sql, tx, [await decideClose(tx, workItem, reason, 'command line')]);
        return null;
      } catch (error) {
        if (error instanceof Refused) return error.message;
        throw error;
      }
    });
    if (refused) {
      console.error(refused);
      return 2;
    }
    console.log(
      `#${workItem} is closed${reason ? `: ${reason}` : ''}. The line closes its pull request and issue, if it has them.`,
    );
    const take = controlsInForce(await latestControls(sql)).take;
    if (take.kind === 'just-one' && take.workItems.includes(workItem)) {
      const { openWork } = await import('../admin/line.ts');
      let others = 0;
      for (const item of take.workItems) if (item !== workItem && (await openWork(sql, item))) others++;
      if (!others) {
        console.log(
          `Just one has nothing open chosen but #${workItem}, so the line takes nothing new: make take-the-line ONLY=<another>, or EVERY=1.`,
        );
      }
    }
    return 0;
  } catch (error) {
    console.error(error instanceof Error ? error.message : error);
    return 1;
  } finally {
    await sql.end();
  }
}

const MODES = ['off', 'dry-run', 'live'] as const;

async function serve(): Promise<number> {
  const { RUNNER_IMAGE, DATABASE_URL } = process.env;
  if (!RUNNER_IMAGE) {
    console.error('Set RUNNER_IMAGE to the factory-runner image, by digest.');
    return 2;
  }
  // The setting that lets the line act fails closed: anything but one of its values stops it starting.
  const mode = (process.env.LINE_MODE || 'off').trim() as (typeof MODES)[number];
  if (!MODES.includes(mode)) {
    console.error(`LINE_MODE is ${JSON.stringify(process.env.LINE_MODE)}; it must be one of ${MODES.join(', ')}.`);
    return 2;
  }
  // The Rollout to watch, or none: a name of another shape stops it starting, rather than the line watching nothing.
  const rolloutSetting = (process.env.RELEASE_ROLLOUT ?? '').trim();
  const rollout = rolloutRefOf(rolloutSetting);
  if (rollout === undefined) {
    console.error(`RELEASE_ROLLOUT is ${JSON.stringify(rolloutSetting)}; it must be <namespace>/<name>, or unset.`);
    return 2;
  }
  // The flags the admin service stages, compared with Martin's moves, or none: a name of another shape stops it starting.
  const flagsSetting = (process.env.FEATURE_FLAGS ?? '').trim();
  const flags = rolloutRefOf(flagsSetting);
  if (flags === undefined) {
    console.error(`FEATURE_FLAGS is ${JSON.stringify(flagsSetting)}; it must be <namespace>/<name>, or unset.`);
    return 2;
  }
  // Without Prometheus every step would be recorded without its figures, and every rollback without its series.
  if (rollout && !(process.env.PROMETHEUS_URL ?? '').trim()) {
    console.error('RELEASE_ROLLOUT is set, and PROMETHEUS_URL is not: set it to where the line reads the figures.');
    return 2;
  }
  const releaseSeconds = Number((process.env.LINE_DRY_RUN_RELEASE_SECONDS ?? '').trim() || 60);
  if (!Number.isInteger(releaseSeconds) || releaseSeconds < 0) {
    console.error('LINE_DRY_RUN_RELEASE_SECONDS must be a whole number of seconds, or unset.');
    return 2;
  }
  // The work item's cap the gateway keeps, from the same profile and Martin's settings within it, so the line holds a
  // work item that reached it.
  const { PROFILES } = await import('../../../../policy/spend.ts');
  const profile = (process.env.FACTORY_PROFILE || 'local').trim() as (typeof PROFILES)[number];
  if (!PROFILES.includes(profile)) {
    console.error(`FACTORY_PROFILE is ${JSON.stringify(profile)}; it must be one of ${PROFILES.join(', ')}.`);
    return 2;
  }
  // Where the gateway sends each agent's calls, from the same settings: Martin's within policy, or every agent to the
  // local model under ALL_LOCAL, as the gateway's. The line only reads them.
  const { MODELS } = await import('../../../../policy/models.ts');
  const { inForce } = await import('../../../../policy/settings.ts');
  const allLocal = process.env.ALL_LOCAL === 'true';
  if (allLocal && !MODELS[profile].local) {
    console.error(`ALL_LOCAL sends every agent to the local model, and the ${profile} profile has none.`);
    return 2;
  }
  const { shutdownTelemetry } = await import('../telemetry.ts');
  const { log } = await import('../log.ts');
  const { kubeFrom } = await import('../runners/kube.ts');
  const { Runners } = await import('../runners/steps.ts');
  const { telemetryFrom } = await import('../clients/env.ts');
  const { lineServers } = await import('../runners/serve.ts');
  const { listenOn } = await import('../listen.ts');
  const { GitHubWorker } = await import('../github/worker-client.ts');
  const sql = connect(DATABASE_URL);
  const env = process.env;
  const kube = kubeFrom(env);
  const { SettingsReader } = await import('../settings.ts');
  const { lineSettings, providerUnder } = await import('../line/settings.ts');
  const defaults = inForce(profile);
  const { StepLogs } = await import('../runners/logs.ts');
  const artifactsDir = env.ARTIFACTS_DIR?.trim();
  if (!artifactsDir) log.warn('ARTIFACTS_DIR is unset: no step’s pod logs are kept');
  const stepLogs = artifactsDir ? new StepLogs(sql, new DiskArtifacts(artifactsDir)) : undefined;
  const runners = new Runners({
    sql,
    kube,
    image: RUNNER_IMAGE,
    gatewayUrl: env.RUNNER_GATEWAY_URL ?? 'http://gateway.factory.svc:8080',
    handbackUrl: env.RUNNER_HANDBACK_URL ?? 'http://line.factory.svc:8081/v1/handback',
    log,
    ...(stepLogs ? { logs: stepLogs } : {}),
  });
  // What the GitHub worker refuses the line, relayed, and what admission control refuses in the guarded namespaces,
  // recorded as action.refused (line/refusals.ts). The worker's public key, from the ConfigMap refusal-key: without it,
  // nothing the worker refuses is relayed.
  const { LineRefusals, AdmissionReader } = await import('../line/refusals.ts');
  const { verifyingKey } = await import('../signed-refusals.ts');
  const refusalKey = env.REFUSAL_PUBLIC_KEY?.trim() ? verifyingKey(env.REFUSAL_PUBLIC_KEY) : undefined;
  if (!refusalKey) log.warn('No REFUSAL_PUBLIC_KEY: what the GitHub worker refuses is not recorded');
  // The line's only artifacts are the pictures the probes worker took, which its index vouches for.
  const { IndexedArtifacts, PictureIndex } = await import('../pictures/index.ts');
  const events = new EventWriter(sql, { kind: 'real', artifacts: new IndexedArtifacts(sql) });
  const refusals = new LineRefusals({ events, log, key: refusalKey });
  refusals.start();
  // The step API's smoke run asks the GitHub worker for a dry run, whatever LINE_MODE is.
  const github = new GitHubWorker(env.GITHUB_WORKER_URL ?? 'http://github:8080', {
    dryRun: true,
    onRefusal: refusals.relay,
  });
  const { api, handback } = lineServers({ runners, github, log, ...(stepLogs ? { logs: stepLogs } : {}) });
  const port = Number(env.PORT ?? 8080);
  const handbackPort = Number(env.HANDBACK_PORT ?? 8081);
  // The step API on loopback only: a port-forward reaches it, and no pod can. Agent pods call the handback.
  await listenOn(api, port, '127.0.0.1');
  await listenOn(handback, handbackPort);
  log.info(
    { port, handbackPort, mode, rollout: rolloutSetting || null },
    `line listening on :${port}, the handback on :${handbackPort}`,
  );

  // Off, the line takes no work, but still stops what the step API started when the line stops.
  const { Line } = await import('../line/worker.ts');
  const { ProbesClient } = await import('../line/verify.ts');
  // A spend hold is appended by the same writer, under the lock a save of the settings takes too.
  const settings = lineSettings(new SettingsReader(sql, profile, { freshMs: 0 }), allLocal, { sql, events });
  // Verify's probes: a ticket's check run again, and each improvement's flag checked at its stage.
  const probes = env.PROBES_URL?.trim() ? new ProbesClient(env.PROBES_URL.trim()) : null;
  const line = new Line({
    sql,
    events,
    pictures: new PictureIndex(sql),
    steps: runners,
    github: new GitHubWorker(env.GITHUB_WORKER_URL ?? 'http://github:8080', {
      dryRun: mode !== 'live',
      onRefusal: refusals.relay,
    }),
    log,
    takesWork: mode !== 'off',
    workItemLimitUsd: defaults.caps.workItemUsd,
    providerOf: providerUnder(defaults, allLocal),
    settings,
    release: rollout
      ? {
          kube,
          rollout,
          prometheus: telemetryFrom(env).prometheus,
        }
      : null,
    dryRun: mode === 'dry-run',
    dryRunReleaseMs: releaseSeconds * 1000,
    verify: {
      probes,
      prometheus: env.PROMETHEUS_URL?.trim() ? telemetryFrom(env).prometheus : null,
      loki: env.LOKI_URL?.trim() ? telemetryFrom(env).loki : null,
      tempo: env.TEMPO_URL?.trim() ? telemetryFrom(env).tempo : null,
    },
    flagChecks: probes,
    // The review gate's refusal of its pull request, which the GitHub worker signs, verified with the same key.
    refusalKey: refusalKey ?? null,
  });
  // Martin's security events and the holds waiting for him, from the store, whatever LINE_MODE is: the alerts that page
  // him read them (line/security.ts). Its judgement of each red-team attack verifies a relayed refusal with the GitHub
  // worker's key, against the record that worker kept in the artifact store (line/attacks.ts).
  const { observeSecurity } = await import('../line/security.ts');
  const unobserveSecurity = observeSecurity(sql, log, {
    key: refusalKey,
    artifacts: artifactsDir ? new DiskArtifacts(artifactsDir) : undefined,
  });
  // And whether every change the admin service makes is named by an event (line/admin-actions.ts).
  const { observeAdminActions } = await import('../line/admin-actions.ts');
  const unobserveAdminActions = observeAdminActions({ sql, kube, flags, rollout }, log);
  // Any lease held past its expiry, whatever LINE_MODE is: a lease a dead pod left is paged on a line that is off too.
  const { observeLeases } = await import('../line/metrics.ts');
  const unobserveLeases = observeLeases(sql);
  // Whether alerts reach his phone, as the line reads it: `PhoneOff` mutes them only while this and the admin
  // service's both say off (line/phone.ts).
  const { observePhone } = await import('../line/phone.ts');
  const unobservePhone = observePhone(sql, profile, log);
  // Whether auto-rollback is on, as the line reads it: the canary's analysis pauses a bad canary for Martin only while
  // this and the admin service's both say off (line/auto-rollback.ts).
  const { observeAutoRollback } = await import('../line/auto-rollback.ts');
  const unobserveAutoRollback = observeAutoRollback(sql, log);
  const abort = new AbortController();
  const working = line.run(abort.signal);
  // Admission control's denials, from the cluster's Events, whatever LINE_MODE is (line/refusals.ts).
  const admission = new AdmissionReader({ kube, sql, refusals, log }).run(abort.signal);
  await new Promise<void>((resolve) => {
    for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, () => resolve());
  });
  abort.abort();
  await Promise.all([working, admission]);
  unobserveSecurity();
  unobserveAdminActions();
  unobserveLeases();
  unobservePhone();
  unobserveAutoRollback();
  await Promise.all([new Promise((r) => api.close(r)), new Promise((r) => handback.close(r))]);
  // Once nothing more can be relayed: what is still folded is appended now.
  await refusals.stop();
  await Promise.all([sql.end(), shutdownTelemetry()]);
  return 0;
}

/**
 * Runs one agent's step on this machine, on a fixture's invented work, against the gateway at GATEWAY_URL, or lists the
 * fixtures when given none (docs/COMPONENTS/AGENT-RUNNERS.md#trying-a-runner).
 */
async function bench(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({ args, allowPositionals: true, options: { commit: { type: 'string' } } });
  const [agent, name] = positionals;
  const { FIXTURES } = await import('../line/bench/fixtures.ts');
  const fixtures = agent && Object.hasOwn(FIXTURES, agent) ? FIXTURES[agent as keyof typeof FIXTURES] : undefined;
  const fixture = fixtures && name && Object.hasOwn(fixtures, name) ? fixtures[name] : undefined;
  if (!agent || !fixtures || !fixture) {
    console.log(`Usage:\n  factory line bench <agent> <fixture> [--commit <sha>]\n\nFixtures:`);
    for (const [each, list] of Object.entries(FIXTURES)) {
      for (const [fixtureName, f] of Object.entries(list)) console.log(`  ${each} ${fixtureName}: ${f.about}`);
    }
    return agent ? 2 : 0;
  }
  // The runner's own steps, which only the bench loads: the factory's image does not hold them.
  const { prepare, lockfile, commitPatch } = await import('../../../runner/src/prepare.ts');
  const { runAgent } = await import('../../../runner/src/agent.ts');
  const { bench: run, passed } = await import('../line/bench/bench.ts');
  const { DATABASE_URL, GATEWAY_URL } = process.env;
  const sql = connect(DATABASE_URL);
  try {
    const benched = await run({
      agent: agent as keyof typeof FIXTURES,
      fixture,
      commit: values.commit,
      sql,
      gateway: GATEWAY_URL ?? 'http://localhost:8180',
      runner: { prepare, lockfile, runAgent, commitPatch },
      log: (line) => console.error(line),
    });
    console.log(JSON.stringify(benched, null, 2));
    return passed(benched) ? 0 : 1;
  } finally {
    await sql.end();
  }
}

/**
 * Prints what a soak left behind, and exits 1 if anything is not as a soak should leave it
 * (docs/COMPONENTS/ORCHESTRATOR.md#the-soak-check). `--since` (a day ago by default) bounds the work items taken and
 * the spend alone. `--no-spend` allows no spend at all.
 */
async function soakCheck(args: string[]): Promise<number> {
  const { values } = parseArgs({
    args,
    options: { since: { type: 'string' }, 'no-spend': { type: 'boolean' }, json: { type: 'boolean' } },
  });
  const now = new Date();
  const since = values.since ? new Date(values.since) : new Date(now.getTime() - 24 * 3_600_000);
  if (Number.isNaN(since.getTime())) {
    console.error(`--since is ${JSON.stringify(values.since)}; give a time, such as 2026-10-06T22:00:00Z.`);
    return 2;
  }
  const { PROFILES } = await import('../../../../policy/spend.ts');
  const profile = (process.env.FACTORY_PROFILE || 'local').trim() as (typeof PROFILES)[number];
  if (!PROFILES.includes(profile)) {
    console.error(`FACTORY_PROFILE is ${JSON.stringify(profile)}; it must be one of ${PROFILES.join(', ')}.`);
    return 2;
  }
  const { soakFacts, soakReport, soakText } = await import('../line/soak.ts');
  const { highestWorkItemCap } = await import('../settings.ts');
  const { kubeFrom } = await import('../runners/kube.ts');
  const { DATABASE_URL } = process.env;
  const sql = connect(DATABASE_URL);
  try {
    const report = soakReport(
      await soakFacts({ sql, kube: () => kubeFrom(process.env), now, since }),
      values['no-spend']
        ? { kind: 'none' }
        : { kind: 'capped', workItemUsd: await highestWorkItemCap(sql, profile, since) },
    );
    console.log(values.json ? JSON.stringify(report, null, 2) : soakText(report));
    return report.ok ? 0 : 1;
  } finally {
    await sql.end();
  }
}
