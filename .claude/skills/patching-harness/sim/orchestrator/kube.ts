/**
 * The cluster's Kubernetes API, as the factory's own readers ask it (`runners/kube.ts`'s `client(send)`): what the
 * simulation's `Cluster` runs, written as the API server writes it, and nothing else. It answers reads alone; every
 * write is refused, as the line's and the sense's roles are refused one in `website` and across the cluster.
 *
 * - **Pods**, cluster-wide (`/api/v1/pods`) or in a namespace, each with its containers' images and the digest the
 *   runtime resolved each to (`imageID`), as `patching/running.ts` lists them; and in `website`, by the label selector
 *   `job-name=…`, the journeys Jobs' pods `release/read.ts` asks for, of which the simulation runs none.
 * - **The app's Rollout** (`website/website`, `release/rollout.ts`'s `rolloutSchema`): the cluster's, with what Argo
 *   Rollouts adds that the line reads: its revision, counted up for each version it is asked to run; its generation,
 *   observed; the template's image, the app's image of ours as the cluster runs it; the canary's weight at its step;
 *   and an abort, with when, once the cluster's canary is aborted.
 * - **Its AnalysisRuns**, as the website's analysis would leave them: for each version released after the first, a
 *   background run while its canary walks, Running and then Successful with every step's run once it is promoted, or
 *   Failed on its errors when the canary is aborted. Each names the two versions by their pod-template hashes
 *   (`stable-hash`, `canary-hash`), so the line asks Prometheus for each version's figures (`prometheus.ts`), and
 *   measures the journeys, which pass with the canary: their Job is not the simulation's, so no count of their checks
 *   is read, and the measurement names none.
 *
 * The Rollout is read, never watched: a version's release starts, for its runs' times, when this API first sees it.
 */
import type { SimClock } from '../ports.ts';
import type { Cluster, PodView } from './cluster.ts';

/** The app's Rollout, as the line's `RELEASE_ROLLOUT` names it in the cluster. */
export const WEBSITE = { namespace: 'website', name: 'website' } as const;

/** What the product's `client` sends, and what it is answered. */
export type Send = (
  method: string,
  path: string,
  body?: unknown,
  type?: string,
) => Promise<{ status: number; text: string }>;

const REVISION = 'rollout.argoproj.io/revision';
const DIGEST = /@(sha256:[0-9a-f]{64})$/;

/** A version of the app the Rollout has been asked to run: its revision, and the release that brought it, if any. */
interface Version {
  hash: string;
  revision: number;
  /** The version it replaces, for a release; none for the version the cluster started with. */
  stable?: string | undefined;
  /** When this API first saw it, for its runs. */
  seen: string;
  /** When it was promoted or aborted, as this API first saw that. */
  ended?: { at: string; how: 'promoted' | 'aborted' } | undefined;
}

export interface SimKubeOptions {
  cluster: Pick<Cluster, 'view' | 'rollout'>;
  clock: SimClock;
  /** The app's repository, whose image of ours the Rollout runs. */
  app: string;
}

export class SimKube {
  readonly #o: SimKubeOptions;
  readonly #versions = new Map<string, Version>();
  /** Each path asked, in order, for a test's account. */
  readonly asked: string[] = [];

  constructor(options: SimKubeOptions) {
    this.#o = options;
  }

