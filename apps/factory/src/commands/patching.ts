/**
 * `factory patching`: the dependency sense (apps/factory/src/patching). As it starts, and each hour after, it asks the
 * GitHub worker for both repositories' moves and the pull requests and issues that carry them, compares the images the
 * cluster's pods run with the scan's list, and appends the day as `patching.read` when it differs from the last, or
 * when the last is 12 hours old; and it sends each of the app's moves for the line to triage's inbox
 * (`patching/sends.ts`). It connects to the store as its
 * own role, `factory_patching`, which alone may append that event, and may send only its own signals.
 *
 *     factory patching          the sense, until stopped
 *     factory patching --once   one pass, then out: what it appended, or why not; it exits 0 for a day read, 1 for
 *                               a read that failed, and 75 for a pass the worker's door or the store refused, or
 *                               one that waits for a pin the cluster does not run yet to settle
 *
 * Settings come from the environment:
 *
 *     PGHOST, PGDATABASE, PGUSER, PGPASSWORD   the store, as factory_patching
 *     GITHUB_URL                               the GitHub worker's reads door (its PATCHING_PORT), which serves the
 *                                              sense's two reads and nothing else
 *     KUBE_API_URL                             on a host, what `kubectl proxy` serves; in the cluster the pod's account
 *     PATCHING_REPOSITORIES                    the repositories, comma-separated (both public ones)
 *     PATCHING_NAMESPACES                      the namespaces it lists pods in, comma-separated; unset, every one,
 *                                              as `kubectl proxy` on a host may; an empty item or a name that is
 *                                              not a namespace's is refused
 */
import { REPOSITORIES } from '../github/config.ts';

export const USAGE = '  factory patching [--once]';

export async function run(args: string[]): Promise<number> {
  const once = args[0] === '--once';
  const { GITHUB_URL, PATCHING_REPOSITORIES, PATCHING_NAMESPACES } = process.env;
  if (args.length > (once ? 1 : 0) || !GITHUB_URL) {
    console.log(`Usage:\n${USAGE}\n\nSet GITHUB_URL to the GitHub worker's reads door.`);
    return 2;
  }
  const { namespacesFrom, runningContainers } = await import('../patching/running.ts');
  let namespaces: string[] | undefined;
  try {
    namespaces = namespacesFrom(PATCHING_NAMESPACES, 'PATCHING_NAMESPACES');
  } catch (error) {
    console.error((error as Error).message);
    return 2;
  }
  const repositories = PATCHING_REPOSITORIES?.trim()
    ? PATCHING_REPOSITORIES.split(',').map((repo) => repo.trim())
    : [...REPOSITORIES];
  const { everyHour } = await import('../patching/schedule.ts');
  const { shutdownTelemetry } = await import('../telemetry.ts');
  const { log } = await import('../log.ts');
  const { connect } = await import('@software-factory/store');
  const { kubeFrom } = await import('../runners/kube.ts');
  const { GitHubWorker } = await import('../github/worker-client.ts');
  const { patchingWorker } = await import('../patching/worker.ts');

  const sql = connect(process.env.DATABASE_URL);
  const kube = kubeFrom();
  const github = new GitHubWorker(GITHUB_URL);
  const { pass } = patchingWorker({
    sql,
    repositories,
    log,
    senses: {
      moves: (repo) => github.read('moves', repo, {}),
      pulls: (repo) => github.read('pulls', repo, {}),
      running: () => runningContainers(kube, namespaces),
    },
  });

  try {
    if (once) return (await pass()).code;
    const abort = new AbortController();
    for (const signal of ['SIGTERM', 'SIGINT'] as const) {
      process.once(signal, () => {
        log.info({ signal }, 'patching stopping');
        abort.abort();
      });
    }
    log.info({ github: GITHUB_URL, repositories }, 'patching: reading now, then each hour');
    await everyHour(pass, abort.signal);
    return 0;
  } finally {
    await Promise.all([sql.end(), shutdownTelemetry()]);
  }
}
