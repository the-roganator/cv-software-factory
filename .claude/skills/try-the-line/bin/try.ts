// A live try on the local cluster, begun and ended by one command each: `try begin <branch>`, `try status`, `try end`.
// Everything a try changes is recorded, as it was, in a state file under ~/.config/software-factory/ before the first
// change, so `try end` puts it back from that file alone, from any shell, after the session that began it has gone.
// It never starts or stops the line, never writes the store, and never touches website-images, scoreboard-images or
// flagd-images: the one image policy it changes is factory-images. The judgement (what to try, what to watch, a live
// try's terms) is the try-the-line skill's; this is its mechanical half. The cluster is reached through Ops
// (try-ops.ts), which the tests replace with a cluster of their own. The cluster's one holder is a lock beside the
// state (scripts/cluster-lock.ts): `begin` takes it for --holder, and `end` gives it back.
import { existsSync, mkdirSync, readFileSync, renameSync, rmSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir, hostname, userInfo } from 'node:os';
import { dirname, join } from 'node:path';
import type { Lock, LockState, Process } from '../../../../scripts/cluster-lock.ts';
import {
  claimLock,
  defaultLockPath,
  describeLock,
  readLock,
  removeLock,
  sayLock,
} from '../../../../scripts/cluster-lock.ts';

/** This repository's images, each with the Dockerfile that builds it. */
export const REGISTRY = 'ghcr.io/the-roganator/cv-software-factory';
export const IMAGES: Record<string, string> = {
  factory: 'apps/factory/Dockerfile',
  'factory-runner': 'apps/runner/Dockerfile',
  console: 'apps/console/Dockerfile',
  'factory-browser': 'apps/factory/Dockerfile.browser',
};
/** What `try begin` moves when not told: every deployment on the images the line's code is built into. */
const DEFAULT_IMAGES = new Set(['factory', 'factory-runner']);
/** The one policy a try changes; the other three are never written (docs/COMPONENTS/ADMISSION-CONTROL.md). */
export const POLICY = 'factory-images';
/** Where the try's pods can be: the factory's deployments, the line's runners and the harness's attack pods. */
export const NAMESPACES = ['factory', 'runners', 'red-team'] as const;
const MIGRATIONS = 'packages/store/migrations/';
/**
 * Where a try applies nothing, whatever the branch renders there (docs/COMPONENTS/ADMISSION-CONTROL.md): the app, the
 * answer key, the flags.
 */
const UNTOUCHED_NAMESPACES = new Set(['website', 'scoreboard', 'flagd', 'argocd']);
const VERSION = 2;

/** A Kubernetes object, as a render or the API gives it. */
export type K8sObject = {
  apiVersion: string;
  kind: string;
  metadata: { name: string; namespace?: string; annotations?: Record<string, string> } & Record<string, unknown>;
} & Record<string, unknown>;
export interface ObjectRef {
  apiVersion: string;
  kind: string;
  name: string;
  namespace?: string;
}
/** An object the try applied from the branch's render, with the live copy it replaced, or null when it added it. */
export interface Applied {
  ref: ObjectRef;
  before: K8sObject | null;
}

export interface Container {
  name: string;
  init: boolean;
  image: string;
}
export interface EnvVar {
  container: string;
  name: string;
  /** Its literal value, or undefined when it is set from a Secret or ConfigMap. */
  value?: string;
  fromRef: boolean;
}
export interface Deployment {
  name: string;
  containers: Container[];
  env: EnvVar[];
  /** Whether its latest spec is rolled out and every replica available. */
  rolledOut: boolean;
}
export interface Workload {
  namespace: string;
  kind: 'pod' | 'job';
  name: string;
  /** A pod its ReplicaSet replaces or its Job takes with it; anything else on a try's image is deleted. */
  owned: boolean;
  /** Every image it names and, for a pod, every image id its containers run. */
  images: string[];
}
export interface Root {
  syncPolicy: Record<string, unknown> | undefined;
  sync: string;
  health: string;
  /** Whether a sync operation is asked for or running: pausing root stops the next one, never this one. */
  syncing: boolean;
}
export interface Line {
  state: 'started' | 'stopped' | 'never';
  take: unknown;
  seq: number;
}

/** Everything the script reads and changes, and nothing else. */
export interface Ops {
  /** The process a hold of the cluster belongs to: the session's, or the terminal's shell. */
  holderProcess(): Process;
  /** Whether that process runs still. */
  processAlive(process: Process): boolean;
  root(): Root;
  pauseRoot(): void;
  setRootPolicy(policy: Record<string, unknown>): void;
  policies(): Record<string, string[]>;
  setFactoryImages(actions: string[]): void;
  deployments(): Deployment[];
  setImages(deployment: string, images: Record<string, string>): void;
  /** Sets each name to its value, and removes each one whose value is null, on one container. */
  setEnv(deployment: string, container: string, env: Record<string, string | null>): void;
  /** Waits, at most `seconds`, for the deployment's rollout; whether it finished. */
  rollout(deployment: string, seconds: number): boolean;
  workloads(): Workload[];
  remove(workload: Workload): void;
  line(): Line;
  workItemsSince(seq: number): string[];
  /** The full commit a branch names, or undefined. */
  commit(branch: string): string | undefined;
  /** The paths the commit changes against origin/main. */
  changed(commit: string): string[];
  /** The commit the branch left main at, which its render is compared with. */
  mergeBase(commit: string): string;
  /** The paths the commit adds against origin/main. */
  added(commit: string): string[];
  /** Every object of the root overlay (deploy/overlays/local) as the commit renders it. */
  render(commit: string): K8sObject[];
  /** The live object, or undefined when there is none. */
  getObject(ref: ObjectRef): K8sObject | undefined;
  applyObject(object: K8sObject): void;
  /** Replaces the live object whole with this copy of it. */
  replaceObject(object: K8sObject): void;
  deleteObject(ref: ObjectRef): void;
  /** The store's applied migrations, by number. Only read. */
  migrations(): Map<number, string>;
  hasLocal(ref: string): boolean;
  build(commit: string, dockerfile: string, ref: string): void;
  load(refs: string[]): void;
  /** The digest the node's containerd holds for a reference, or undefined when it holds none. */
  onNode(ref: string): string | undefined;
  /** Every reference the node's containerd holds to a digest: tags, digest references and the id k3d's import adds. */
  namedOnNode(digest: string): string[];
  tagOnNode(ref: string, as: string): void;
  removeFromNode(ref: string): void;
  removeLocal(ref: string): void;
  /** Whether the pid is a `try begin` still running (not whatever has the pid since). */
  alive(pid: number): boolean;
  sleep(ms: number): void;
  now(): Date;
  say(line: string): void;
}

export interface Moved {
  name: string;
  /** Each container the try repoints, with the image it had. */
  images: Record<string, string>;
  /** Each variable the try writes, with the value it had, or null when it had none. */
  /** `to` is the value it is set to, or, with `image`, empty: it follows that image to the try's reference. */
  env: { container: string; name: string; was: string | null; to: string; image?: string }[];
}
export interface State {
  version: number;
  phase: 'beginning' | 'open';
  holder: string;
  user: string;
  host: string;
  pid: number;
  began: string;
  branch: string;
  commit: string;
  tag: string;
  root: Record<string, unknown>;
  policies: Record<string, string[]>;
  line: Line;
  deployments: Moved[];
  /** Each image the try builds: its tag reference, and whether the Mac had it before the try. */
  images: { image: string; ref: string; existed: boolean }[];
  /** The digest references made on the node, which the deployments are pointed at. */
  nodeRefs: string[];
  /** Each object applied from the branch's render, in the order applied. */
  applied: Applied[];
  /** The copies of an --apply name that only a person may apply: recorded, printed, and checked by `try end`. */
  byHand: ByHand[];
}
/** A copy `--apply` leaves to a person, with the exact commands, which read the files written beside the state. */
export interface ByHand extends Applied {
  apply: string;
  undo: string;
}

export class Refused extends Error {}