  readonly send: Send = async (method, path) => {
    this.asked.push(`${method} ${path}`);
    if (method !== 'GET')
      return answer(403, { kind: 'Status', message: `the simulation's cluster is read only: ${method} ${path}` });
    const url = new URL(path, 'https://kubernetes.default.svc');
    const parts = url.pathname.split('/').filter(Boolean).map(decodeURIComponent);
    // /api/v1/pods, /api/v1/namespaces/<ns>/pods
    if (parts[0] === 'api' && parts[1] === 'v1') {
      if (parts.length === 3 && parts[2] === 'pods') return answer(200, this.#pods(undefined, url.searchParams));
      if (parts.length === 5 && parts[2] === 'namespaces' && parts[4] === 'pods')
        return answer(200, this.#pods(parts[3], url.searchParams));
    }
    // /apis/argoproj.io/v1alpha1/namespaces/<ns>/rollouts/<name>, …/analysisruns
    if (parts[0] === 'apis' && parts[1] === 'argoproj.io' && parts[2] === 'v1alpha1' && parts[3] === 'namespaces') {
      const [namespace, kind, name] = [parts[4], parts[5], parts[6]];
      if (kind === 'rollouts' && name && parts.length === 7) {
        const rollout = this.#rollout(namespace ?? '', name);
        return rollout ? answer(200, rollout) : notFound(path);
      }
      if (kind === 'analysisruns' && parts.length === 6)
        return answer(200, { kind: 'AnalysisRunList', items: namespace === WEBSITE.namespace ? this.#runs() : [] });
    }
    return notFound(path);
  };

  /** The pods of a namespace, or of every one, as the API lists them in one page. */
  #pods(namespace: string | undefined, query: URLSearchParams) {
    const selector = query.get('labelSelector') ?? '';
    // The journeys Jobs' pods: the simulation runs no Job, so none.
    if (/(^|,)job-name=/.test(selector)) return { kind: 'PodList', metadata: {}, items: [] };
    const pods = this.#o.cluster.view().pods.filter((p) => !namespace || p.name.startsWith(`${namespace}/`));
    return { kind: 'PodList', metadata: {}, items: pods.map(podOf) };
  }

  #rollout(namespace: string, name: string) {
    const rollout = this.#o.cluster.rollout(namespace, name);
    if (!rollout) return undefined;
    const { status } = rollout;
    const current = status.currentPodHash;
    const versions = this.#seeing(current, status.stableRS);
    const version = current ? versions.get(current) : undefined;
    const steps = rollout.spec.strategy.canary.steps as { setWeight?: number }[];
    const index = status.currentStepIndex ?? steps.length;
    let weight = 0;
    for (const step of steps.slice(0, index + 1)) weight = step.setWeight ?? weight;
    const releasing = current !== undefined && current !== status.stableRS;
    const aborted = releasing && status.phase === 'Degraded';
    if (version && releasing && !version.ended && aborted)
      version.ended = { at: new Date(this.#o.clock.now()).toISOString(), how: 'aborted' };
    const generation = version?.revision ?? 1;
    return {
      apiVersion: 'argoproj.io/v1alpha1',
      kind: 'Rollout',
      metadata: {
        name: rollout.metadata.name,
        namespace: rollout.metadata.namespace,
        generation,
        annotations: { [REVISION]: String(version?.revision ?? 1) },
      },
      spec: {
        replicas: 1,
        strategy: { canary: { canaryService: 'website-canary', stableService: 'website', steps } },
        template: { spec: { containers: [{ name: 'website', image: this.#image() ?? 'unknown' }] } },
      },
      status: {
        phase: status.phase,
        observedGeneration: String(generation),
        ...(current ? { currentPodHash: current } : {}),
        ...(status.stableRS ? { stableRS: status.stableRS } : {}),
        currentStepIndex: index,
        ...(aborted
          ? { abort: true, abortedAt: secondOf(version?.ended?.at ?? new Date(this.#o.clock.now()).toISOString()) }
          : {}),
        canary: {
          weights: {
            canary: { podTemplateHash: current, weight: releasing && !aborted ? weight : 0 },
            stable: { podTemplateHash: status.stableRS, weight: releasing && !aborted ? 100 - weight : 100 },
          },
        },
        conditions: [],
      },
    };
  }

  /** The versions this API has seen the Rollout run, the current one added as it first appears. */
  #seeing(current: string | undefined, stable: string | undefined): Map<string, Version> {
    const at = new Date(this.#o.clock.now()).toISOString();
    const add = (hash: string, replaces?: string) =>
      this.#versions.set(hash, { hash, revision: this.#versions.size + 1, stable: replaces, seen: at });
    // The version the cluster started with is the first: one already replacing it when first seen comes after it.
    if (stable && !this.#versions.size) add(stable);
    if (current && !this.#versions.has(current)) add(current, current === stable ? undefined : stable);
    // A release promoted: the version asked for is the stable one now.
    const version = current ? this.#versions.get(current) : undefined;
    if (version?.stable && !version.ended && current === stable) version.ended = { at, how: 'promoted' };
    return this.#versions;
  }

  /** The app's image of ours, as its pods run it: by digest. */
  #image(): string | undefined {
    const prefix = `ghcr.io/${this.#o.app}`;
    for (const pod of this.#o.cluster.view().pods.filter((p) => p.name.startsWith(`${WEBSITE.namespace}/`)))
      for (const image of pod.images) if (image.startsWith(prefix) && DIGEST.test(image)) return image;
    return undefined;
  }

  /** The AnalysisRuns of each release: its background run, and once it is promoted, each step's. */
  #runs() {
    const rollout = this.#o.cluster.rollout(WEBSITE.namespace, WEBSITE.name);
    if (rollout) this.#rollout(WEBSITE.namespace, WEBSITE.name);
    const steps = (rollout?.spec.strategy.canary.steps ?? []) as { analysis?: unknown }[];
    const runs: unknown[] = [];
    for (const version of this.#versions.values()) {
      if (!version.stable) continue;
      runs.push(analysisRun(version, undefined));
      if (version.ended?.how === 'promoted')
        steps.forEach((step, index) => {
          if (step.analysis) runs.push(analysisRun(version, index));
        });
    }
    return runs;
  }
}

const answer = (status: number, body: unknown) => ({ status, text: JSON.stringify(body) });
const notFound = (path: string) =>
  answer(404, { kind: 'Status', message: `the simulation's cluster has nothing at ${path}`, code: 404 });

/** Argo Rollouts' abort time: to the second, cut short. */
const secondOf = (iso: string) => `${iso.slice(0, 19)}Z`;

/** A pod as the API lists it: a container for each image, its `imageID` the digest it is pinned at, if it is. */
function podOf(pod: PodView) {
  const [namespace = '', name = ''] = pod.name.split('/');
  const containers = pod.images.map((image, i) => ({ name: i ? `${name}-${i}` : name.replace(/-sim$/, ''), image }));
  return {
    metadata: { name, namespace, labels: {} },
    spec: { containers },
    status: {
      phase: pod.phase,
      conditions: [{ type: 'Ready', status: pod.ready ? 'True' : 'False' }],
      containerStatuses: containers.map((c) => {
        const digest = DIGEST.exec(c.image)?.[1];
        const repository = c.image.split('@')[0]?.replace(/:[^/:]*$/, '');
        return {
          name: c.name,
          image: c.image,
          ready: pod.ready,
          restartCount: pod.restarts,
          ...(digest ? { imageID: `${repository}@${digest}` } : {}),
          ...(pod.waiting.length ? { state: { waiting: { reason: pod.waiting[0] } } } : { state: { running: {} } }),
        };
      }),
    },
  };
}

/** An AnalysisRun of a release, as the website's analysis leaves one: the background run, or a step's. */
function analysisRun(version: Version, step: number | undefined) {
  const isStep = step !== undefined;
  const name = `website-${version.hash}-${version.revision}${isStep ? `-${step}` : ''}`;
  const ended = version.ended;
  const failed = ended?.how === 'aborted';
  const phase = !ended ? 'Running' : failed ? 'Failed' : 'Successful';
  const metric = (metricName: string, value?: string) => {
    const bad = failed && metricName === 'errors';
    const measured = ended || !isStep;
    return {
      name: metricName,
      phase: bad ? 'Failed' : ended ? 'Successful' : 'Running',
      count: 1,
      ...(bad ? { failed: 2 } : {}),
      measurements: measured
        ? [
            {
              phase: bad ? 'Failed' : 'Successful',
              startedAt: version.seen,
              finishedAt: ended?.at ?? version.seen,
              ...(value ? { value: bad ? '[0.25]' : value } : {}),
            },
          ]
        : [],
    };
  };
  return {
    metadata: {
      name,
      uid: `sim-${name}`,
      namespace: WEBSITE.namespace,
      creationTimestamp: version.seen,
      labels: {
        'rollout-type': isStep ? 'Step' : 'Background',
        'rollouts-pod-template-hash': version.hash,
        ...(isStep ? { 'step-index': String(step) } : {}),
      },
      annotations: { [REVISION]: String(version.revision) },
      ownerReferences: [{ apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout', name: WEBSITE.name, uid: 'sim' }],
    },
    spec: {
      args: [
        { name: 'stable-hash', value: version.stable },
        { name: 'canary-hash', value: version.hash },
      ],
      metrics: [
        { name: 'errors', successCondition: 'len(result) == 0 || result[0] <= 0.01' },
        { name: 'latency', successCondition: 'len(result) == 0 || result[0] <= 0' },
        { name: 'journeys' },
      ],
    },
    status: {
      phase,
      startedAt: version.seen,
      ...(ended ? { completedAt: ended.at } : {}),
      ...(failed ? { message: 'Metric "errors" assessed Failed due to failed (2) > failureLimit (1)' } : {}),
      metricResults: [metric('errors', '[0]'), metric('latency', '[-0.01]'), metric('journeys')],
    },
  };
}
