/**
 * The scratch cluster, as far as a test reads it: what is deployed is what `main`'s pins say, once a push to `main` has
 * had a virtual while to settle, as Argo CD syncs it. The factory's `main` is Argo CD's `root`, with an Application for
 * each chart it installs at that chart's target revision; the app's is `website`, whose Rollout takes its canary's steps
 * a virtual while after an image of ours changes. Every image a pin names runs in a pod, Ready, unless a scenario says
 * a deploy is unhealthy. An image of ours runs as `deploy/overlays/local` pins it, so it moves only when the deploy pin
 * pull request merges.
 *
 * The pins are read by the product's own inventory (`apps/factory/src/vulnerabilities/inventory.ts`), on a checkout of
 * the settled commit, so the cluster runs what the scan reads and nothing a parser of its own would read differently.
 * `view()` is the harness's `Cluster` (harness.ts's `cluster()`), and `rollout()` the Rollout `notDeployed()` reads.
 */
import { createHash } from 'node:crypto';
import { parseAllDocuments } from 'yaml';
import type { GitHubEvent } from '../ports.ts';
import { files, refOf, show, withCheckout } from './git.ts';
import type { EventLoop } from './loop.ts';
import type { OrchestratorGitHub } from './needs.ts';

/** A pin the cluster runs, as the inventory lists it: an image of ours, any other image, or an Application's chart. */
export interface PinItem {
  kind: 'ours' | 'third-party' | 'chart';
  /** The image's reference, or the Application's name. */
  name: string;
  file: string;
  image?: string;
  chart?: { chart: string; version: string; namespace?: string };
  /** For a chart, each image its values pin by digest. */
  pins?: { digest: string }[];
}

/** What reads a checkout's pins: the inventory, or a scenario's own. */
export type PinReader = (checkout: string) => PinItem[] | Promise<PinItem[]>;

/** The product's inventory, from a checkout of the factory (this worktree by default), as a `PinReader`. */
export async function inventoryReader(
  productRoot = new URL('../../../../../', import.meta.url).pathname,
): Promise<PinReader> {
  const { inventory } = (await import(
    `${productRoot.replace(/\/$/, '')}/apps/factory/src/vulnerabilities/inventory.ts`
  )) as {
    inventory: (root: string) => { items: PinItem[] & { kind: string }[] };
  };
  return (checkout) =>
    inventory(checkout).items.filter((i): i is PinItem => ['ours', 'third-party', 'chart'].includes(i.kind));
}

/** An Application as the harness reads it. */
export interface AppView {
  sync: string;
  health: string;
  revision?: string;
  charts: Map<string, string>;
}

/** A pod as the harness reads it. */
export interface PodView {
  name: string;
  ready: boolean;
  phase: string;
  images: string[];
  restarts: number;
  waiting: string[];
  deployment?: string | undefined;
}

/** harness.ts's `Cluster`. */
export interface ClusterView {
  apps: Map<string, AppView>;
  pods: PodView[];
}

/** The Rollout as `kubectl get rollout -o json` gives the parts `notDeployed` reads. */
export interface RolloutView {
  metadata: { name: string; namespace: string };
  spec: { strategy: { canary: { steps: unknown[] } } };
  status: { phase: string; stableRS?: string | undefined; currentPodHash?: string; currentStepIndex?: number };
}

/** How long Argo CD takes from a push to `main` to everything synced and its pods ready. */
export const SETTLE_MS = 4 * 60_000;
/** How long the app's canary takes to walk its steps once its pods are up. */
export const CANARY_MS = 6 * 60_000;

/** The canary's steps where the app's Rollout cannot be read. */
const DEFAULT_STEPS = [{ setWeight: 20 }, { pause: { duration: '1m' } }, { setWeight: 100 }];

interface Deployed {
  revision: string;
  items: PinItem[];
  /** Why the deploy at this revision failed, when it could not be read. */
  failed?: string;
}

export interface ClusterOptions {
  github: Pick<OrchestratorGitHub, 'onEvent' | 'gitDir'>;
  loop: EventLoop;
  repos: { factory: string; app: string };
  read: PinReader;
  settleMs?: number;
  canaryMs?: number;
}

/** A push's sync under way: its entry's name in the loop, the push, and when it settles. */
export interface PendingSync {
  name: string;
  repo: string;
  after: string;
  at: number;
}

