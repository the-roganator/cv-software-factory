/**
 * The runners as the line drives them, as runners.test.ts and the proofs in proofs/ run them: a step, a fake of the
 * Kubernetes API whose pods do as each test says, and the handback.
 */
import { createServer, type Server } from 'node:http';
import { listenLocal } from '@software-factory/testing';
import type { Logger } from 'pino';
import { afterAll, beforeAll } from 'vitest';
import { type Database, freshDatabase } from '../../../packages/store/test/database.ts';
import type { Handback, Step } from '../../runner/src/step.ts';
import type { Kube } from '../src/runners/kube.ts';
import type { StepLogs } from '../src/runners/logs.ts';
import { Runners } from '../src/runners/steps.ts';
import { quiet } from './github/fake.ts';

export const PATCH = (path: string) => `diff --git a/${path} b/${path}
--- a/${path}
+++ b/${path}
@@ -1 +1 @@
-old
+new
`;

export const STEP: Step = {
  agent: 'coder',
  repository: 'https://github.com/the-roganator/cv-worlds-worst-website.git',
  commit: 'a'.repeat(40),
  prompt: 'Fix it.',
  maxTurns: 10,
};

/** What each pod prints, by its part, or `refused` for a log the API will not give, as for a pod that never started. */
export type PodLogs = Partial<Record<'prepare' | 'agent', string>>;

/**
 * The Kubernetes API, as far as the line uses it: Jobs that end as each test says, each with a pod that prints what
 * the test says, which goes with its Job, and a record of every call.
 */
export function fakeKube(
  agent: (env: Record<string, string>) => void | Promise<void>,
  prepare: 'succeeded' | 'failed' = 'succeeded',
  logs: PodLogs = {},
  /** Whether a failed prepare pod failed at its own deadline. */
  outOfTime = false,
) {
  const calls: string[] = [];
  const jobs = new Map<string, { status: Record<string, unknown> }>();
  /** The volumes and the Secrets made, by name: a Secret's data as the kubelet would read it. */
  const volumes = new Map<string, { uid: string }>();
  const secrets = new Map<string, { data: Record<string, string>; owner: string | undefined }>();
  const pods = new Map<
    string,
    { job: string; labels: Record<string, string>; log: string | undefined; reason: string | undefined }
  >();
  const kube: Kube = {
    async get<T>(path: string) {
      calls.push(`GET ${path}`);
      const selector = /\/pods\?labelSelector=(.+)$/.exec(path)?.[1];
      if (selector) {
        const items = [...pods].filter(([, pod]) => selects(decodeURIComponent(selector), pod.labels));
        return {
          items: items.map(([name, pod]) => ({
            metadata: { name, labels: pod.labels },
            status: { reason: pod.reason },
          })),
        } as T;
      }
      const name = path.split('/').at(-1) ?? '';
      if (path.includes('/persistentvolumeclaims/')) {
        const made = volumes.get(name);
        return (made && { metadata: { name, uid: made.uid } }) as T | undefined;
      }
      return jobs.get(name) as T | undefined;
    },
    async text(path: string) {
      calls.push(`GET ${path}`);
      const name = /\/pods\/([^/]+)\/log\?/.exec(path)?.[1] ?? '';
      const pod = pods.get(name);
      if (!pod) return undefined;
      if (pod.log === 'refused') throw new Error('container "agent" in pod is waiting to start');
      return pod.log ?? '';
    },
    async create(path: string, body: unknown) {
      const manifest = body as {
        kind: string;
        metadata: { name: string; ownerReferences?: { uid: string }[] };
        stringData?: Record<string, string>;
        spec: {
          template?: {
            metadata: { labels: Record<string, string> };
            spec: {
              containers: {
                env: { name: string; value?: string; valueFrom?: { secretKeyRef: { name: string; key: string } } }[];
              }[];
            };
          };
        };
      };
      calls.push(`POST ${path} ${manifest.kind} ${manifest.metadata.name}`);
      if (manifest.kind === 'PersistentVolumeClaim' && !volumes.has(manifest.metadata.name))
        volumes.set(manifest.metadata.name, { uid: `uid-${manifest.metadata.name}` });
      if (manifest.kind === 'Secret')
        secrets.set(manifest.metadata.name, {
          data: manifest.stringData ?? {},
          owner: manifest.metadata.ownerReferences?.[0]?.uid,
        });
      if (manifest.kind !== 'Job') return;
      const name = manifest.metadata.name;
      const labels = manifest.spec.template?.metadata.labels ?? {};
      const part = labels['factory.mrogan.dev/runner'] as 'prepare' | 'agent';
      const reason = outOfTime && part === 'prepare' ? 'DeadlineExceeded' : undefined;
      pods.set(`${name}-x7k2p`, { job: name, labels: { ...labels, 'job-name': name }, log: logs[part], reason });
      if (name.endsWith('-prepare')) {
        jobs.set(name, {
          status: prepare === 'succeeded' ? { succeeded: 1 } : { conditions: [{ type: 'Failed', status: 'True' }] },
        });
        return;
      }
      jobs.set(name, { status: {} });
      // The kubelet reads a Secret's key as the pod starts: a Secret not made yet is a pod that does not start.
      const env = Object.fromEntries(
        manifest.spec.template?.spec.containers[0]?.env.map((e) => {
          const ref = e.valueFrom?.secretKeyRef;
          if (!ref) return [e.name, e.value ?? ''];
          const value = secrets.get(ref.name)?.data[ref.key];
          if (value === undefined) throw new Error(`the pod's Secret ${ref.name} is not there`);
          return [e.name, value];
        }) ?? [],
      );
      // The pod runs, and ends a moment after.
      setTimeout(async () => {
        await agent(env);
        jobs.set(name, { status: { succeeded: 1 } });
      }, 10);
    },
    async remove(path: string) {
      calls.push(`DELETE ${path}`);
      const name = path.split('/').at(-1) ?? '';
      if (path.includes('/secrets/')) return void secrets.delete(name);
      if (path.includes('/persistentvolumeclaims/')) {
        // What the volume owns goes with it, as the cluster's garbage collector deletes it.
        const uid = volumes.get(name)?.uid;
        volumes.delete(name);
        for (const [secret, { owner }] of secrets) if (owner === uid) secrets.delete(secret);
        return;
      }
      jobs.delete(name);
      // A Job's pods go with it.
      for (const [pod, { job }] of pods) if (job === name) pods.delete(pod);
    },
  };
  return { kube, calls, pods, secrets };
}

