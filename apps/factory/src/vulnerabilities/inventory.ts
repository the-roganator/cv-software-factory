/**
 * The list of what a repository runs or pins, worked out from a checkout of it: each item the daily scan reads, with the
 * file and line of the pin that brings it, where its alerts are located.
 *
 *     node apps/factory/src/vulnerabilities/inventory.ts <checkout> [--json]   the list, as a table or as JSON
 *     node apps/factory/src/vulnerabilities/inventory.ts --unlisted <checkout>  every pin the list does not read
 *
 * It reads, in this order, and lists an item once, at the first source that brings it:
 *
 * - each lockfile git tracks, at any depth, fixtures included: `pnpm-lock.yaml`, and a branch's `pnpm-lock.<name>.yaml`,
 *   as the lockfile gate reads them (gates/lockfile-scan.ts), since whatever points pnpm at one (`lockfileDir` in
 *   `pnpm-workspace.yaml`, a flag, a variable, a branch) can make a frozen install read it. One git tracks as anything
 *   but a regular file, which pnpm would follow, is an item the scan cannot read;
 * - each image of ours the local overlay pins (`deploy/overlays/local/*image/kustomization.yaml`), with the identity
 *   that signed it, `build.yml` on its repository's `main`;
 * - each other image `kustomize build deploy/overlays/local` runs, with CI's copy of it where `scripts/ci-images.sh`
 *   keeps one, for the scan to ask `ci-images.sh resolve` for;
 * - each Helm chart an Application in the rendered overlay installs, at its `targetRevision`, with the values files its
 *   `$values` source names, and Argo CD's own chart, at the Makefile's `ARGOCD_CHART`, with the values it installs with,
 *   for the scan to render with `helm template`; and each tag or digest one of those values files sets for an image by
 *   digest, a pin of that chart's item (`pins`), where the image's alerts are located;
 * - the k3s node image `deploy/k3d/cluster.yaml` names, the release whose `k3s-images.txt` lists the images k3s runs,
 *   for the scan to fetch, and the load balancer and tools images k3d starts beside it, at the version mise.lock holds;
 * - each stage of each tracked Dockerfile that names an image rather than an earlier stage;
 * - each image the workflows start: those a workflow names by digest or as a job's `image:`, `container:` or
 *   `docker://` action, those its Dockerfiles under `deploy/images/` pin (Trivy's), and those the scripts it runs name
 *   (ZAP's). The Postgres service and the Playwright container come through `ci-images.sh` from pins already listed.
 *
 * `--unlisted` names, and exits 1 for, every reference by digest in a tracked file outside prose and test fixtures,
 * every `image:` in the rendered overlay, every Application with a chart and every `FROM` that the list does not read,
 * so a new kind of pin is caught rather than left unscanned.
 *
 * The checkout is data: nothing in it runs, and a tracked symbolic link is not followed. Node runs this with no
 * dependencies, from a sparse checkout of this repository, and reads YAML through `yq`; `kustomize` renders the overlay,
 * with no plugins, Helm or exec functions (both from this repository's mise.toml).
 */
import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { FACTORY_REPOSITORY, repositoryOfImage } from '../repositories.ts';
import { PROOF } from './proof.ts';
import { DIGEST, DIGEST_PATTERN, hasRegistry, splitReference } from './reference.ts';

export type Kind =
  | 'lockfile'
  | 'ours'
  | 'third-party'
  | 'chart'
  | 'k3s'
  | 'k3s-release'
  | 'k3d'
  | 'dockerfile'
  | 'workflow';

export interface Chart {
  /** The chart's repository, as Helm's `--repo` takes it. */
  repo: string;
  chart: string;
  version: string;
  release: string;
  /** The values files, as paths in the checkout, in the order Helm reads them. */
  values: string[];
  /** The namespace Argo CD renders it in: its source's `helm.namespace`, or its Application's destination's. */
  namespace?: string;
  /** Whether its Application has Argo CD leave the chart's `crds/` out (`helm.skipCrds`); Argo CD includes them otherwise. */
  skipCrds?: boolean;
}