export class Cluster {
  readonly #options: ClusterOptions;
  readonly #settleMs: number;
  readonly #canaryMs: number;
  readonly #deployed = new Map<string, Deployed>();
  /** A push to `main` Argo CD has not synced yet, by repository. */
  readonly #syncing = new Map<string, string>();
  readonly #unhealthy: { match: (pod: PodView) => boolean; reason: string }[] = [];
  #rollout: RolloutView = {
    metadata: { name: 'website', namespace: 'website' },
    spec: { strategy: { canary: { steps: DEFAULT_STEPS } } },
    status: { phase: 'Healthy' },
  };
  #canary: 'completes' | 'aborts' = 'completes';
  /** The syncs a push started that have not settled, each by its entry in the loop. */
  readonly #pending: PendingSync[] = [];

  constructor(options: ClusterOptions) {
    this.#options = options;
    this.#settleMs = options.settleMs ?? SETTLE_MS;
    this.#canaryMs = options.canaryMs ?? CANARY_MS;
  }

  /** Deploys both `main`s as they are now, settled, and listens for pushes to them; returns what stops it. */
  async start(): Promise<() => void> {
    for (const repo of [this.#options.repos.factory, this.#options.repos.app]) {
      const main = refOf(this.#options.github.gitDir(repo), 'refs/heads/main');
      if (main) await this.#settle(repo, main, true);
    }
    return this.#options.github.onEvent((event) => this.#onEvent(event));
  }

  /** The revision of a repository's `main` the cluster runs. */
  deployedAt(repo: string): string | undefined {
    return this.#deployed.get(repo)?.revision;
  }

  /** Pods that match are not Ready, crash-looping, until `healthy()`; their Applications are Degraded. */
  unhealthy(match: string | RegExp | ((pod: PodView) => boolean), reason = 'CrashLoopBackOff'): void {
    const test =
      typeof match === 'function'
        ? match
        : (pod: PodView) =>
            typeof match === 'string'
              ? pod.name.includes(match) || pod.images.some((i) => i.includes(match))
              : match.test(pod.name) || pod.images.some((i) => match.test(i));
    this.#unhealthy.push({ match: test, reason });
  }

  healthy(): void {
    this.#unhealthy.length = 0;
  }

  /** Whether the app's next canary completes or is aborted. */
  canary(outcome: 'completes' | 'aborts'): void {
    this.#canary = outcome;
  }

  /** The Rollout of a namespace and name: the app's alone. */
  rollout(namespace: string, name: string): RolloutView | undefined {
    if (namespace !== 'website' || name !== 'website') return undefined;
    return structuredClone(this.#rollout);
  }

  view(): ClusterView {
    const { factory, app } = this.#options.repos;
    const apps = new Map<string, AppView>();
    const pods = this.#pods();
    const health = (namespace: string) =>
      pods.some((p) => p.name.startsWith(`${namespace}/`) && !p.ready) ? 'Degraded' : 'Healthy';
    const root = this.#deployed.get(factory);
    const rootSync = this.#syncing.has(factory) ? 'OutOfSync' : 'Synced';
    if (root) {
      apps.set('root', {
        sync: rootSync,
        health: root.failed ? 'Degraded' : 'Healthy',
        revision: root.revision,
        charts: new Map(),
      });
      for (const item of root.items.filter((i) => i.kind === 'chart' && i.chart)) {
        const chart = item.chart as NonNullable<PinItem['chart']>;
        apps.set(item.name, {
          sync: rootSync,
          health: health(chart.namespace ?? item.name),
          revision: root.revision,
          charts: new Map([[chart.chart, chart.version]]),
        });
      }
    }
    const website = this.#deployed.get(app);
    if (website) {
      const phase = this.#rollout.status.phase;
      apps.set('website', {
        sync: this.#syncing.has(app) ? 'OutOfSync' : 'Synced',
        health: website.failed || phase === 'Degraded' ? 'Degraded' : phase === 'Healthy' ? 'Healthy' : 'Progressing',
        revision: website.revision,
        charts: new Map(),
      });
    }
    return { apps, pods };
  }

  #pods(): PodView[] {
    const pods: PodView[] = [];
    const add = (namespace: string, name: string, images: string[]) => {
      const pod: PodView = {
        name: `${namespace}/${name}`,
        ready: true,
        phase: 'Running',
        images,
        restarts: 0,
        waiting: [],
        deployment: `${namespace}/${name.replace(/-[^-]+$/, '')}`,
      };
      const bad = this.#unhealthy.find((u) => u.match(pod));
      if (bad) Object.assign(pod, { ready: false, waiting: [bad.reason], restarts: 3 });
      pods.push(pod);
    };
    const { app } = this.#options.repos;
    for (const [repo, deployed] of this.#deployed) {
      for (const item of deployed.items) {
        if (item.kind === 'chart' && item.chart) {
          const namespace = item.chart.namespace ?? item.name;
          (item.pins ?? []).forEach((pin, i) => {
            add(namespace, `${item.name}-${i}-sim`, [`${item.chart?.chart}@${pin.digest}`]);
          });
        } else if (item.image) {
          const namespace = repo === app ? 'website' : item.kind === 'ours' ? 'factory' : namespaceOf(item.file);
          add(namespace, `${podName(item.image)}-sim`, [item.image]);
        }
      }
    }
    return pods;
  }

  #onEvent(event: GitHubEvent): void {
    if (event.name !== 'push' || event.payload.ref !== 'refs/heads/main') return;
    const { repo } = event;
    if (repo !== this.#options.repos.factory && repo !== this.#options.repos.app) return;
    const after = String(event.payload.after ?? '');
    if (!after || /^0+$/.test(after)) return;
    this.#syncing.set(repo, after);
    this.#sync({
      name: `Argo CD syncs ${repo} ${after.slice(0, 7)}`,
      repo,
      after,
      at: this.#options.loop.clock.now() + this.#settleMs,
    });
  }

  /** A push's sync, put in the loop at its time. */
  #sync(sync: PendingSync): void {
    const { repo, after } = sync;
    this.#pending.push(sync);
    this.#options.loop.at(sync.at, sync.name, async () => {
      this.#pending.splice(this.#pending.indexOf(sync), 1);
      // A later push that synced first wins; an earlier one's settle is not run after it.
      if (this.#syncing.get(repo) === after) this.#syncing.delete(repo);
      else if (this.#syncing.has(repo)) return;
      await this.#settle(repo, after, false);
    });
  }

  /**
   * The syncs under way, each with its push and when it settles, and what each repository is syncing to, for another
   * run to take up. Taken only where the app's canary is not under way and nothing was made unhealthy, which are not.
   */
  pending(): { syncs: PendingSync[]; syncing: [string, string][] } {
    if (this.#unhealthy.length || this.#rollout.status.phase !== 'Healthy' || this.#canary !== 'completes')
      throw new Error("The cluster's canary or health is a scenario's, which another run does not take up.");
    return { syncs: this.#pending.map((sync) => ({ ...sync })), syncing: [...this.#syncing] };
  }

  /** Takes up another run's syncs under way (`pending`), each settling when it was to, once `start` has deployed. */
  takeUp(state: { syncs: readonly PendingSync[]; syncing: readonly [string, string][] }): void {
    for (const [repo, after] of state.syncing) this.#syncing.set(repo, after);
    for (const sync of state.syncs) this.#sync({ ...sync });
  }

  async #settle(repo: string, commit: string, first: boolean): Promise<void> {
    const gitDir = this.#options.github.gitDir(repo);
    let deployed: Deployed;
    try {
      const items = await withCheckout(gitDir, commit, (dir) => this.#options.read(dir));
      deployed = { revision: commit, items };
    } catch (error) {
      // Argo CD cannot render it: the revision is the one it tried, and what ran before runs on.
      deployed = {
        revision: commit,
        items: this.#deployed.get(repo)?.items ?? [],
        failed: String((error as Error).message ?? error),
      };
    }
    const before = this.#deployed.get(repo);
    this.#deployed.set(repo, deployed);
    if (repo !== this.#options.repos.app) return;
    const hash = podHash(deployed.items);
    const steps = canarySteps(gitDir, commit);
    if (first || !before) {
      this.#rollout = {
        metadata: { name: 'website', namespace: 'website' },
        spec: { strategy: { canary: { steps } } },
        status: { phase: 'Healthy', stableRS: hash, currentPodHash: hash, currentStepIndex: steps.length },
      };
      return;
    }
    if (hash === this.#rollout.status.currentPodHash) return;
    const stable = this.#rollout.status.stableRS;
    this.#rollout = {
      metadata: { name: 'website', namespace: 'website' },
      spec: { strategy: { canary: { steps } } },
      status: { phase: 'Progressing', stableRS: stable, currentPodHash: hash, currentStepIndex: 0 },
    };
    this.#options.loop.after(this.#canaryMs, `the website's canary ${hash}`, () => {
      if (this.#rollout.status.currentPodHash !== hash) return;
      this.#rollout.status =
        this.#canary === 'completes'
          ? { phase: 'Healthy', stableRS: hash, currentPodHash: hash, currentStepIndex: steps.length }
          : { phase: 'Degraded', stableRS: stable, currentPodHash: hash, currentStepIndex: 0 };
    });
  }
}