/** Whether a label selector of equalities and absences (`key=value,!key`), as the line writes them, selects labels. */
export function selects(selector: string, labels: Record<string, string>): boolean {
  return selector.split(',').every((term) => {
    if (term.startsWith('!')) return !Object.hasOwn(labels, term.slice(1));
    const [key = '', value] = term.split('=');
    return labels[key] === value;
  });
}

export let database: Database;

/** A store for a file's tests, gone after them. */
export function withRunnersStore() {
  beforeAll(async () => {
    database = await freshDatabase('runners');
  });
  afterAll(() => database?.end());
}

export async function line(
  agent: Parameters<typeof fakeKube>[0],
  prepare?: 'succeeded' | 'failed',
  log: Logger = quiet,
  {
    podLogs,
    logs,
    hang,
    outOfTime,
    lookup,
  }: {
    podLogs?: PodLogs;
    logs?: StepLogs;
    hang?: boolean;
    outOfTime?: boolean;
    /** How the gateway's and the handback's names are looked up: at once, unless a test says otherwise. */
    lookup?: (hostname: string) => Promise<string>;
  } = {},
) {
  const { kube, calls, pods, secrets } = fakeKube(agent, prepare, podLogs, outOfTime);
  // An API that never gives a pod's log.
  if (hang) kube.text = () => new Promise(() => {});
  let handbackUrl = '';
  const runners = new Runners({
    sql: database.as.line,
    kube,
    image: 'runner',
    gatewayUrl: 'http://gateway',
    handbackUrl: 'http://line/v1/handback',
    log,
    ...(logs ? { logs } : {}),
    // A step waits only as long as its logs take to keep, so the wait is short only where they are never given.
    logWaitMs: hang ? 50 : 2_000,
    pollMs: 10,
    graceMs: 10,
    lookup: lookup ?? (async () => '10.43.0.9'),
  });
  const server: Server = createServer(runners.handback());
  handbackUrl = `${(await listenLocal(server)).url}/v1/handback`;
  return {
    runners,
    calls,
    pods,
    secrets,
    kube,
    handbackUrl,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  };
}

export const handBack = (url: string, token: string, body: unknown) =>
  fetch(url, { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) });

export const DONE: Handback = {
  ending: 'finished',
  patch: PATCH('src/money.ts'),
  note: 'Fixed the rounding.',
  turns: 7,
  session: 'abc',
};
