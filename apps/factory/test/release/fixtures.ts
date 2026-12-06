/**
 * The app's Rollout and its AnalysisRuns, as Argo Rollouts writes them on the local cluster: 25% for three minutes,
 * then a step analysis; 50% for three minutes, then another; and a background analysis throughout. Each builder takes
 * the state a test needs and fills in the rest as the cluster has it.
 */
import { type AnalysisRun, analysisRunSchema, type Rollout, rolloutSchema } from '../../src/release/rollout.ts';

export const STABLE = '7fc778d748';
export const CANARY = '68ff668868';
export const digestOf = (hash: string) => `sha256:${hash.padEnd(64, '0')}`;
export const commitOf = (hash: string) => hash.padEnd(40, 'c');
/** The Rollout's revision when each version went out: the stable version, then the canary, the rollout after. */
export const revisionOf = (hash: string) => (hash === STABLE ? 3 : 4);
/** A release as the line names it: its hash and the Rollout's revision. */
export const releaseOf = (hash: string, revision = revisionOf(hash)) => `${hash}-${revision}`;

const STEPS = [
  { setWeight: 25 },
  { pause: { duration: '3m' } },
  { analysis: { templates: [{ templateName: 'website-step', clusterScope: true }] } },
  { setWeight: 50 },
  { pause: { duration: '3m' } },
  { analysis: { templates: [{ templateName: 'website-step', clusterScope: true }] } },
];

/** When the controller paused the canary for a run that ended Inconclusive, unless a test says. */
export const PAUSED_AT = '2026-10-10T23:05:00Z';

/** When an aborted Rollout's controller acted on the abort, unless a test says. */
export const ABORTED_AT = '2026-10-10T23:12:00Z';

export interface RolloutState {
  /** The version the spec asks for. */
  current: string;
  stable: string;
  /** The Rollout's revision: by default the one the current version went out at. */
  revision?: number;
  /** Whether the status is not yet written for the spec's latest generation. */
  behind?: boolean;
  stepIndex?: number;
  abort?: boolean;
  /** When the controller acted on the abort: by default, once it is aborted, a while ago. */
  abortedAt?: string;
  /** The canary's weight now; by default the weight of its step, or nought when aborted or done. */
  weight?: number;
  conditions?: { type: string; status: string; reason?: string; message?: string }[];
  /**
   * Why the controller paused the canary, as Argo Rollouts writes it: `InconclusiveAnalysisRun` when a run of it ended
   * Inconclusive, with `controllerPause` set beside it.
   */
  pausedFor?: string;
}

export function rollout(state: RolloutState): Rollout {
  return rolloutSchema.parse({
    apiVersion: 'argoproj.io/v1alpha1',
    kind: 'Rollout',
    metadata: {
      name: 'website',
      namespace: 'website',
      generation: 5,
      annotations: { 'rollout.argoproj.io/revision': String(state.revision ?? revisionOf(state.current)) },
    },
    spec: {
      replicas: 1,
      strategy: { canary: { canaryService: 'website-canary', stableService: 'website', steps: STEPS } },
      template: {
        spec: {
          containers: [
            { name: 'website', image: `ghcr.io/the-roganator/cv-worlds-worst-website@${digestOf(state.current)}` },
          ],
        },
      },
    },
    status: {
      observedGeneration: state.behind ? '4' : '5',
      currentPodHash: state.current,
      stableRS: state.stable,
      currentStepIndex: state.stepIndex ?? (state.current === state.stable ? STEPS.length : 0),
      ...(state.abort ? { abort: true, abortedAt: state.abortedAt ?? ABORTED_AT } : {}),
      canary: {
        weights: {
          canary: { podTemplateHash: state.current, weight: state.weight ?? 0 },
          stable: { podTemplateHash: state.stable, weight: 100 - (state.weight ?? 0) },
        },
      },
      conditions: state.conditions ?? [],
      ...(state.pausedFor
        ? { pauseConditions: [{ reason: state.pausedFor, startTime: PAUSED_AT }], controllerPause: true }
        : {}),
      phase: state.abort ? 'Degraded' : state.pausedFor ? 'Paused' : 'Progressing',
      ...(state.pausedFor ? { message: state.pausedFor } : {}),
    },
  });
}