function must<T>(value: T | undefined, what: string): T {
  if (value === undefined) throw new Error(`${what} is missing`);
  return value;
}

export function statePath(env: NodeJS.ProcessEnv = process.env): string {
  return env.TRY_STATE ?? join(homedir(), '.config', 'software-factory', 'try', 'state.json');
}

/** The open try's state, or undefined when none is open. A file that is not a try's is an error, never ignored. */
export function readState(path: string): State | undefined {
  let text: string;
  try {
    text = readFileSync(path, 'utf8');
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'ENOENT') return undefined;
    throw e;
  }
  let state: unknown;
  try {
    state = JSON.parse(text);
  } catch {
    throw new Refused(`${path} is not JSON: look at it, and remove it only once the cluster is shown back`);
  }
  const problem = shapeProblem(state);
  if (problem) throw new Refused(`${path} ${problem}: read it by hand`);
  return state as State;
}

const isString = (v: unknown): v is string => typeof v === 'string';
const isRecord = (v: unknown): v is Record<string, unknown> => typeof v === 'object' && v !== null && !Array.isArray(v);
const isStrings = (v: unknown): v is string[] => Array.isArray(v) && v.every(isString);

/** What is wrong with a state file's shape, or undefined when it is a try's, every field `try end` reads checked. */
function shapeProblem(v: unknown): string | undefined {
  if (!isRecord(v)) return 'is not an object';
  // A try begun before objects were applied has none: read as such, so it can still be ended.
  if (v.version === 1 && v.applied === undefined) v.applied = [];
  else if (v.version !== VERSION) return `is version ${String(v.version)}, not ${VERSION}`;
  for (const k of ['phase', 'holder', 'user', 'host', 'began', 'branch', 'commit', 'tag'] as const) {
    if (!isString(v[k])) return `lacks ${k}`;
  }
  if (v.phase !== 'beginning' && v.phase !== 'open') return `has phase ${String(v.phase)}`;
  if (typeof v.pid !== 'number') return 'lacks pid';
  if (!isRecord(v.root)) return 'lacks root';
  if (!isRecord(v.policies) || !Object.values(v.policies).every(isStrings)) return 'lacks policies';
  const line = v.line;
  if (
    !isRecord(line) ||
    !['started', 'stopped', 'never'].includes(String(line.state)) ||
    typeof line.seq !== 'number'
  ) {
    return 'lacks line';
  }
  if (!Array.isArray(v.deployments)) return 'lacks deployments';
  for (const d of v.deployments as unknown[]) {
    if (!isRecord(d) || !isString(d.name) || !isRecord(d.images) || !Object.values(d.images).every(isString)) {
      return 'has a deployment it cannot read';
    }
    if (!Array.isArray(d.env)) return `has ${d.name} without env`;
    for (const e of d.env as unknown[]) {
      if (!isRecord(e) || !isString(e.container) || !isString(e.name) || !isString(e.to))
        return `has a variable of ${d.name} it cannot read`;
      if (e.was !== null && !isString(e.was)) return `has a variable of ${d.name} it cannot read`;
      if (e.image !== undefined && !isString(e.image)) return `has a variable of ${d.name} it cannot read`;
    }
  }
  if (!Array.isArray(v.images)) return 'lacks images';
  for (const i of v.images as unknown[]) {
    if (!isRecord(i) || !isString(i.image) || !isString(i.ref) || typeof i.existed !== 'boolean')
      return 'has an image it cannot read';
  }
  if (!isStrings(v.nodeRefs)) return 'lacks nodeRefs';
  if (!Array.isArray(v.applied)) return 'lacks applied';
  for (const a of v.applied as unknown[]) {
    const ref = isRecord(a) ? a.ref : undefined;
    if (!isRecord(a) || !isRecord(ref) || !isString(ref.apiVersion) || !isString(ref.kind) || !isString(ref.name)) {
      return 'has an applied object it cannot read';
    }
    if (ref.namespace !== undefined && !isString(ref.namespace)) return 'has an applied object it cannot read';
    if (a.before !== null && !(isRecord(a.before) && isRecord(a.before.metadata))) {
      return `has ${ref.kind}/${ref.name} without what was there before`;
    }
  }
  // A state from before by-hand copies were recorded has none.
  if (v.byHand === undefined) v.byHand = [];
  if (!Array.isArray(v.byHand)) return 'lacks byHand';
  for (const b of v.byHand as unknown[]) {
    const ref = isRecord(b) ? b.ref : undefined;
    if (
      !isRecord(b) ||
      !isRecord(ref) ||
      !isString(ref.apiVersion) ||
      !isString(ref.kind) ||
      !isString(ref.name) ||
      (ref.namespace !== undefined && !isString(ref.namespace)) ||
      !isString(b.apply) ||
      !isString(b.undo)
    ) {
      return 'has a by-hand copy it cannot read';
    }
    if (b.before !== null && !(isRecord(b.before) && isRecord(b.before.metadata))) {
      return `has ${ref.kind}/${ref.name} by hand without what was there before`;
    }
  }
  return undefined;
}

/** Writes the state; `create` refuses if a try is already open, so two begins cannot both hold the cluster. */
export function writeState(path: string, state: State, create = false): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const text = `${JSON.stringify(state, null, 2)}\n`;
  if (create) {
    writeFileSync(path, text, { flag: 'wx', mode: 0o600 });
    return;
  }
  // Every later write replaces the file whole, so a crash leaves the old state or the new, never half of one.
  const temporary = `${path}.${process.pid}.tmp`;
  writeFileSync(temporary, text, { mode: 0o600 });
  renameSync(temporary, path);
}

const ours = (image: string): string | undefined => {
  if (!image.startsWith(`${REGISTRY}/`)) return undefined;
  const name = image.slice(REGISTRY.length + 1).split(/[@:]/)[0];
  return name !== undefined && name in IMAGES ? name : undefined;
};

export interface BeginOptions {
  branch: string;
  only: string[];
  env: string[];
  holder: string | undefined;
  byHand: boolean;
  /** Whether a stale lock (its holder's process ended) may be cleared and taken. */
  takeStale: boolean;
  /** Objects of the branch's render to apply, each `Kind/name` (every namespace it is in). */
  apply: string[];
}

/** An apiVersion's group, empty for a core kind: as Argo CD's tracking id and kubectl's resource names take it. */
export const groupOf = (apiVersion: string): string =>
  apiVersion.includes('/') ? (apiVersion.split('/')[0] ?? '') : '';

const refOf = (o: K8sObject): ObjectRef => ({
  apiVersion: o.apiVersion,
  kind: o.kind,
  name: o.metadata.name,
  ...(o.metadata.namespace ? { namespace: o.metadata.namespace } : {}),
});
export const describeRef = (r: ObjectRef): string => `${r.kind} ${r.namespace ? `${r.namespace}/` : ''}${r.name}`;
const keyOf = (r: ObjectRef): string => `${r.kind}/${r.namespace ?? ''}/${r.name}`;

/** What an object says, without what the API adds to it: compared between renders, and with what was there. */
function content(o: K8sObject): unknown {
  const { metadata, status: _, spec, ...rest } = o as K8sObject & { spec?: unknown };
  const { name, namespace, labels, annotations } = metadata as Record<string, unknown>;
  return {
    ...rest,
    ...(spec === undefined ? {} : { spec: withoutWritten(spec) }),
    metadata: { name, namespace, labels, annotations: ownAnnotations(annotations) },
  };
}

/** Annotations without what Argo CD, kubectl and the Deployment controller write themselves (the revision rises on
 * each template change). */
