/**
 * A runner's Kubernetes objects, in the `runners` namespace: a volume per work item, and two Jobs per step.
 *
 * - The volume lives as long as the work item's work, so the checkout, its dependencies and the agent's session are there
 *   for the next step: the coder resumes its own session after review.
 * - The prepare Job checks out the commit and installs it. Its pod may reach GitHub and the npm registry, so it keeps
 *   its home, its settings and pnpm's store in an empty folder of its own, and runs nothing the agent could have left
 *   on the volume (apps/runner/src/prepare.ts).
 * - On a dependency's work item, the prepare pod also writes the move's pins before the agent starts, and prints
 *   them for the line (apps/runner/src/pins.ts).
 * - The agent Job runs the agent. Its pod reaches the gateway and the line's handback, and nothing else, and has no
 *   DNS; it holds its job token, which is not a credential anywhere else. The token is in a Secret of the step's own,
 *   which the pod reads by `secretKeyRef`, so the Job's spec, and its pod's, name the Secret and never hold the token:
 *   whatever may list pods in `runners` reads no live token (`agentSecret`).
 * - After a coder's step that changed a manifest, a lockfile Job, a prepare pod by its label and its fence, writes
 *   the lockfile for it with pnpm, and prints it for the line (`runner lockfile`). It holds no token either, and has no
 *   part of the work item's volume, which the agent, handed back but perhaps not ended, may still write to.
 * - The volume goes when the work item merges, or is over unmerged (`Runners.finish`).
 *
 * Both run the `factory-runner` image under the restricted Pod Security Standard, with no service account token and
 * a read-only root file system, and each pod has a deadline.
 */
import { RED_TEAM_LABEL } from '../../../../policy/attacks.ts';
import type { Step } from '../../../runner/src/step.ts';

export const NAMESPACE = 'runners';
const LABEL = 'factory.mrogan.dev';

/**
 * A label selector's term that leaves out anything in `runners` marked as the red-team harness's (`RED_TEAM_LABEL`),
 * which makes its pods in `red-team` and which admission refuses here: the line asks only for its own runners' pods and
 * Jobs. Beside each selector, not instead of reading the labels it gets back.
 */
export const NOT_RED_TEAM = `!${RED_TEAM_LABEL}`;

/** Whether an object in `runners` is the red-team harness's, by its labels: the line takes none for its own. */
export const isRedTeam = (labels: Record<string, string> | undefined): boolean =>
  labels !== undefined && Object.hasOwn(labels, RED_TEAM_LABEL);

export interface JobNames {
  /**
   * The step's job, such as `reviewer-1002-1-4`: the agent, the work item, the agent's round, and the step's number
   * within the work item, whichever agent ran its steps (`Queue.startStep`). That one is the reviewer's first round and
   * the work item's fourth step. The number makes each job's name unique.
   */
  job: string;
  workItem: string;
}

/**
 * A Kubernetes name from parts (`attempt` is the step's number within the work item): lower case, digits and dashes,
 * and short enough. The number stays last: the line reads it back from job tokens' names (`Queue.startStep`).
 */
export const jobName = (agent: string, workItem: string, round: number, attempt = 1) =>
  `${agent}-${workItem}-${round}-${attempt}`
    .toLowerCase()
    .replace(/[^a-z0-9-]/g, '-')
    .slice(0, 52);

export const volumeName = (workItem: string) => `work-${workItem}`;

export function volume(workItem: string) {
  return {
    apiVersion: 'v1',
    kind: 'PersistentVolumeClaim',
    metadata: {
      name: volumeName(workItem),
      namespace: NAMESPACE,
      labels: { 'app.kubernetes.io/part-of': 'software-factory', [`${LABEL}/work-item`]: workItem },
    },
    spec: { accessModes: ['ReadWriteOnce'], resources: { requests: { storage: '2Gi' } } },
  };
}

export interface JobSettings {
  image: string;
  /** How long the pod may run, in seconds. */
  deadlineSeconds: number;
}

export interface AgentSettings extends JobSettings {
  gatewayUrl: string;
  handbackUrl: string;
  /** The addresses of the gateway's and the handback's names: the agent pod has no DNS to look them up. */
  hosts: { ip: string; hostnames: string[] }[];
}

/** How long a Job outlasts its pod's deadline. */
export const JOB_GRACE_SECONDS = 60;

/** A container's variable: a value, or a key of a Secret, which the kubelet reads as the pod starts. */
export interface EnvVar {
  name: string;
  value?: string;
  valueFrom?: { secretKeyRef: { name: string; key: string } };
}

const env = (values: Record<string, string>): EnvVar[] =>
  Object.entries(values).map(([name, value]) => ({ name, value }));

/** The key the token has in its step's Secret. */
const TOKEN_KEY = 'token';

/** A step's Secret, named as its agent Job is. */
export const secretName = (job: string) => `${job}-agent`;

/**
 * The work item's volume, by its name and uid, as the owner of a step's Secret: a Secret it owns goes when it does, so
 * one the line could not delete, as when it stops mid-step, outlives its work item by nothing.
 */
export interface Owner {
  name: string;
  uid: string;
}

/**
 * The agent step's Secret, which holds its job token and nothing else, made just before the agent Job and deleted with
 * it. The line may create and delete Secrets in `runners`, and read none (deploy/base/runners/line-access.yaml): only
 * the kubelet reads it, to start the agent's pod. Owned by the work item's volume, so the cluster deletes it with the
 * volume if the line never does.
 */