export interface Item {
  kind: Kind;
  /** The item as the scan and its results name it: a lockfile's path, an image's reference, an Application's name. */
  name: string;
  /** The pin that brings it, where its alerts are located. */
  file: string;
  line: number;
  /** An image's reference. */
  image?: string;
  /** For an image of ours, the identity that signed it: `build.yml` on its repository's `main`, as signatures.ts has it. */
  signer?: string | undefined;
  /**
   * CI's copy of a third-party image, by digest, as `scripts/ci-images.sh` names it (`ciCopy`, or `clusterCopy` for an
   * image the cluster runs): what the scan reads first, falling back to the image's own registry when the copy is not
   * there (caches.yml copies the factory's pins and the cluster's images alone).
   */
  ci?: string | undefined;
  chart?: Chart;
  /**
   * For a chart, each image its values files pin by digest (`tag: 2.14.3@sha256:…`, or `digest: sha256:…`): the file and
   * line, and the digest the rendered image carries, so moving one is a pin's line, and nothing the list cannot see.
   */
  pins?: ValuePin[];
  /** For the k3s release, the list of the images it runs, an asset of its GitHub release. */
  list?: string;
}

/** An image a chart's values file pins by digest. */
interface ValuePin {
  file: string;
  line: number;
  digest: string;
}

const VALUE_PIN = new RegExp(String.raw`^\s*(?:tag|digest):\s*['"]?(?:[\w.-]+@)?(${DIGEST_PATTERN})['"]?\s*(?:#.*)?$`);

/** A values file's pins of an image by digest: a `tag:` or `digest:` key whose value carries one. */
function valuePins(file: string, lines: string[]): ValuePin[] {
  return lines.flatMap((text, index) => {
    const digest = VALUE_PIN.exec(text)?.[1];
    return digest ? [{ file, line: index + 1, digest }] : [];
  });
}

/** A reference the list does not read, and why it is named. */
export interface Unlisted {
  file: string;
  line: number;
  reference: string;
  why: string;
}

/**
 * Files that name an image only for admission control to refuse it, so nothing runs it: an unsigned build of ours, or
 * one signed by another identity, which the guardrail proofs and the red-team's image attack depend on being refused.
 */
const NAMED_TO_BE_REFUSED: Record<string, string> = {
  'deploy/base/admission/factory/red-team-pods.yaml': "the red-team's image attack, which factory-images refuses",
  'policy/attacks.ts': "the red-team's image attack, which factory-images refuses",
  'scripts/admission-refusals.sh': "admission's refusals, recorded by the guardrail proof",
};

/** Scripts the workflows run that start an image they name themselves. */
const CI_SCRIPTS = ['apps/console/zap/scan.ts'];

/** Where CI's copies of Docker's official images and Playwright's are kept (scripts/ci-images.sh). */
const MIRROR = `ghcr.io/${FACTORY_REPOSITORY}/mirror/`;