function ownAnnotations(annotations: unknown): Record<string, string> {
  const kept = { ...((annotations as Record<string, string> | undefined) ?? {}) };
  for (const k of Object.keys(kept)) {
    if (/^(argocd\.argoproj\.io|kubectl\.kubernetes\.io|deployment\.kubernetes\.io)\//.test(k)) delete kept[k];
  }
  return kept;
}

/** A spec whose pod template's annotations are its own: `kubectl rollout restart` writes `restartedAt` there, and
 * root's sync takes it off a copy `try end` put back, so a copy that differs from what was there only by it is back. */
function withoutWritten(spec: unknown): unknown {
  const template = (spec as { template?: { metadata?: Record<string, unknown> } } | null)?.template;
  if (!template?.metadata) return spec;
  const { annotations, ...metadata } = template.metadata;
  const own = ownAnnotations(annotations);
  const kept = { ...metadata, ...(Object.keys(own).length ? { annotations: own } : {}) };
  const { metadata: _, ...rest } = template;
  return { ...(spec as object), template: Object.keys(kept).length ? { ...rest, metadata: kept } : rest };
}

/** The object as it is put back: the live copy without what the API owns, so a replace takes it whole. */
export function restorable(o: K8sObject): K8sObject {
  const { status: _, ...rest } = o;
  const {
    resourceVersion: _r,
    uid: _u,
    creationTimestamp: _c,
    generation: _g,
    managedFields: _m,
    ...metadata
  } = o.metadata as Record<string, unknown>;
  return { ...rest, metadata } as K8sObject;
}

/** The render's object with root's tracking id, so root's prune removes it if `try end` never runs. */
function tracked(o: K8sObject): K8sObject {
  const group = groupOf(o.apiVersion);
  const id = `root:${group}/${o.kind}:${o.metadata.namespace ?? 'argocd'}/${o.metadata.name}`;
  return {
    ...o,
    metadata: { ...o.metadata, annotations: { ...o.metadata.annotations, 'argocd.argoproj.io/tracking-id': id } },
  };
}

/** Every object the branch's render adds or changes, and every one it drops, against main's. */
export function renderDiff(branch: K8sObject[], main: K8sObject[]): { differs: K8sObject[]; dropped: ObjectRef[] } {
  const mains = new Map(main.map((o) => [keyOf(refOf(o)), o]));
  const ours = new Set(branch.map((o) => keyOf(refOf(o))));
  const differs = branch.filter((o) => {
    const m = mains.get(keyOf(refOf(o)));
    return !m || !sameJSON(content(m), content(o));
  });
  return { differs, dropped: main.filter((o) => !ours.has(keyOf(refOf(o)))).map(refOf) };
}

/** Kinds `--apply` never takes: admission, the store's secrets and migrations, namespaces, CRDs, Argo CD's own. */
const NEVER_APPLIED = new Set([
  'Secret',
  'Namespace',
  'CustomResourceDefinition',
  'Job',
  'ImageValidatingPolicy',
  'ValidatingPolicy',
  'MutatingPolicy',
  'GeneratingPolicy',
  'DeletingPolicy',
  'ClusterPolicy',
  'Policy',
  'PolicyException',
  'ValidatingAdmissionPolicy',
  'ValidatingAdmissionPolicyBinding',
  'MutatingAdmissionPolicy',
  'MutatingAdmissionPolicyBinding',
  'ValidatingWebhookConfiguration',
  'MutatingWebhookConfiguration',
  'Application',
  'AppProject',
]);
/** The only cluster-wide kinds a try applies: a new worker's own RBAC. */
const CLUSTER_KINDS = new Set(['ClusterRole', 'ClusterRoleBinding']);

/** Why `--apply` refuses an object, or undefined when a try may apply it and put it back. */
export function unappliable(o: K8sObject): string | undefined {
  if (NEVER_APPLIED.has(o.kind)) return `is a ${o.kind}, which a try never applies (by hand, as the skill says)`;
  const ns = o.metadata.namespace;
  if (!ns) return CLUSTER_KINDS.has(o.kind) ? undefined : 'is cluster-wide, which a try never applies';
  if (UNTOUCHED_NAMESPACES.has(ns)) return `is in ${ns}, where a try applies nothing`;
  return undefined;
}

/** The objects `--apply` names in the branch's render, each refused where a try applies nothing. */
export function chooseApplied(render: K8sObject[], names: string[]): { chosen: K8sObject[]; left: K8sObject[] } {
  const chosen: K8sObject[] = [];
  const left: K8sObject[] = [];
  for (const spec of names) {
    const m = /^([A-Za-z]+)\/([a-z0-9.-]+)$/.exec(spec);
    if (!m) throw new Refused(`--apply ${spec}: write it <Kind>/<name>, as the render names it`);
    const found = render.filter((o) => o.kind === m[1] && o.metadata.name === m[2]);
    if (!found.length) throw new Refused(`--apply ${spec}: the branch's render has no ${m[1]} ${m[2]}`);
    // The copies the allow-list takes are applied; the rest of the name is left to a person, recorded. A name with
    // no copy it takes is refused whole.
    const allowed = found.filter((o) => !unappliable(o));
    if (!allowed.length) {
      throw new Refused(found.map((o) => `--apply ${spec}: ${describeRef(refOf(o))} ${unappliable(o)}`).join('\n'));
    }
    for (const o of found) {
      const into = allowed.includes(o) ? chosen : left;
      if (!into.includes(o)) into.push(o);
    }
  }
  return { chosen, left };
}

/** The cluster every try is on. */
export const CONTEXT = 'k3d-software-factory';

/** The resource kubectl names an object's kind by: `rolebinding.rbac.authorization.k8s.io`, `serviceaccount`. */
export const kubectlResource = (r: ObjectRef): string => {
  const group = groupOf(r.apiVersion);
  return `${r.kind.toLowerCase()}${group ? `.${group}` : ''}`;
};

/** A word as a shell reads it back unchanged, for the commands printed for a person to run. */
const quoted = (word: string): string => (/^[\w@%+=:,./-]+$/.test(word) ? word : `'${word.replaceAll("'", "'\\''")}'`);

/** A by-hand copy's files beside the state, and the exact commands that apply it and put it back. */
export function byHandEntry(
  dir: string,
  o: K8sObject,
  before: K8sObject | null,
): { entry: ByHand; files: Record<string, unknown> } {
  const ref = refOf(o);
  const base = join(dir, `${o.kind}.${ref.namespace ?? '-'}.${ref.name}`);
  const k = `kubectl --context ${CONTEXT}`;
  const files: Record<string, unknown> = { [`${base}.json`]: tracked(o) };
  let undo = `${k} delete ${kubectlResource(ref)} ${ref.name}${ref.namespace ? ` -n ${ref.namespace}` : ''} --ignore-not-found`;
  // Replaced by delete and create (--force), as try end replaces its own, so a field the API will not change in place
  // (a RoleBinding's roleRef, a selector) does not stop either command.
  if (before) {
    files[`${base}.before.json`] = restorable(before);
    undo = `${k} replace --force -f ${quoted(`${base}.before.json`)}`;
  }
  const apply = before
    ? `${k} replace --force -f ${quoted(`${base}.json`)}`
    : `${k} apply --server-side --field-manager=try -f ${quoted(`${base}.json`)}`;
  return { entry: { ref, before, apply, undo }, files };
}

/** A Deployment as the try moves it, from a live or rendered object. */
export function asDeployment(o: K8sObject, rolledOut: boolean): Deployment {
  type C = { name: string; image: string; env?: { name: string; value?: string; valueFrom?: unknown }[] };
  const spec = (o.spec as { template: { spec: { initContainers?: C[]; containers: C[] } } }).template.spec;
  const all = [
    ...(spec.initContainers ?? []).map((c) => ({ ...c, init: true })),
    ...spec.containers.map((c) => ({ ...c, init: false })),
  ];
  return {
    name: o.metadata.name,
    containers: all.map((c) => ({ name: c.name, init: c.init, image: c.image })),
    env: all.flatMap((c) =>
      (c.env ?? []).map((e) => ({
        container: c.name,
        name: e.name,
        // The API leaves out an empty value: a variable with neither is set to ''.
        ...(e.valueFrom === undefined ? { value: e.value ?? '' } : {}),
        fromRef: e.valueFrom !== undefined,
      })),
    ),
    rolledOut,
  };
}

/** The copies left to a person, each with the commands, and, given the cluster, whether it is there now. */
function byHandLines(state: State, ops?: Ops): string[] {
  return [
    `By hand, which this try records but never applies (${state.byHand.length}); \`try end\` checks each is undone:`,
    ...state.byHand.flatMap((b) => {
      const now = ops ? (ops.getObject(b.ref) ? ' (there now)' : ' (not there now)') : '';
      return [`  ${describeRef(b.ref)}${now}`, `    apply: ${b.apply}`, `    undo:  ${b.undo}`];
    }),
  ];
}

/** One sentence for each migration the branch adds that the store does not hold as the branch names it. */
export function migrationWarnings(changed: string[], store: Map<number, string>): string[] {
  return changed.flatMap((path) => {
    const m = new RegExp(`^${MIGRATIONS}(\\d+)_(.+)\\.sql$`).exec(path);
    if (!m) return [];
    const [, digits = '', name = ''] = m;
    const number = Number(digits);
    const held = store.get(number);
    if (held === name) return [];
    if (held !== undefined) {
      return [
        `migration ${digits}_${name}: the store already holds ${number} as ${held}, so this one would never run there.`,
      ];
    }
    return [
      `migration ${digits}_${name} is not in the store: run there for the try, it records ${number} as applied, and if a different ${digits} merges first, main's ${digits} never runs on this store until schema_migrations is put right by hand.`,
    ];
  });
}

/** The moves a begin makes, worked out before anything changes. */
export function plan(
  deployments: Deployment[],
  options: Pick<BeginOptions, 'only' | 'env'> & { apply?: string[] },
): { moves: { name: string; containers: Record<string, string> }[]; env: Record<string, Record<string, string>> } {
  const byName = new Map(deployments.map((d) => [d.name, d]));
  for (const name of options.only) {
    const d = byName.get(name);
    if (!d) throw new Refused(`no deployment ${name} in factory (a try moves only the factory's)`);
    if (!d.containers.some((c) => ours(c.image))) throw new Refused(`${name} runs none of this repository's images`);
  }
  // Told only what to apply, a try moves no deployment: the objects are the try.
  const chosen = options.only.length
    ? options.only.map((n) => byName.get(n) as Deployment)
    : options.apply?.length
      ? []
      : deployments.filter((d) => d.containers.some((c) => DEFAULT_IMAGES.has(ours(c.image) ?? '')));
  const moves = chosen.map((d) => ({
    name: d.name,
    containers: Object.fromEntries(
      d.containers.flatMap((c) => {
        const image = ours(c.image);
        return image ? [[c.name, image]] : [];
      }),
    ),
  }));
  const env: Record<string, Record<string, string>> = {};
  for (const spec of options.env) {
    const m = /^([a-z0-9-]+):([A-Za-z_][A-Za-z0-9_]*)=(.*)$/s.exec(spec);
    if (!m) throw new Refused(`--env ${spec}: write it <deployment>:<NAME>=<value>`);
    const [, name = '', key = '', value = ''] = m;
    const d = byName.get(name);
    if (!d) throw new Refused(`--env ${spec}: no deployment ${name} in factory`);
    if (!d.containers.some((c) => c.name === name && !c.init)) {
      throw new Refused(`--env ${spec}: ${name} has no container ${name} to set it on`);
    }
    if (d.env.some((e) => e.container === name && e.name === key && e.fromRef)) {
      throw new Refused(`--env ${spec}: ${key} is set from a Secret or ConfigMap there; a try leaves those alone`);
    }
    env[name] = { ...env[name], [key]: value };
  }
  return { moves, env };
}

/** Whether an image is one a try made: a local- tag, or one of this try's references or digests. */
function tryImage(image: string, state: State | undefined): boolean {
  if (/:local-[0-9a-f]+(@|$)/.test(image)) return true;
  if (!state) return false;
  const digests = state.nodeRefs.map((r) => r.slice(r.indexOf('@') + 1));
  return (
    state.images.some((i) => image === i.ref) ||
    state.nodeRefs.includes(image) ||
    digests.some((d) => image === d || image.endsWith(`@${d}`))
  );
}

function sameJSON(a: unknown, b: unknown): boolean {
  const canon = (v: unknown): unknown =>
    v && typeof v === 'object' && !Array.isArray(v)
      ? Object.fromEntries(
          Object.entries(v as Record<string, unknown>)
            .sort(([x], [y]) => x.localeCompare(y))
            .map(([k, w]) => [k, canon(w)]),
        )
      : Array.isArray(v)
        ? v.map(canon)
        : v;
  return JSON.stringify(canon(a)) === JSON.stringify(canon(b));
}

/** Whether something already says a try is open, by this script or by hand; each reason, or none. */
function openTry(ops: Ops): string[] {
  const reasons: string[] = [];
  const root = ops.root();
  if (!root.syncPolicy?.automated) reasons.push('Argo CD root is paused (a try by hand?)');
  for (const [name, actions] of Object.entries(ops.policies())) {
    if (!sameJSON(actions, ['Deny'])) reasons.push(`${name} is on ${JSON.stringify(actions)}, not [Deny]`);
  }
  for (const w of ops.workloads()) {
    const local = w.images.filter((i) => tryImage(i, undefined));
    if (local.length) reasons.push(`${w.kind} ${w.namespace}/${w.name} runs ${local.join(', ')}`);
  }
  return reasons;
}

/** Takes the cluster's lock for the holder, or refuses; whether this call took it (it was not theirs already). */
function takeLock(ops: Ops, lockPath: string, options: BeginOptions): boolean {
  const holder = options.holder;
  if (!holder) throw new Refused('name yourself: --holder <your key> (TRY_HOLDER), the key your session goes by');
  const state = readLock(lockPath, (p) => ops.processAlive(p));
  if (state.kind === 'unreadable') throw new Refused(sayLock(state, lockPath));
  if (state.kind === 'held' && state.lock.holder !== holder) {
    if (state.live) {
      throw new Refused(
        `the cluster is held by ${describeLock(state.lock)}: theirs until they give it back (\`try end\`)`,
      );
    }
    if (!options.takeStale) {
      throw new Refused(
        `the cluster's lock names ${describeLock(state.lock)}, whose process has ended: \`try end\` clears it, or begin with --take-stale`,
      );
    }
    ops.say(`Clearing the stale lock of ${describeLock(state.lock)}.`);
  }
  const me = ops.holderProcess();
  const lock: Lock = { holder, ...me, since: ops.now().toISOString(), host: hostname() };
  const claim = claimLock(lockPath, lock, state.kind === 'held' ? state.lock : undefined);
  if (!claim.claimed) {
    throw new Refused(
      `another begin took the cluster just now${claim.holder ? `: ${describeLock(claim.holder)}` : ''}`,
    );
  }
  return state.kind !== 'held' || state.lock.holder !== holder;
}

export function begin(ops: Ops, path: string, options: BeginOptions, lockPath: string): void {
  const open = readState(path);
  if (open)
    throw new Refused(`a try is open: ${open.branch} since ${open.began}, by ${open.holder}. \`try end\` first`);
  const took = takeLock(ops, lockPath, options);
  try {
    opened(ops, path, options);
  } catch (e) {
    // Refused before the first change: the cluster is free again. Once the state is written, `try end` gives it back.
    if (took && !existsSync(path)) removeLock(lockPath);
    throw e;
  }
}

function opened(ops: Ops, path: string, options: BeginOptions): void {
  const already = openTry(ops);
  if (already.length) throw new Refused(`the cluster is not as main sets it:\n  ${already.join('\n  ')}`);
  const root = ops.root();
  if (root.sync !== 'Synced' || root.health !== 'Healthy') {
    throw new Refused(
      `Argo CD root is ${root.sync} and ${root.health}: begin from a cluster that is Synced and Healthy`,
    );
  }
  const commit = ops.commit(options.branch);
  if (!commit) throw new Refused(`no branch ${options.branch} here or on origin (git fetch?)`);
  const changed = ops.changed(commit);
  const deployChanged = changed.some((p) => p.startsWith('deploy/'));
  const render = deployChanged || options.apply.length ? ops.render(commit) : [];
  const { chosen: toApply, left: leftByHand } = chooseApplied(render, options.apply);
  // What the branch's render differs on that the try does not apply, which `try end` cannot put back: by hand.
  const unapplied: string[] = [];
  const { differs, dropped } = deployChanged
    ? renderDiff(render, ops.render(ops.mergeBase(commit)))
    : { differs: [] as K8sObject[], dropped: [] as ObjectRef[] };
  // A refused copy the branch does not change is main's already: nothing for a person to do.
  const byHandCopies = leftByHand.filter((o) => differs.includes(o));
  if (deployChanged) {
    unapplied.push(
      ...differs
        .filter((o) => !toApply.includes(o) && !leftByHand.includes(o))
        .map((o) => {
          const why = unappliable(o);
          return `${describeRef(refOf(o))} (${why ? `${why.replace(/^is /, '')}` : `--apply ${o.kind}/${o.metadata.name}`})`;
        }),
    );
    unapplied.push(...dropped.map((r) => `${describeRef(r)}, which the branch removes`));
  }
  unapplied.push(
    ...changed.filter((p) => p.startsWith(MIGRATIONS)).map((p) => `${p} (the skill's step 7: Martin's write)`),
  );
  if (unapplied.length && !options.byHand) {
    throw new Refused(
      `${options.branch} changes what this begin does not apply, which \`try end\` cannot put back:\n  ${unapplied.join('\n  ')}\n` +
        'name each object with --apply, or apply it as the skill says, list it in your undo list, and pass --by-hand',
    );
  }
  const addedFiles = changed.some((p) => p.startsWith(MIGRATIONS)) ? ops.added(commit) : [];
  const warnings = migrationWarnings(
    addedFiles,
    addedFiles.some((p) => p.startsWith(MIGRATIONS)) ? ops.migrations() : new Map(),
  );
  for (const w of warnings) ops.say(`Warning: ${w}`);
  // A Deployment the try adds is moved as a live one is, from its rendered copy.
  const live = ops.deployments();
  const liveNames = new Set(live.map((d) => d.name));
  const added = toApply
    .filter((o) => o.kind === 'Deployment' && o.metadata.namespace === 'factory' && !liveNames.has(o.metadata.name))
    .map((o) => asDeployment(o, true));
  const deployments = [...live, ...added];
  const { moves, env } = plan(deployments, options);
  const tag = `local-${commit.slice(0, 8)}`;
  const images = [...new Set(moves.flatMap((m) => Object.values(m.containers)))].sort();
  const byName = new Map(deployments.map((d) => [d.name, d]));

  // What each deployment had, before anything changes: its images, and every variable the try writes. A variable
  // that names an image the try replaces (the line's RUNNER_IMAGE) follows it to the new one.
  const recorded: Moved[] = [];
  for (const name of new Set([...moves.map((m) => m.name), ...Object.keys(env)])) {
    const d = byName.get(name) as Deployment;
    const move = moves.find((m) => m.name === name);
    const was = Object.fromEntries(d.containers.filter((c) => move?.containers[c.name]).map((c) => [c.name, c.image]));
    const vars: Moved['env'] = [];
    for (const e of d.env) {
      if (e.fromRef || !e.value) continue;
      const image = ours(e.value);
      const from = d.containers.find((c) => c.image === e.value && move?.containers[c.name]);
      if (image && from && images.includes(image))
        vars.push({ container: e.container, name: e.name, was: e.value, to: '', image });
    }
    for (const [key, value] of Object.entries(env[name] ?? {})) {
      const current = d.env.find((e) => e.container === name && e.name === key);
      const i = vars.findIndex((v) => v.container === name && v.name === key);
      if (i >= 0) vars.splice(i, 1);
      vars.push({ container: name, name: key, was: current?.value ?? null, to: value });
    }
    recorded.push({ name, images: was, env: vars });
  }

  const me = userInfo().username;
  const state: State = {
    version: VERSION,
    phase: 'beginning',
    holder: options.holder ?? me,
    user: me,
    host: hostname(),
    pid: process.pid,
    began: ops.now().toISOString(),
    branch: options.branch,
    commit,
    tag,
    root: root.syncPolicy as Record<string, unknown>,
    policies: ops.policies(),
    line: ops.line(),
    deployments: recorded,
    images: images.map((image) => {
      const ref = `${REGISTRY}/${image}:${tag}`;
      return { image, ref, existed: ops.hasLocal(ref) };
    }),
    nodeRefs: [],
    applied: toApply.map((o) => ({ ref: refOf(o), before: ops.getObject(refOf(o)) ?? null })),
    byHand: [],
  };
  const byHandFiles: Record<string, unknown> = {};
  for (const o of byHandCopies) {
    const { entry, files } = byHandEntry(join(dirname(path), 'by-hand'), o, ops.getObject(refOf(o)) ?? null);
    state.byHand.push(entry);
    Object.assign(byHandFiles, files);
  }
  try {
    writeState(path, state, true);
  } catch (e) {
    if ((e as NodeJS.ErrnoException).code === 'EEXIST') throw new Refused('another begin wrote its state first');
    throw e;
  }
  // The files the by-hand commands read, before anything changes: if they cannot be written, nothing has, and the
  // state goes with them.
  try {
    if (state.byHand.length) mkdirSync(join(dirname(path), 'by-hand'), { recursive: true, mode: 0o700 });
    for (const [file, o] of Object.entries(byHandFiles)) {
      writeFileSync(file, `${JSON.stringify(o, null, 2)}\n`, { mode: 0o600 });
    }
  } catch (e) {
    rmSync(join(dirname(path), 'by-hand'), { recursive: true, force: true });
    unlinkSync(path);
    throw e;
  }
  ops.say(`Recorded what the try changes in ${path}. From here, \`try end\` puts it back.`);
  if (state.byHand.length) ops.say(byHandLines(state).join('\n'));

  // The images, built from the branch, loaded onto the node, and each found there by its tag before any deployment
  // is pointed at it. Deployments are pointed at a digest reference made from it, which admission's digest-only rules
  // take as they take main's.
  for (const i of state.images) {
    if (!i.existed) ops.build(commit, must(IMAGES[i.image], `${i.image}'s Dockerfile`), i.ref);
  }
  if (state.images.length) ops.load(state.images.map((i) => i.ref));
  const to: Record<string, string> = {};
  for (const i of state.images) {
    const digest = ops.onNode(i.ref);
    if (!digest) throw new Refused(`${i.ref} is not on the node after loading it: nothing is pointed at it`);
    // Removing the try's image from the node removes every name its digest has, so it must be no image main runs.
    if (recorded.some((d) => Object.values(d.images).some((was) => was.endsWith(`@${digest}`)))) {
      throw new Refused(`${i.ref} is the image main runs (${digest}): there is nothing to try`);
    }
    to[i.image] = `${REGISTRY}/${i.image}@${digest}`;
  }
  state.nodeRefs = Object.values(to);
  writeState(path, state);
  const at = (image: string): string => must(to[image], `${image}'s reference on the node`);
  for (const i of state.images) ops.tagOnNode(i.ref, at(i.image));
  for (const i of state.images) {
    if (!ops.onNode(at(i.image))) throw new Refused(`${at(i.image)} is not on the node: nothing is pointed at it`);
  }

  ops.pauseRoot();
  ops.say('Argo CD root paused.');
  // A sync already running (the one `try end` starts by giving root its policy back) goes on writing main's copies:
  // wait it out before anything is pointed, or it puts what the try points back under it.
  waitForSync(ops);
  ops.setFactoryImages(['Audit']);
  ops.say(`${POLICY} on Audit; the other policies untouched.`);
  // After root is paused, whose prune would take an added object straight away; before the deployments are pointed,
  // since a rendered Deployment names main's images.
  for (const o of toApply) {
    // A changed object is replaced whole, so a field the branch drops is gone for the try, as it will be after merge.
    if (state.applied.find((x) => keyOf(x.ref) === keyOf(refOf(o)))?.before) ops.replaceObject(tracked(o));
    else ops.applyObject(tracked(o));
    const a = state.applied.find((x) => keyOf(x.ref) === keyOf(refOf(o)));
    ops.say(`${a?.before ? 'Changed' : 'Added'} ${describeRef(refOf(o))} from the branch's render.`);
  }
  for (const d of recorded) {
    const move = moves.find((m) => m.name === d.name);
    if (move)
      ops.setImages(d.name, Object.fromEntries(Object.entries(move.containers).map(([c, image]) => [c, at(image)])));
    const byContainer = new Map<string, Record<string, string>>();
    for (const v of d.env) {
      const value = v.image ? at(v.image) : v.to;
      byContainer.set(v.container, { ...byContainer.get(v.container), [v.name]: value });
    }
    for (const [container, vars] of byContainer) ops.setEnv(d.name, container, vars);
  }
  const rollouts = ops.now().getTime() + 600_000;
  for (const d of recorded) {
    if (!ops.rollout(d.name, left(ops, rollouts)))
      throw new Refused(`${d.name} did not roll out within ten minutes of the first: \`try end\` puts it back`);
    // A deployment the try only sets a variable on (`--env` beside `--apply`, without `--only`) keeps main's images.
    const on = Object.keys(d.images).length ? state.tag : "main's images";
    ops.say(`${d.name} on ${on}${d.env.length ? `, with ${d.env.map((v) => v.name).join(', ')}` : ''}.`);
  }
  // A sync that started as root was paused (Argo CD read the policy before the pause) writes past the wait above.
  const back = movedBack(ops, state);
  if (back.length) {
    throw new Refused(
      `put back since this begin pointed it, by Argo CD or by hand:\n  ${back.join('\n  ')}\n\`try end\`, then begin again`,
    );
  }
  state.phase = 'open';
  writeState(path, state);
  ops.say(
    `The try of ${options.branch} (${commit.slice(0, 8)}) is open. \`try status\` says what it changed; \`try end\` puts it all back.`,
  );
}

/** How long a begin waits for a sync of root's that was running when it paused root. */
const SYNC_WAIT_MS = 300_000;

/** How long root must show no sync, read at either end, to count as quiet: Argo CD publishes a sync it has taken up a
 * moment after it takes it up, so one read alone can miss one. */
const QUIET_MS = 10_000;

/** Whether root shows no sync now and still none once QUIET_MS has passed. */
function quiet(ops: Ops): boolean {
  if (ops.root().syncing) return false;
  ops.sleep(QUIET_MS);
  return !ops.root().syncing;
}

function waitForSync(ops: Ops): void {
  const deadline = ops.now().getTime() + SYNC_WAIT_MS;
  let waited = false;
  while (!quiet(ops)) {
    if (!waited) {
      ops.say("Waiting for Argo CD root's sync to finish: pausing root stops the next, not one already running.");
      waited = true;
    }
    if (ops.now().getTime() >= deadline) {
      throw new Refused(
        "Argo CD root is still syncing five minutes after it was paused: nothing is pointed at the try's images. `try end` puts back what was changed",
      );
    }
    ops.sleep(5_000);
  }
  if (waited) ops.say("Argo CD root's sync is over.");
}

/** Whether an image is one this try pointed a deployment at: its own digest references, never another try's. */
const pointed = (image: string | undefined, state: State): boolean =>
  image !== undefined && state.nodeRefs.includes(image);

/** Each change the try made to a deployment that is not there now: put back by Argo CD or by hand, not by `try end`. */
export function movedBack(ops: Ops, state: State): string[] {
  const live = new Map(ops.deployments().map((d) => [d.name, d]));
  return state.deployments.flatMap((moved) => {
    const d = live.get(moved.name);
    if (!d) return [`${moved.name} is gone`];
    const images = Object.keys(moved.images).flatMap((name) => {
      const image = d.containers.find((c) => c.name === name)?.image;
      return pointed(image, state) ? [] : [`${d.name}'s ${name} is on ${image ?? 'nothing'}, not the try's`];
    });
    const vars = moved.env.flatMap((v) => {
      const value = d.env.find((e) => e.container === v.container && e.name === v.name)?.value;
      const kept = v.image ? pointed(value, state) : value === v.to;
      return kept ? [] : [`${d.name}'s ${v.container} has ${v.name}=${value ?? '(unset)'}, not the try's`];
    });
    return [...images, ...vars];
  });
}

/** Seconds to a deadline, at least one, so a rollout past it is asked once and not waited for. */
const left = (ops: Ops, deadline: number): number => Math.max(1, Math.ceil((deadline - ops.now().getTime()) / 1000));

const nodeDigests = (state: State): string[] => state.nodeRefs.map((r) => r.slice(r.indexOf('@') + 1));
/** The digests of the images main ran where the try moved: no name of theirs is ever removed from the node. */
const mainDigests = (state: State): Set<string> =>
  new Set(
    state.deployments.flatMap((d) =>
      Object.values(d.images).flatMap((i) => (i.includes('@') ? [i.slice(i.indexOf('@') + 1)] : [])),
    ),
  );

/** Each way the cluster is not yet as the state recorded it; none when it is back. */
export function notBack(ops: Ops, state: State): string[] {
  const wrong: string[] = [];
  const root = ops.root();
  if (!sameJSON(root.syncPolicy, state.root))
    wrong.push(`Argo CD root's sync policy is ${JSON.stringify(root.syncPolicy ?? null)}`);
  if (root.sync !== 'Synced' || root.health !== 'Healthy')
    wrong.push(`Argo CD root is ${root.sync} and ${root.health}`);
  // A sync the policy just started still writes main's copies: the cluster is not settled until it ends.
  if (root.syncing) wrong.push('Argo CD root is still syncing');
  const policies = ops.policies();
  for (const [name, actions] of Object.entries(state.policies)) {
    if (!sameJSON(policies[name], actions))
      wrong.push(`${name} is on ${JSON.stringify(policies[name] ?? null)}, was ${JSON.stringify(actions)}`);
  }
  for (const a of state.applied) {
    const now = ops.getObject(a.ref);
    if (!a.before && now) wrong.push(`${describeRef(a.ref)}, which the try added, is still there`);
    if (a.before && (!now || !sameJSON(content(now), content(a.before)))) {
      wrong.push(`${describeRef(a.ref)} is not as it was before the try`);
    }
  }
  for (const b of state.byHand) {
    const now = ops.getObject(b.ref);
    if (!b.before && now) wrong.push(`${describeRef(b.ref)}, applied by hand, is still there: ${b.undo}`);
    if (b.before && (!now || !sameJSON(content(now), content(b.before)))) {
      wrong.push(`${describeRef(b.ref)}, changed by hand, is not as it was: ${b.undo}`);
    }
  }
  const deployments = new Map(ops.deployments().map((d) => [d.name, d]));
  for (const moved of state.deployments) {
    const d = deployments.get(moved.name);
    if (!d) continue;
    for (const c of d.containers) if (tryImage(c.image, state)) wrong.push(`${d.name}'s ${c.name} is on ${c.image}`);
    // A variable main sets is main's again once root is Synced; one it does not set is checked to be gone.
    for (const v of moved.env) {
      if (v.was !== null) continue;
      const now = d.env.find((e) => e.container === v.container && e.name === v.name);
      if (now) wrong.push(`${d.name}'s ${v.container} still has ${v.name}=${now.value ?? '(from a ref)'}`);
    }
    for (const e of d.env)
      if (e.value && tryImage(e.value, state)) wrong.push(`${d.name}'s ${e.container} has ${e.name}=${e.value}`);
    if (!d.rolledOut) wrong.push(`${d.name} has not finished rolling out`);
  }
  for (const w of ops.workloads()) {
    const local = w.images.filter((i) => tryImage(i, state));
    if (local.length) wrong.push(`${w.kind} ${w.namespace}/${w.name} runs ${[...new Set(local)].join(', ')}`);
  }
  for (const ref of state.images.map((i) => i.ref)) if (ops.onNode(ref)) wrong.push(`${ref} is still on the node`);
  const keep = mainDigests(state);
  for (const digest of nodeDigests(state).filter((d) => !keep.has(d))) {
    for (const name of ops.namedOnNode(digest)) wrong.push(`${name} (${digest}) is still on the node`);
  }
  for (const i of state.images) if (!i.existed && ops.hasLocal(i.ref)) wrong.push(`${i.ref} is still on the Mac`);
  return wrong;
}

export interface EndOptions {
  timeoutSeconds: number;
}

/**
 * After a try is put back, or when none is open: gives the lock back, and says so. With no try open, a lock is given
 * back when it is this session's (a begin stopped between taking it and recording the state), and a stale one is
 * cleared when `clearStale`; another session's live lock is left to it.
 */
function giveBack(ops: Ops, lockPath: string, ended: State | undefined, clearStale = true): void {
  const lock: LockState = readLock(lockPath, (p) => ops.processAlive(p));
  if (lock.kind === 'free') return;
  if (lock.kind === 'unreadable') {
    ops.say(`${sayLock(lock, lockPath)} Left as it is: remove it by hand once you know no one holds the cluster.`);
    return;
  }
  const me = ops.holderProcess();
  const mine = lock.lock.host === hostname() && lock.lock.pid === me.pid && lock.lock.started === me.started;
  if (!ended && mine) {
    removeLock(lockPath);
    ops.say(
      `The cluster is given back: no try is open, and the lock of ${describeLock(lock.lock)} was this session's.`,
    );
    return;
  }
  if (!ended && !lock.live && !clearStale) return;
  if (ended || !lock.live) {
    removeLock(lockPath);
    ops.say(
      `The cluster is given back: the lock of ${describeLock(lock.lock)} is removed${lock.live ? '' : ' (it was stale)'}.`,
    );
    return;
  }
  ops.say(
    `${sayLock(lock, lockPath)} No try is open: it is theirs to give back, by \`try end\` from that session, and it is stale once that session ends.`,
  );
}

/** Puts back everything the state recorded; whether all of it is back (and the state file gone). */
export function end(ops: Ops, path: string, options: EndOptions, lockPath: string): boolean {
  const state = readState(path);
  if (!state) {
    ops.say('No try is open.');
    giveBack(ops, lockPath, undefined);
    return true;
  }
  if (state.phase === 'beginning' && state.host === hostname() && state.pid !== process.pid && ops.alive(state.pid)) {
    throw new Refused(
      `the begin that opened this try is still running (pid ${state.pid}): let it finish, or stop it, first`,
    );
  }
  const moved = new Set(state.deployments.map((d) => d.name));
  let line: Line | undefined;
  try {
    line = ops.line();
  } catch (e) {
    // Whether the line is started matters only when the try moved it: then nothing is put back unknowing.
    if (moved.has('line')) {
      throw new Refused(
        `the store cannot be read, so whether the line is started is not known: ${(e as Error).message}`,
      );
    }
    ops.say(`The store cannot be read (${(e as Error).message}); putting back without the line's state.`);
  }
  if (moved.has('line') && line?.state === 'started') {
    throw new Refused(
      "the line is started, on the try's images: stop it first, which only Martin's command line writes,\n" +
        '  make stop-the-line KUBECTL="kubectl --context k3d-software-factory" REASON="putting a try back"\n' +
        'then run `try end` again. Nothing has been changed.',
    );
  }
  ops.say(
    `Putting back the try of ${state.branch} (${state.commit.slice(0, 8)}), begun ${state.began} by ${state.holder}.`,
  );

  // Runner Jobs and attack pods on the try's images go first: once factory-images is on Deny again, nothing on them
  // would be admitted, and none is a deployment's to replace.
  for (const w of ops.workloads()) {
    if (!w.owned && w.images.some((i) => tryImage(i, state))) {
      try {
        ops.remove(w);
        ops.say(`Deleted ${w.kind} ${w.namespace}/${w.name}.`);
      } catch (e) {
        ops.say(
          `Could not delete ${w.kind} ${w.namespace}/${w.name} (${(e as Error).message}); the check below says if it is still there.`,
        );
      }
    }
  }
  // Read again just before anything a started line would run on is changed: the first read was a while ago.
  if (moved.has('line') && ops.line().state === 'started') {
    throw new Refused(
      "the line was started while the try's runner Jobs were deleted: stop it, and run `try end` again. Only those Jobs are changed.",
    );
  }
  // Each object the try applied: an added one deleted, a changed one put back whole, last applied first.
  for (const a of [...state.applied].reverse()) {
    try {
      if (!a.before) ops.deleteObject(a.ref);
      else if (ops.getObject(a.ref)) ops.replaceObject(restorable(a.before));
      else ops.applyObject(restorable(a.before));
      ops.say(`${a.before ? 'Put back' : 'Deleted'} ${describeRef(a.ref)}.`);
    } catch (e) {
      ops.say(
        `Could not put back ${describeRef(a.ref)} (${(e as Error).message}); the check below says if it is not back.`,
      );
    }
  }
  // Each deployment back on the images it had, then each variable as it was: the images first, so the rollout the
  // variables make runs main's image, which Deny admits.
  const removed = new Set(state.applied.filter((a) => !a.before && a.ref.kind === 'Deployment').map((a) => a.ref.name));
  const current = new Map(
    ops
      .deployments()
      .filter((d) => !removed.has(d.name))
      .map((d) => [d.name, d]),
  );
  for (const d of state.deployments) {
    const now = current.get(d.name);
    if (!now) continue;
    const images = Object.fromEntries(
      Object.entries(d.images).filter(([c, was]) => now.containers.find((x) => x.name === c)?.image !== was),
    );
    if (Object.keys(images).length) ops.setImages(d.name, images);
    const byContainer = new Map<string, Record<string, string | null>>();
    for (const v of d.env) {
      const value = now.env.find((e) => e.container === v.container && e.name === v.name)?.value ?? null;
      if (value !== v.was) byContainer.set(v.container, { ...byContainer.get(v.container), [v.name]: v.was });
    }
    for (const [container, vars] of byContainer) ops.setEnv(d.name, container, vars);
    if (Object.keys(images).length || byContainer.size) {
      ops.say(
        `${d.name}: ${Object.keys(images).length ? 'images' : ''}${Object.keys(images).length && byContainer.size ? ' and ' : ''}${byContainer.size ? 'env' : ''} as they were.`,
      );
    }
  }
  // Every wait shares the one deadline, so factory-images is on Audit no longer than --timeout says.
  const deadline = ops.now().getTime() + options.timeoutSeconds * 1000;
  for (const d of state.deployments) {
    if (current.has(d.name) && !ops.rollout(d.name, left(ops, deadline))) ops.say(`${d.name} has not rolled out yet.`);
  }
  if (!sameJSON(ops.policies()[POLICY], state.policies[POLICY])) {
    ops.setFactoryImages(must(state.policies[POLICY], `the recorded ${POLICY}`));
    ops.say(`${POLICY} back on ${JSON.stringify(state.policies[POLICY])}.`);
  }
  if (!sameJSON(ops.root().syncPolicy, state.root)) {
    ops.setRootPolicy(state.root);
    ops.say('Argo CD root has its sync policy back.');
  }
  // Every name the node holds for the try's digests (a begin stopped before it recorded them has only the tags).
  // Main's digests are left alone: a begin refused for building main's very image recorded its tag, not a digest.
  const keep = mainDigests(state);
  const digests = new Set([...nodeDigests(state), ...state.images.flatMap((i) => ops.onNode(i.ref) ?? [])]);
  for (const i of state.images) if (ops.onNode(i.ref)) ops.removeFromNode(i.ref);
  for (const digest of digests) {
    if (!keep.has(digest)) for (const name of ops.namedOnNode(digest)) ops.removeFromNode(name);
  }
  for (const i of state.images) if (!i.existed && ops.hasLocal(i.ref)) ops.removeLocal(i.ref);

  // Back only once it is back still a moment later: the sync root's policy starts may not show yet at the first read.
  const settled = (): string[] => {
    const first = notBack(ops, state);
    if (first.length) return first;
    ops.sleep(QUIET_MS);
    return notBack(ops, state);
  };
  let wrong = settled();
  // What is wrong by hand only a person puts right: no use waiting on it.
  const waiting = (w: string[]): boolean => w.some((x) => !/, (applied|changed) by hand, /.test(x));
  while (wrong.length && waiting(wrong) && ops.now().getTime() < deadline) {
    ops.sleep(10_000);
    wrong = settled();
  }
  if (wrong.length) {
    ops.say(
      `Not back after ${options.timeoutSeconds}s; the state is kept, and \`try end\` can be run again:\n  ${wrong.join('\n  ')}`,
    );
    return false;
  }
  if (state.byHand.length) {
    ops.say(`By hand, each undone as expected: ${state.byHand.map((b) => describeRef(b.ref)).join(', ')}.`);
  }
  unlinkSync(path);
  rmSync(join(dirname(path), 'by-hand'), { recursive: true, force: true });
  ops.say(
    "Back as it was: root Synced and Healthy on its own policy, every image policy as recorded, no pod or Job on the try's images, its images off the node and the Mac.",
  );
  giveBack(ops, lockPath, state);
  if (line) report(ops, state, line);
  return true;
}

/** What only Martin acts on: the line, the take and the work items the try moved, read from the store. */
function report(ops: Ops, state: State, line: Line): void {
  ops.say(`The line is ${line.state} (it was ${state.line.state} when the try began); a try never starts or stops it.`);
  if (!sameJSON(line.take, state.line.take)) {
    ops.say(
      `The take is ${JSON.stringify(line.take)}, was ${JSON.stringify(state.line.take)}: Martin's to set back (make take-the-line).`,
    );
  }
  const items = ops.workItemsSince(state.line.seq);
  ops.say(
    items.length
      ? `Work items with events since seq ${state.line.seq}: ${items.join(', ')}; the store is now at seq ${line.seq}.`
      : `No work item has an event since seq ${state.line.seq}.`,
  );
}

export function status(ops: Ops, path: string, lockPath: string): void {
  ops.say(
    sayLock(
      readLock(lockPath, (p) => ops.processAlive(p)),
      lockPath,
    ),
  );
  const state = readState(path);
  if (!state) {
    const open = openTry(ops);
    ops.say(
      open.length
        ? `No try is open by this script, but:\n  ${open.join('\n  ')}`
        : 'No try is open; the cluster is as main sets it.',
    );
    // A live lock with no try: this session's is given back; another's is said whose to give back. A stale one stays.
    if (readLock(lockPath, (p) => ops.processAlive(p)).kind === 'held') giveBack(ops, lockPath, undefined, false);
    return;
  }
  ops.say(
    `A try of ${state.branch} (${state.commit.slice(0, 8)}, ${state.tag}) is ${state.phase === 'open' ? 'open' : 'being begun, or its begin stopped part way'}.`,
  );
  ops.say(`Begun ${state.began} by ${state.holder} (${state.user} on ${state.host}, pid ${state.pid}).`);
  for (const d of state.deployments) {
    const vars = d.env.map((v) => `${v.name} (was ${v.was ?? 'unset'})`).join(', ');
    ops.say(`  ${d.name}: ${Object.keys(d.images).join(', ') || 'no image'} moved${vars ? `; ${vars}` : ''}`);
  }
  for (const a of state.applied) {
    ops.say(
      `  ${a.before ? 'changed' : 'added'}: ${describeRef(a.ref)}${a.before ? ' (its copy from before is in the state)' : ''}`,
    );
  }
  if (state.byHand.length) ops.say(byHandLines(state, ops).join('\n'));
  const back = state.phase === 'open' ? movedBack(ops, state) : [];
  if (back.length) {
    ops.say(
      `Put back since the begin, by Argo CD or by hand, so the try is not running as begun:\n  ${back.join('\n  ')}\n\`try end\`, then begin again.`,
    );
  }
  try {
    const added = ops.added(state.commit);
    if (added.some((p) => p.startsWith(MIGRATIONS))) {
      for (const w of migrationWarnings(added, ops.migrations())) ops.say(`Warning: ${w}`);
    }
  } catch (e) {
    ops.say(`The branch's migrations could not be compared with the store's: ${(e as Error).message}`);
  }
  ops.say(
    `Recorded: root ${JSON.stringify(state.root)}; ${POLICY} ${JSON.stringify(state.policies[POLICY])}; the line ${state.line.state} at seq ${state.line.seq}.`,
  );
  const wrong = notBack(ops, state);
  ops.say(
    wrong.length
      ? `Changed now:\n  ${wrong.join('\n  ')}`
      : 'Nothing is changed now: `try end` only removes the state.',
  );
}

export function parse(
  argv: string[],
): { command: 'begin'; options: BeginOptions } | { command: 'end'; options: EndOptions } | { command: 'status' } {
  const [command, ...rest] = argv;
  if (command === 'status' && !rest.length) return { command };
  if (command === 'end') {
    let timeoutSeconds = 600;
    for (let i = 0; i < rest.length; i++) {
      if (rest[i] === '--timeout' && /^\d+$/.test(rest[i + 1] ?? '')) timeoutSeconds = Number(rest[++i]);
      else throw new Refused(`try end: unknown ${rest[i]}`);
    }
    if (timeoutSeconds > 1200) throw new Refused('try end --timeout: 1200 seconds at most');
    return { command, options: { timeoutSeconds } };
  }
  if (command === 'begin') {
    const options: BeginOptions = {
      branch: '',
      only: [],
      env: [],
      holder: process.env.TRY_HOLDER,
      byHand: false,
      takeStale: false,
      apply: [],
    };
    const args = [...rest];
    const value = (flag: string): string => {
      const v = args.shift();
      if (v === undefined || v.startsWith('--')) throw new Refused(`${flag} takes a value`);
      return v;
    };
    for (let a = args.shift(); a !== undefined; a = args.shift()) {
      if (a === '--only') {
        options.only.push(...value(a).split(',').filter(Boolean));
      } else if (a === '--env') options.env.push(value(a));
      else if (a === '--holder') options.holder = value(a);
      else if (a === '--by-hand') options.byHand = true;
      else if (a === '--take-stale') options.takeStale = true;
      else if (a === '--apply') options.apply.push(...value(a).split(',').filter(Boolean));
      else if (!a.startsWith('--') && !options.branch) options.branch = a;
      else throw new Refused(`try begin: unknown ${a}`);
    }
    if (!options.branch) throw new Refused('try begin <branch>: which branch?');
    return { command, options };
  }
  throw new Refused(
    'usage: try begin <branch> [--only <deployment>[,…]]… [--env <deployment>:<NAME>=<value>]… [--apply <Kind>/<name>[,…]]… --holder <key> [--by-hand] [--take-stale]\n' +
      '       try status\n       try end [--timeout <seconds>]',
  );
}

export async function main(
  argv: string[],
  ops: Ops,
  path = statePath(),
  // The lock `make up` checks, wherever TRY_STATE puts the state: one cluster, one lock.
  lockPath = process.env.CLUSTER_LOCK ?? defaultLockPath(),
): Promise<number> {
  try {
    const command = parse(argv);
    if (command.command === 'begin') {
      try {
        begin(ops, path, command.options, lockPath);
      } catch (e) {
        const left = readState(path);
        if (left?.phase === 'beginning' && left.pid === process.pid && left.host === hostname())
          ops.say('The begin stopped part way: `try end` puts back what it changed.');
        throw e;
      }
    } else if (command.command === 'status') status(ops, path, lockPath);
    else return end(ops, path, command.options, lockPath) ? 0 : 1;
    return 0;
  } catch (e) {
    if (e instanceof Refused) {
      ops.say(e.message);
      return 2;
    }
    throw e;
  }
}