/** A pod's name from its image: the image's last path part, without tag or digest. */
function podName(image: string): string {
  const path = image.split('@')[0]?.replace(/:[^/]*$/, '') ?? image;
  return path.split('/').at(-1) ?? path;
}

/** The namespace a manifest under `deploy/base/<folder>/` deploys into, as the folder names it. */
function namespaceOf(file: string): string {
  return /^deploy\/base\/([^/]+)\//.exec(file)?.[1] ?? 'default';
}

/** The pod template's hash Argo Rollouts gives a ReplicaSet: here, the images the app's pods run. */
function podHash(items: PinItem[]): string {
  const images = items
    .filter((i) => i.kind === 'ours')
    .map((i) => i.image ?? '')
    .sort();
  return createHash('sha256').update(images.join('\n')).digest('hex').slice(0, 10);
}

/** The app's Rollout's canary steps at a commit, from the manifest under `deploy/` that is one. */
function canarySteps(gitDir: string, commit: string): unknown[] {
  try {
    for (const file of files(gitDir, commit, 'deploy').filter((f) => /\.ya?ml$/.test(f))) {
      const text = show(gitDir, commit, file) ?? '';
      if (!/^kind:\s*Rollout\s*$/m.test(text)) continue;
      for (const document of parseAllDocuments(text)) {
        const rollout = document.toJS() as { kind?: string; spec?: { strategy?: { canary?: { steps?: unknown[] } } } };
        const steps = rollout?.kind === 'Rollout' ? rollout.spec?.strategy?.canary?.steps : undefined;
        if (Array.isArray(steps)) return steps;
      }
    }
  } catch {}
  return DEFAULT_STEPS;
}