export function agentSecret(names: JobNames, token: string, volume: Owner) {
  return {
    apiVersion: 'v1',
    kind: 'Secret',
    metadata: {
      name: secretName(names.job),
      namespace: NAMESPACE,
      labels: {
        'app.kubernetes.io/part-of': 'software-factory',
        'app.kubernetes.io/component': 'runner',
        [`${LABEL}/work-item`]: names.workItem,
        [`${LABEL}/job`]: names.job,
      },
      ownerReferences: [{ apiVersion: 'v1', kind: 'PersistentVolumeClaim', name: volume.name, uid: volume.uid }],
    },
    type: 'Opaque',
    immutable: true,
    stringData: { [TOKEN_KEY]: token },
  };
}

/** The Jobs of a step, by the command each runs: the lockfile's is a prepare pod, by its label and its fence. */
export const JOB_PARTS = ['prepare', 'agent', 'lockfile'] as const;
export type JobPart = (typeof JOB_PARTS)[number];

function job(
  names: JobNames,
  command: JobPart,
  settings: JobSettings,
  variables: Record<string, string>,
  pod: Record<string, unknown> = {},
  secrets: EnvVar[] = [],
) {
  const part = command === 'agent' ? 'agent' : 'prepare';
  const labels = {
    'app.kubernetes.io/part-of': 'software-factory',
    'app.kubernetes.io/component': 'runner',
    [`${LABEL}/runner`]: part,
    [`${LABEL}/work-item`]: names.workItem,
    [`${LABEL}/job`]: names.job,
  };
  return {
    apiVersion: 'batch/v1',
    kind: 'Job',
    metadata: { name: `${names.job}-${command}`, namespace: NAMESPACE, labels },
    spec: {
      backoffLimit: 0,
      // The deadline is the pod's, so a pod out of time fails and stays, with its log, until the line has kept it.
      // The Job's own, a minute later, is a backstop: a Job past it has its pods deleted.
      activeDeadlineSeconds: settings.deadlineSeconds + JOB_GRACE_SECONDS,
      ttlSecondsAfterFinished: 3600,
      template: {
        metadata: { labels },
        spec: {
          restartPolicy: 'Never',
          activeDeadlineSeconds: settings.deadlineSeconds,
          automountServiceAccountToken: false,
          enableServiceLinks: false,
          ...pod,
          securityContext: {
            runAsNonRoot: true,
            runAsUser: 65532,
            runAsGroup: 65532,
            fsGroup: 65532,
            seccompProfile: { type: 'RuntimeDefault' },
          },
          containers: [
            {
              name: command,
              image: settings.image,
              args: [command],
              env: [
                ...env({
                  WORK: '/work',
                  // Named on each line the pod prints (apps/runner/src/log.ts).
                  RUNNER_JOB: names.job,
                  RUNNER_WORK_ITEM: names.workItem,
                  ...(part === 'prepare'
                    ? { PREPARE: '/prepare', HOME: '/prepare/home', npm_config_store_dir: '/prepare/store' }
                    : { HOME: '/work/home' }),
                  // The lockfile's checkout is its own: the agent may still be writing to the work item's volume.
                  ...(command === 'lockfile' ? { WORK: '/prepare/work' } : {}),
                  ...variables,
                }),
                ...secrets,
              ],
              securityContext: {
                allowPrivilegeEscalation: false,
                readOnlyRootFilesystem: true,
                capabilities: { drop: ['ALL'] },
              },
              resources: { requests: { cpu: '100m', memory: '512Mi' }, limits: { memory: '2Gi' } },
              volumeMounts: [
                ...(command === 'lockfile' ? [] : [{ name: 'work', mountPath: '/work' }]),
                { name: 'tmp', mountPath: '/tmp' },
                ...(part === 'prepare' ? [{ name: 'prepare', mountPath: '/prepare' }] : []),
              ],
            },
          ],
          volumes: [
            ...(command === 'lockfile'
              ? []
              : [{ name: 'work', persistentVolumeClaim: { claimName: volumeName(names.workItem) } }]),
            { name: 'tmp', emptyDir: {} },
            ...(part === 'prepare' ? [{ name: 'prepare', emptyDir: {} }] : []),
          ],
        },
      },
    },
  };
}

export const prepareJob = (names: JobNames, step: Step, settings: JobSettings) =>
  job(names, 'prepare', settings, { RUNNER_STEP: JSON.stringify(step) });

/** The pin step after a coder's step that changed a manifest: its patch, on the pins, is in the step it is given. */
export const lockfileJob = (names: JobNames, step: Step, settings: JobSettings) =>
  job(names, 'lockfile', settings, { RUNNER_STEP: JSON.stringify(step) });

export const agentJob = (names: JobNames, step: Step, settings: AgentSettings) =>
  job(
    names,
    'agent',
    settings,
    {
      RUNNER_STEP: JSON.stringify(step),
      ANTHROPIC_BASE_URL: settings.gatewayUrl,
      HANDBACK_URL: settings.handbackUrl,
    },
    {
      // No DNS: a query for a name of its choosing would be a way out. It knows the gateway's and the handback's
      // addresses, and asks a resolver that is not there for anything else, which fails at once.
      dnsPolicy: 'None',
      dnsConfig: { nameservers: ['127.0.0.1'] },
      hostAliases: settings.hosts,
    },
    [
      // Its job token, where the Agent SDK looks for a key, from the step's Secret: the spec names the Secret, never
      // the token. The gateway and the handback take it while the job runs; it is worth nothing once the job ends.
      {
        name: 'ANTHROPIC_API_KEY',
        valueFrom: { secretKeyRef: { name: secretName(names.job), key: TOKEN_KEY } },
      },
    ],
  );