type Phase = 'Running' | 'Successful' | 'Failed' | 'Error' | 'Inconclusive';

export interface RunState {
  /** By default as Argo names it: the release, the Rollout's revision, and the step's index. */
  name?: string;
  /** Kubernetes's id for it; by default one made from its name. */
  uid?: string;
  hash?: string;
  /** The Rollout's revision when it made the run: by default the one its version went out at. */
  revision?: number;
  stable?: string;
  /** A step run's index in the steps, or none for the background run. */
  step?: number;
  phase?: Phase;
  /** Each metric's phase and latest value, as Argo keeps it. */
  metrics?: Record<string, { phase?: Phase; value?: string; message?: string; failed?: number; inconclusive?: number }>;
  message?: string;
  created: string;
  completed?: string;
  terminate?: boolean;
}

const STEP_METRICS = {
  'enough-requests': { phase: 'Successful', value: '[223.5]' },
  errors: { phase: 'Successful', value: '[-0.0018]' },
  latency: { phase: 'Successful', value: '[-0.101]' },
  journeys: { phase: 'Successful' },
} as const;
const BACKGROUND_METRICS = {
  errors: { phase: 'Successful', value: '[-0.0003]' },
  latency: { phase: 'Successful', value: '[-0.095]' },
  journeys: { phase: 'Successful' },
} as const;
const CONDITIONS: Record<string, string> = {
  'enough-requests': 'result[0] >= 100',
  errors: 'len(result) == 0 || result[0] <= 0.01',
  latency: 'len(result) == 0 || result[0] <= 0',
};

export function run(state: RunState): AnalysisRun {
  const hash = state.hash ?? CANARY;
  const isStep = state.step !== undefined;
  const metrics = { ...(isStep ? STEP_METRICS : BACKGROUND_METRICS), ...state.metrics };
  const phase = state.phase ?? 'Successful';
  const revision = state.revision ?? revisionOf(hash);
  const name = state.name ?? `website-${hash}-${revision}${isStep ? `-${state.step}` : ''}`;
  return analysisRunSchema.parse({
    metadata: {
      name,
      uid: state.uid ?? `uid-${name}`,
      namespace: 'website',
      creationTimestamp: state.created,
      labels: {
        'rollout-type': isStep ? 'Step' : 'Background',
        'rollouts-pod-template-hash': hash,
        ...(isStep ? { 'step-index': String(state.step) } : {}),
      },
      annotations: { 'rollout.argoproj.io/revision': String(revision) },
      ownerReferences: [{ apiVersion: 'argoproj.io/v1alpha1', kind: 'Rollout', name: 'website', uid: 'u' }],
    },
    spec: {
      args: [
        { name: 'stable-hash', value: state.stable ?? STABLE },
        { name: 'canary-hash', value: hash },
      ],
      metrics: Object.keys(metrics).map((name) => ({
        name,
        ...(CONDITIONS[name] ? { successCondition: CONDITIONS[name] } : {}),
        failureLimit: isStep ? 0 : 1,
      })),
      ...(state.terminate ? { terminate: true } : {}),
    },
    status: {
      phase,
      startedAt: state.created,
      ...(state.completed ? { completedAt: state.completed } : {}),
      ...(state.message ? { message: state.message } : {}),
      metricResults: Object.entries(metrics).map(([name, m]) => ({
        name,
        phase: m.phase ?? 'Successful',
        count: 1,
        ...('failed' in m && m.failed !== undefined ? { failed: m.failed } : {}),
        ...('inconclusive' in m && m.inconclusive !== undefined ? { inconclusive: m.inconclusive } : {}),
        ...('message' in m && m.message ? { message: m.message } : {}),
        measurements: [
          {
            phase: m.phase ?? 'Successful',
            startedAt: state.created,
            finishedAt: state.completed ?? state.created,
            ...('value' in m && m.value ? { value: m.value } : {}),
            // As Argo Rollouts writes it, on the measurement as on the result.
            ...('message' in m && m.message ? { message: m.message } : {}),
          },
        ],
      })),
    },
  });
}