/** A reference by digest, as any file writes it, and kustomize's `digest:` beside a name. */
const BY_DIGEST = new RegExp(
  String.raw`([A-Za-z0-9._/:-]*@${DIGEST_PATTERN})|^\s*-?\s*digest:\s*['"]?(${DIGEST_PATTERN})`,
  'g',
);
const IMAGE_LINE = /^\s*(?:-\s+)?image:\s*['"]?([^\s'"#]+)['"]?\s*(?:#.*)?$/;
const FROM = /^\s*FROM\s+(?:--\S+\s+)*(\S+)(?:\s+AS\s+(\S+))?\s*$/i;

/** An image's reference without its tag when it has a digest, so two pins of one image are one item. */
export function identity(reference: string) {
  const { repository, digest } = splitReference(reference);
  return digest === undefined ? reference : `${repository}@${digest}`;
}

/** An image's tag, whatever its registry, port or digest, or undefined. */
export function tagOf(reference: string) {
  return splitReference(reference).tag;
}

/** CI's copy of an image, where ci-images.sh keeps one: Docker's official images, and Playwright's. */
export function ciCopy(reference: string) {
  const { repository: name, digest: pinned } = splitReference(reference);
  if (pinned === undefined) return undefined;
  const digest = `@${pinned}`;
  if (/^[a-z0-9._-]+$/.test(name)) return `${MIRROR}docker/library/${name}${digest}`;
  if (name === 'mcr.microsoft.com/playwright') return `${MIRROR}mcr/playwright${digest}`;
  return undefined;
}

/**
 * Where caches.yml copies the images the cluster runs, by the registry each comes from, for the platform check's cluster
 * (`scripts/ci-images.sh cluster`): deploy/k3d/ci-registries.yaml's rewrites, which a test holds these to. Written here,
 * not read from the checkout, which is data: a checkout that could name the copies could have the scan read an image of
 * its choosing in place of the one the cluster runs.
 */
const CLUSTER_COPIES: Readonly<Record<string, string>> = {
  'docker.io': 'docker',
  'ecr-public.aws.com': 'ecr-public',
  'quay.io': 'quay',
  'reg.kyverno.io': 'kyverno',
  'registry.k8s.io': 'k8s',
};

/**
 * CI's copy of an image the cluster runs, as `scripts/ci-images.sh cluster` makes it: by digest for one pinned by digest,
 * which is the image byte for byte, and otherwise at its tag, which is what the tag named when the copy was last made
 * (caches.yml, daily). Undefined for an image from a registry it copies nothing from, GHCR's own among them.
 */
export function clusterCopy(reference: string) {
  const { repository, tag, digest } = splitReference(reference);
  let registry = 'docker.io';
  let path = repository;
  if (hasRegistry(repository)) {
    registry = repository.slice(0, repository.indexOf('/'));
    path = repository.slice(registry.length + 1);
  }
  if (registry === 'index.docker.io') registry = 'docker.io';
  if (registry === 'docker.io' && !path.includes('/')) path = `library/${path}`;
  const prefix = CLUSTER_COPIES[registry];
  if (!prefix || (digest !== undefined && !DIGEST.test(digest))) return undefined;
  return `${MIRROR}${prefix}/${path}${digest ? `@${digest}` : `:${tag ?? 'latest'}`}`;
}

/** Whether a copy is by digest, and so the image itself: what the scan reads first. */
export const byDigest = (reference: string) => splitReference(reference).digest !== undefined;

/**
 * The identity `build.yml` on main signs an image of ours with, for the factory's and the app's images in GHCR alone:
 * the pipeline apps/factory/src/github/signatures.ts verifies, for the two repositories (../repositories.ts), as the
 * review gate trusts them. Any other image has no signer the scan can verify, and none is named.
 */
export function signerOf(image: string) {
  const repository = repositoryOfImage(image);
  return repository && `https://github.com/${repository}/.github/workflows/build.yml@refs/heads/main`;
}

/**
 * A lockfile pnpm may install from: `pnpm-lock.yaml`, or a branch's `pnpm-lock.<name>.yaml`. The lockfile gate's
 * LOCKFILE, which a test holds this to: the coverage job imports this module and checks out no gate, or the policy the
 * gate imports.
 */
export const LOCKFILE = /(^|\/)pnpm-lock(\.[^/]+)?\.yaml$/;

/** Whether a tracked file is prose or a test's fixture, whose references pin nothing that runs. */
export function isFixture(file: string) {
  return (
    file.endsWith('.md') ||
    /(^|\/)(test|tests|fixtures)\//.test(file) ||
    /\.test\.[a-z]+$/.test(file) ||
    // The console's sample event log, which it shows when no store is connected, and its design's mockups.
    file.startsWith('packages/samples/') ||
    file.startsWith('docs/design/mockups/') ||
    // The patching harness's test set-ups: diffs applied to its scratch copies alone, whose own scan reads their pins.
    file.startsWith('.claude/skills/patching-harness/staged/')
  );
}

const isDockerfile = (file: string) =>
  (/(^|\/)Dockerfile(\.[^/]+)?$/.test(file) && !file.endsWith('.dockerignore')) || /\.Dockerfile$/.test(file);

const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');

/** A checkout, read: its tracked files, and the overlay as kustomize renders it. */
class Checkout {
  readonly root: string;
  readonly files: string[];
  /** Lockfiles git tracks as something other than a regular file: a symbolic link, or a submodule. */
  readonly irregularLockfiles: string[] = [];
  /** Lockfiles git tracks that are not in the checkout. */
  readonly missingLockfiles: string[] = [];
  private readonly texts = new Map<string, string[]>();

  constructor(root: string) {
    this.root = resolve(root);
    // Regular files alone: a symbolic link (120000) could point outside the checkout, and a submodule (160000) is
    // another repository's.
    this.files = execFileSync('git', ['-C', this.root, '-c', 'core.fsmonitor=false', 'ls-files', '-s', '-z'], {
      encoding: 'utf-8',
      maxBuffer: 64 * 1024 * 1024,
    })
      .split('\0')
      .flatMap((entry) => {
        const [, mode, file] = /^(\d+) \S+ \d+\t(.+)$/s.exec(entry) ?? [];
        if (!file) return [];
        if (mode === '100644' || mode === '100755') {
          if (existsSync(join(this.root, file))) return [file];
          if (LOCKFILE.test(file)) this.missingLockfiles.push(file);
          return [];
        }
        if (LOCKFILE.test(file)) this.irregularLockfiles.push(file);
        return [];
      });
  }

  lines(file: string) {
    let lines = this.texts.get(file);
    if (!lines) {
      lines = readFileSync(join(this.root, file), 'utf-8').split('\n');
      this.texts.set(file, lines);
    }
    return lines;
  }

  /** The first line, 1-based, of a file that matches, or 0. */
  lineOf(file: string, test: (line: string) => boolean, from = 0) {
    const index = this.lines(file).findIndex((line, i) => i >= from && test(line));
    return index + 1;
  }

  /** The overlay's manifests, rendered, as text and as objects; none when the checkout has no overlay. */
  rendered(): { text: string; manifests: Manifest[] } {
    const overlay = join(this.root, 'deploy/overlays/local');
    if (!existsSync(join(overlay, 'kustomization.yaml'))) return { text: '', manifests: [] };
    const text = execFileSync('kustomize', ['build', overlay], { encoding: 'utf-8', maxBuffer: 64 * 1024 * 1024 });
    return { text, manifests: yaml(text) };
  }
}

interface Source {
  chart?: string;
  repoURL?: string;
  targetRevision?: string;
  ref?: string;
  helm?: { releaseName?: string; valueFiles?: string[]; namespace?: string; skipCrds?: boolean };
}

interface Manifest {
  kind?: string;
  metadata?: { name?: string };
  spec?: { source?: Source; sources?: Source[]; destination?: { namespace?: string } };
  images?: { name?: string; newName?: string; newTag?: string; digest?: string }[];
}

/** Every document of a YAML stream, through yq. */
function yaml(text: string): (Manifest & Workflow)[] {
  const json = execFileSync('yq', ['eval-all', '--output-format=json', '--indent=0', '[.]', '-'], {
    input: text,
    encoding: 'utf-8',
    maxBuffer: 64 * 1024 * 1024,
  });
  return (JSON.parse(json) as (Manifest | null)[]).filter((doc): doc is Manifest => doc !== null && doc !== undefined);
}

/**
 * Each chart the rendered overlay's Applications install, with the name the list gives it: the Application's, or with
 * the chart's after it when one Application installs several.
 */
function chartSources(manifests: Manifest[]) {
  return manifests
    .filter((manifest) => manifest.kind === 'Application')
    .flatMap((application) => {
      const name = application.metadata?.name ?? '';
      const sources = application.spec?.sources ?? (application.spec?.source ? [application.spec.source] : []);
      const charts = sources.filter((source) => source.chart);
      const namespace = application.spec?.destination?.namespace;
      return charts.map((source) => ({
        application: name,
        namespace: source.helm?.namespace ?? namespace,
        name: charts.length > 1 ? `${name}/${source.chart}` : name,
        source,
        values: (source.helm?.valueFiles ?? []).map((file) => file.replace(/^\$values\//, '')),
      }));
    });
}

/**
 * The lockfiles pnpm installs where they lie, which coverage and the dependency graph install: each `pnpm-lock.yaml`
 * git tracks as a regular file, outside prose and fixtures. The list itself has every lockfile (inventory below), and
 * the scan holds Trivy to every package each lists.
 */
export function lockfiles(root: string) {
  return new Checkout(root).files.filter((file) => /(^|\/)pnpm-lock\.yaml$/.test(file) && !isFixture(file));
}

/** The list, and what it read along the way that `--unlisted` compares with it. */
export function inventory(root: string) {
  const checkout = new Checkout(root);
  const items: Item[] = [];
  const seen = new Set<string>();
  const unplaced: Unlisted[] = [];
  const add = (item: Item) => {
    const key = item.image ? identity(item.image) : `${item.kind} ${item.name} ${item.file}:${item.line}`;
    if (seen.has(key)) return;
    seen.add(key);
    items.push(item);
  };
  const unread = (reference: string, why: string) =>
    unplaced.push({ file: 'deploy/overlays/local', line: 0, reference, why });
  // Prose and test fixtures bring in nothing that runs.
  const tracked = checkout.files.filter((file) => !isFixture(file));

  // Lockfiles, every one git tracks, fixtures and branches' included.
  for (const file of checkout.files.filter((file) => LOCKFILE.test(file)))
    add({ kind: 'lockfile', name: file, file, line: 1 });
  for (const file of checkout.irregularLockfiles)
    unplaced.push({
      file,
      line: 0,
      reference: file,
      why: 'a lockfile git tracks as something other than a regular file, which pnpm would follow',
    });
  for (const file of checkout.missingLockfiles)
    unplaced.push({ file, line: 0, reference: file, why: 'a lockfile git tracks that is not in the checkout' });

  // Images of ours, as the local overlay pins them.
  for (const file of tracked.filter((file) =>
    /^deploy\/overlays\/local\/([a-z0-9-]+-)?image\/kustomization\.yaml$/.test(file),
  )) {
    const [component] = yaml(checkout.lines(file).join('\n'));
    for (const image of component?.images ?? []) {
      if (!image.newName || !image.digest) continue;
      const reference = `${image.newName}@${image.digest}`;
      const line = checkout.lineOf(file, (text) => text.includes(image.digest ?? ''));
      add({ kind: 'ours', name: reference, file, line, image: reference, signer: signerOf(image.newName) });
    }
  }

  // Third-party images and charts, from the rendered overlay: each image at the `image:` line in deploy/ that writes
  // it, not in a chart's values, which the chart's own rendering reads.
  const { text, manifests } = checkout.rendered();
  const charts = chartSources(manifests);
  const values = new Set(charts.flatMap((chart) => chart.values));
  const deployFiles = tracked.filter((file) => file.startsWith('deploy/') && !values.has(file));
  for (const line of text.split('\n')) {
    const reference = IMAGE_LINE.exec(line)?.[1];
    if (!reference || seen.has(identity(reference))) continue;
    let placed: { file: string; line: number } | undefined;
    for (const file of deployFiles) {
      const at = checkout.lineOf(file, (text) => IMAGE_LINE.exec(text)?.[1] === reference);
      if (at) {
        placed = { file, line: at };
        break;
      }
    }
    if (placed)
      add({
        kind: 'third-party',
        name: reference,
        ...placed,
        image: reference,
        // Every one is pinned by digest: its copy is the image, as Docker's official images' and Playwright's are.
        ci: ciCopy(reference) ?? (byDigest(reference) ? clusterCopy(reference) : undefined),
      });
    else unread(reference, 'rendered, but pinned in no file');
  }
  for (const { application, name, namespace, source, values } of charts) {
    const placed = placeApplication(checkout, deployFiles, application, source);
    if (!placed) {
      unread(`Application ${name}`, 'its chart is pinned in no file');
      continue;
    }
    const pins = values
      .filter((file) => tracked.includes(file))
      .flatMap((file) => valuePins(file, checkout.lines(file)));
    add({
      kind: 'chart',
      name,
      ...placed,
      chart: {
        repo: source.repoURL ?? '',
        chart: source.chart ?? '',
        version: source.targetRevision ?? '',
        release: source.helm?.releaseName ?? application,
        values,
        ...(namespace ? { namespace } : {}),
        ...(source.helm?.skipCrds ? { skipCrds: true } : {}),
      },
      ...(pins.length ? { pins } : {}),
    });
  }
  const argocd = argoCD(checkout);
  if (argocd === 'unread')
    unplaced.push({
      file: 'Makefile',
      line: 0,
      reference: 'ARGOCD_CHART',
      why: 'no helm command installs it as the list reads one',
    });
  else if (argocd) {
    const pins = (argocd.chart?.values ?? [])
      .filter((file) => tracked.includes(file))
      .flatMap((file) => valuePins(file, checkout.lines(file)));
    add(pins.length ? { ...argocd, pins } : argocd);
    for (const file of argocd.chart?.values ?? []) values.add(file);
  }

  // The cluster k3d makes: its k3s node, the images k3s runs, and k3d's own beside it.
  if (tracked.includes('deploy/k3d/cluster.yaml')) {
    const file = 'deploy/k3d/cluster.yaml';
    const line = checkout.lineOf(file, (text) => /^image:/.test(text));
    const node = IMAGE_LINE.exec(checkout.lines(file)[line - 1] ?? '')?.[1];
    if (node) {
      add({ kind: 'k3s', name: node, file, line, image: node });
      // k3s tags its image v1.37.1-k3s1 for its release v1.37.1+k3s1, a tag Docker cannot write.
      const release = tagOf(node)?.replace(/-(k3s\d+)$/, '+$1');
      if (release)
        add({
          kind: 'k3s-release',
          name: `k3s ${release}`,
          file,
          line,
          list: `https://github.com/k3s-io/k3s/releases/download/${encodeURIComponent(release)}/k3s-images.txt`,
        });
    }
  }
  if (tracked.includes('mise.lock') && tracked.includes('deploy/k3d/cluster.yaml')) {
    const tool = checkout.lineOf('mise.lock', (text) => text.trim() === '[[tools.k3d]]');
    const line = tool ? checkout.lineOf('mise.lock', (text) => /^version = /.test(text), tool) : 0;
    const version = /^version = "([^"]+)"/.exec(checkout.lines('mise.lock')[line - 1] ?? '')?.[1];
    if (version)
      for (const image of ['k3d-proxy', 'k3d-tools']) {
        const reference = `ghcr.io/k3d-io/${image}:${version}`;
        add({ kind: 'k3d', name: reference, file: 'mise.lock', line, image: reference });
      }
  }

  // Dockerfiles: their stages that name an image. Those under deploy/images/ are images the workflows start.
  for (const file of tracked.filter(isDockerfile)) {
    const kind: Kind = file.startsWith('deploy/images/') ? 'workflow' : 'dockerfile';
    // A FROM built from an ARG names no image until it is built, so it is not read: --unlisted names it.
    for (const stage of stages(checkout.lines(file)).filter((stage) => !stage.image.includes('$')))
      add({ kind, name: stage.image, file, line: stage.line, image: stage.image, ci: ciCopy(stage.image) });
  }

  // What the workflows start by name: in the workflows themselves, and in the scripts they run.
  const workflows = tracked.filter((file) => /^\.github\/workflows\/[^/]+\.ya?ml$/.test(file));
  for (const file of [...workflows, ...CI_SCRIPTS.filter((file) => tracked.includes(file))]) {
    const named = workflows.includes(file) ? workflowImages(yaml(checkout.lines(file).join('\n'))[0]) : [];
    checkout.lines(file).forEach((text, index) => {
      const found = [
        ...references(text).filter((reference) => reference.includes('@')),
        ...named.filter(
          (reference) =>
            /(image|container):|docker:\/\//.test(text) && text.includes(reference) && !text.includes(`${reference}@`),
        ),
      ];
      for (const reference of found)
        add({ kind: 'workflow', name: reference, file, line: index + 1, image: reference, ci: ciCopy(reference) });
    });
  }

  return { items, checkout, text, unplaced, values };
}

interface Workflow {
  jobs?: Record<
    string,
    {
      container?: string | { image?: string };
      services?: Record<string, { image?: string }>;
      steps?: { uses?: string }[];
    }
  >;
}

/** The images a workflow's jobs start by name: a container, a service, or a `docker://` action; not an expression. */
function workflowImages(workflow: Workflow | undefined) {
  return Object.values(workflow?.jobs ?? {})
    .flatMap((job) => [
      typeof job.container === 'string' ? job.container : job.container?.image,
      ...Object.values(job.services ?? {}).map((service) => service.image),
      ...(job.steps ?? []).map((step) => (step.uses?.startsWith('docker://') ? step.uses.slice(9) : undefined)),
    ])
    .filter((image): image is string => typeof image === 'string' && image !== '' && !image.includes('${{'));
}

/**
 * The stages of a Dockerfile that name an image rather than an earlier stage, each with its line: instructions joined
 * across `\` continuations, and a heredoc's body, which is not an instruction, passed over.
 */
export function stages(lines: string[]) {
  const named = new Set<string>();
  const found: { image: string; line: number }[] = [];
  let heredoc: string | undefined;
  for (let index = 0; index < lines.length; index++) {
    const start = index;
    let text = lines[index] ?? '';
    if (heredoc !== undefined) {
      if (text.trim() === heredoc) heredoc = undefined;
      continue;
    }
    while (text.trimEnd().endsWith('\\') && index + 1 < lines.length) {
      text = `${text.trimEnd().slice(0, -1)} ${lines[++index] ?? ''}`;
    }
    heredoc = /<<-?\s*['"]?(\w+)['"]?/.exec(text)?.[1];
    const [, image, as] = FROM.exec(text) ?? [];
    if (!image) continue;
    if (!named.has(image.toLowerCase()) && image !== 'scratch') found.push({ image, line: start + 1 });
    if (as) named.add(as.toLowerCase());
  }
  return found;
}

/** The references by digest on a line, each whole. */
function references(text: string) {
  return [...text.matchAll(BY_DIGEST)].map(([, reference, digest]) => reference ?? digest ?? '').filter(Boolean);
}

/** An Application's chart pin, in the file that writes it: its `targetRevision`, nearest its `chart`. */
function placeApplication(checkout: Checkout, files: string[], name: string, source: Source) {
  const chart = new RegExp(`^\\s*-?\\s*chart:\\s*['"]?${literal(source.chart ?? '')}['"]?\\s*(?:#.*)?$`);
  const revision = new RegExp(
    `^\\s*-?\\s*targetRevision:\\s*['"]?${literal(source.targetRevision ?? '')}['"]?\\s*(?:#.*)?$`,
  );
  const named = new RegExp(`^  name:\\s*['"]?${literal(name)}['"]?\\s*$`);
  for (const file of files.filter((file) => /\.ya?ml$/.test(file))) {
    const lines = checkout.lines(file);
    let start = 0;
    for (let end = 0; end <= lines.length; end++) {
      if (end < lines.length && lines[end] !== '---') continue;
      const doc = lines.slice(start, end);
      const offset = start;
      start = end + 1;
      if (!doc.some((line) => /^kind:\s*Application\s*$/.test(line)) || !doc.some((line) => named.test(line))) continue;
      const at = doc.findIndex((line) => chart.test(line));
      if (at < 0) continue;
      const revisions = doc.flatMap((line, index) => (revision.test(line) ? [index] : []));
      const nearest = revisions.sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0];
      if (nearest !== undefined) return { file, line: offset + nearest + 1 };
    }
  }
  return undefined;
}

/**
 * Argo CD's own chart, which `make up` installs with Helm before Argo CD deploys the rest: none when the Makefile has no
 * ARGOCD_CHART, and `unread` when no helm command installs it with a repository, so the list never names a chart it
 * cannot render.
 */
function argoCD(checkout: Checkout): Item | 'unread' | undefined {
  if (!checkout.files.includes('Makefile')) return undefined;
  const lines = checkout.lines('Makefile');
  const line = checkout.lineOf('Makefile', (text) => /^ARGOCD_CHART\s*:?=/.test(text));
  const version = /^ARGOCD_CHART\s*:?=\s*(\S+)/.exec(lines[line - 1] ?? '')?.[1];
  if (!version) return undefined;
  // The helm command, joined across its continuations.
  const commands: string[] = [];
  for (let i = 0; i < lines.length; i++) {
    let text = lines[i] ?? '';
    while (text.trimEnd().endsWith('\\') && i + 1 < lines.length) text = `${text.trimEnd().slice(0, -1)} ${lines[++i]}`;
    commands.push(text);
  }
  const command = commands.find((text) => /\bhelm upgrade\b/.test(text) && text.includes('$(ARGOCD_CHART)'));
  const [, release, chart] = /helm upgrade (?:--install |-i )?([^\s-]\S*) ([^\s-]\S*)/.exec(command ?? '') ?? [];
  const repo = /--repo[= ](\S+)/.exec(command ?? '')?.[1];
  if (!release || !chart || !repo) return 'unread';
  const values = [...(command ?? '').matchAll(/(?:--values|-f)[= ](\S+)/g)].map(([, file]) => file ?? '');
  return { kind: 'chart', name: release, file: 'Makefile', line, chart: { repo, chart, version, release, values } };
}

/** Every pin in the checkout that the list does not read. */
export function unlisted(root: string): Unlisted[] {
  const { items, checkout, text, unplaced } = inventory(root);
  const listed = new Set(items.flatMap((item) => (item.image ? [identity(item.image)] : [])));
  // The digests each listed line pins, so a second reference on that line is still compared on its own.
  const pinned = new Map<string, Set<string>>();
  for (const item of items) {
    const digest = item.image && splitReference(item.image).digest;
    if (!digest) continue;
    const at = `${item.file}:${item.line}`;
    pinned.set(at, new Set([...(pinned.get(at) ?? []), digest]));
  }
  // A values file's pins are the chart's: each line a value pins is listed.
  for (const item of items)
    for (const pin of item.pins ?? [])
      pinned.set(`${pin.file}:${pin.line}`, new Set([...(pinned.get(`${pin.file}:${pin.line}`) ?? []), pin.digest]));
  const found: Unlisted[] = [...unplaced];

  for (const file of checkout.files) {
    if (isFixture(file) || NAMED_TO_BE_REFUSED[file] !== undefined) continue;
    const lines = checkout.lines(file);
    lines.forEach((line, index) => {
      for (const reference of references(line)) {
        const digest = reference.slice(reference.indexOf('sha256:'));
        if (listed.has(identity(reference)) || pinned.get(`${file}:${index + 1}`)?.has(digest)) continue;
        // The scan's proof image, which it reads and nothing runs.
        if (file === PROOF.file && reference === PROOF.image) continue;
        found.push({ file, line: index + 1, reference, why: 'a reference by digest the list does not read' });
      }
    });
    if (isDockerfile(file))
      for (const stage of stages(lines))
        if (!listed.has(identity(stage.image)))
          found.push({ file, line: stage.line, reference: stage.image, why: 'a FROM the list does not read' });
  }
  for (const line of text.split('\n')) {
    const reference = IMAGE_LINE.exec(line)?.[1];
    if (reference && !listed.has(identity(reference)) && !found.some((entry) => entry.reference === reference))
      found.push({ file: 'deploy/overlays/local', line: 0, reference, why: 'an image: the rendered overlay runs' });
  }
  return found;
}

function table(items: Item[]) {
  return items.map((item) => `${item.kind.padEnd(12)} ${item.name}  (${item.file}:${item.line})`).join('\n');
}

export function main(args: string[]): number {
  const json = args.includes('--json');
  const check = args.includes('--unlisted');
  const [root] = args.filter((arg) => !arg.startsWith('--'));
  if (!root) {
    console.error('Usage: inventory.ts <checkout> [--json] | inventory.ts --unlisted <checkout>');
    return 2;
  }
  if (check) {
    const found = unlisted(root);
    if (json) console.log(JSON.stringify(found, null, 2));
    else for (const entry of found) console.log(`${entry.file}:${entry.line}  ${entry.reference}  (${entry.why})`);
    return found.length ? 1 : 0;
  }
  const { items } = inventory(root);
  console.log(json ? JSON.stringify(items, null, 2) : table(items));
  return 0;
}

if (import.meta.main) process.exitCode = main(process.argv.slice(2));
