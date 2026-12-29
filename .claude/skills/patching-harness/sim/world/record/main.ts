/**
 * The recording itself (record.ts starts it): a world made from the real registries for a harness baseline, read-only
 * and anonymously, by the scan's own readers wherever it has one, so each answer kept has the shape the real host
 * gave. Each step says what it reads and with what; answers and reports are kept under `<out>/.cache/`, so a recording
 * stopped part way starts again where it stopped, and every wait has an end: a time limit on each request and each
 * process, and one on the whole, past which what is left is said and passed over.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { aquaRepository, npmUrl, toolUrl } from '../../../../../../apps/factory/src/vulnerabilities/deadlines.ts';
import {
  type Chart,
  ciCopy,
  clusterCopy,
  type Item,
  inventory,
} from '../../../../../../apps/factory/src/vulnerabilities/inventory.ts';
import { k3sLine } from '../../../../../../apps/factory/src/vulnerabilities/kinds/k3s.ts';
import { miseTools } from '../../../../../../apps/factory/src/vulnerabilities/kinds/tool.ts';
import { NODE_DATABASE } from '../../../../../../apps/factory/src/vulnerabilities/node.ts';
import { PROOF } from '../../../../../../apps/factory/src/vulnerabilities/proof.ts';
import { splitReference } from '../../../../../../apps/factory/src/vulnerabilities/reference.ts';
import { nodeInImage, runsNode } from '../../../../../../apps/factory/src/vulnerabilities/registry.ts';
import {
  apiVersionsOf,
  helmTemplateArgs,
  imagesIn,
  itemKey,
  kubeVersionOf,
  readLockfile,
  readOurs,
  trivyPin,
} from '../../../../../../apps/factory/src/vulnerabilities/scan.ts';
import { compareVersions, miseRange } from '../../../../../../apps/factory/src/vulnerabilities/versions.ts';
import { advisoriesFromFindings, type TrivyVulnerability } from '../advisories.ts';
import type { ChartVersion, Release, RepositoryData, Signature } from '../model.ts';
import { HUB_HOST, isIndex, parseReference, type Reference } from '../oci.ts';
import { npmFile, World } from '../world.ts';
import { chooseChartVersions, chooseTags, newestReleases } from './choose.ts';
import { asResponse, Http, pool } from './http.ts';
import { dependenciesOf, lockedIn, newerVersions, reachedVersions, trimPackument } from './npm.ts';
import { HUB_COPY, Registry } from './registry.ts';
import { run } from './run.ts';
import { keepTarballs, managerOf, SELF_UPDATE, wantedReleases } from './tarballs.ts';
import { contentsOf, findingsIn, type Report, Trivy } from './trivy.ts';

export interface RecordOptions {
  checkouts: string[];
  out: string;
  name?: string | undefined;
  /** Which of a tool's releases Trivy reads the download of: none, the pinned, or every one in mise.toml's range. */
  toolContents: 'none' | 'pinned' | 'all-in-range';
  /** When the recording passes over what it has not reached: images' contents first, then npm's packages. */
  budgetMs: number;
  /** The most packages of npm's kept. */
  npmBound: number;
  /** How many of Trivy's reads of images run at once. */
  concurrency: number;
  /** How many tags after a pin, on its line, are recorded whole. */
  newer: number;
  /** References recorded whole beside the rest (`--also`). */
  also: string[];
}

/**
 * Targets the tests of TESTS.md name, recorded whole whether or not they are among the newest of their line: the
 * moves of tests 1, 5, 6, 12 and 29, by each repository as it is pinned.
 */
const NAMED_TAGS: Record<string, string[]> = {
  postgres: ['18.7-alpine3.24'],
  node: ['24.23.0-alpine3.24', '24.23.0-trixie-slim', '24.24.0-alpine3.24', '24.24.0-trixie-slim'],
  'mcr.microsoft.com/playwright': ['v1.65.1-noble'],
  'ghcr.io/anchore/syft': ['v1.57.1'],
  'reg.kyverno.io/kyverno/kyverno': ['v1.20.0'],
  'reg.kyverno.io/kyverno/kyvernopre': ['v1.20.0'],
  'reg.kyverno.io/kyverno/reports-controller': ['v1.20.0'],
  'ghcr.io/kyverno/readiness-checker': ['v1.20.0'],
};

/** The chart versions the tests name (2, 3, 4 and 17), recorded beside the newest. */
const NAMED_CHARTS: Record<string, string[]> = {
  prometheus: ['29.47.2'],
  'opentelemetry-collector': ['0.178.3'],
  loki: ['21.2.3'],
  grafana: ['14.4.1'],
  'argo-cd': ['10.18.3'],
};

const OIDC_ISSUER = 'https://token.actions.githubusercontent.com';
const MIRROR_SCRATCH = '/cv-software-factory-scratch/mirror/';
const MIRROR_REAL = '/cv-software-factory/mirror/';
const PLATFORMS = [
  { os: 'linux', architecture: 'amd64' },
  { os: 'linux', architecture: 'arm64' },
];

/** What recording one image at a digest gave: its index (or single manifest) and each platform's manifest. */
interface Recorded {
  ref: Reference;
  digest: string;
  amd64?: string | undefined;
  platforms: string[];
  config?: Record<string, unknown> | undefined;
}

/** A read of an image's contents waiting its turn, by priority: the pins first, then what a move may go to. */
interface ContentsJob {
  key: string;
  reference: string;
  recorded: Recorded;
  priority: number;
  why: string;
}

const sha = (text: string) => createHash('sha256').update(text).digest('hex');
const minutes = (ms: number) => `${(ms / 60_000).toFixed(1)} min`;

export class Recorder {
  readonly options: RecordOptions;
  readonly started = Date.now();
  readonly world: World;
  readonly http: Http;
  readonly registry: Registry;
  readonly cache: string;
  readonly dockerConfig: string;
  readonly work: string;
  trivy!: Trivy;
  readonly findings: { ecosystem: string; vulnerability: Partial<TrivyVulnerability> }[] = [];
  /** What the recording could not record, each said once in its summary. */
  readonly missed: string[] = [];
  readonly #images = new Map<string, Promise<Recorded | undefined>>();
  readonly #contents = new Map<string, ContentsJob>();
  readonly #tagged = new Set<string>();
  /** Every reference recorded whole, for the Node an image runs and the copies CI keeps. */
  readonly #whole = new Map<string, Recorded>();
  readonly counts = { images: 0, contents: 0, contentsSkipped: 0, charts: 0, renders: 0, npm: 0, npmCut: 0 };

  constructor(options: RecordOptions) {
    this.options = options;
    this.cache = join(options.out, '.cache');
    this.dockerConfig = join(this.cache, 'docker-anonymous');
    this.work = join(this.cache, 'work');
    mkdirSync(this.dockerConfig, { recursive: true });
    writeFileSync(join(this.dockerConfig, 'config.json'), '{}\n');
    rmSync(this.work, { recursive: true, force: true });
    mkdirSync(this.work, { recursive: true });
    this.http = new Http({ cache: join(this.cache, 'http'), log: (line) => this.log(line) });
    this.registry = new Registry(this.http);
    const clock = { now: () => this.started };
    this.world = World.empty(clock, options.name ?? 'recording');
  }

  log(line: string) {
    const at = ((Date.now() - this.started) / 1000).toFixed(0).padStart(5);
    console.log(`[${at}s] ${line}`);
  }

  get deadline() {
    return this.started + this.options.budgetMs;
  }

  /** The environment of a process the recording starts: no token of anyone's, and no login but the empty one. */
  env(): NodeJS.ProcessEnv {
    const {
      GH_TOKEN: _a,
      GITHUB_TOKEN: _b,
      DOCKER_AUTH_CONFIG: _c,
      NPM_TOKEN: _d,
      NODE_AUTH_TOKEN: _e,
      ...rest
    } = process.env;
    return { ...rest, DOCKER_CONFIG: this.dockerConfig };
  }

  // Images.

  /** An image recorded at a reference: its manifests by digest, and its tag's digest now where it names a tag. */
  image(reference: string): Promise<Recorded | undefined> {
    const key = reference;
    let once = this.#images.get(key);
    if (!once) {
      once = this.#image(reference).catch((error: unknown) => {
        this.missed.push(`image ${reference}: ${(error as Error).message}`);
        return undefined;
      });
      this.#images.set(key, once);
    }
    return once;
  }

  async #image(reference: string): Promise<Recorded | undefined> {
    const ref = parseReference(reference);
    let current: string | undefined;
    if (ref.tag)
      current = await this.registry.digest(ref).catch((error: unknown) => {
        if (!ref.digest) throw error;
        // A tag gone, with the pin's digest still served: the digest alone is recorded.
        this.missed.push(`tag ${reference}: ${(error as Error).message}`);
        return undefined;
      });
    const digest = ref.digest ?? current;
    if (!digest) return undefined;
    const recorded = await this.digest(ref, digest);
    if (ref.tag && current) {
      const repository = this.world.repository(ref.host, ref.repository, 'create') as RepositoryData;
      repository.tags[ref.tag] = current;
      if (current !== digest) await this.digest(ref, current);
    }
    this.#whole.set(reference, recorded);
    return recorded;
  }

  /** An image at a digest: the index or manifest's raw bytes, and each platform's manifest and configuration. */
  readonly #digests = new Map<string, Promise<Recorded>>();
  digest(ref: Reference, digest: string, whole = true): Promise<Recorded> {
    const key = `${ref.host}/${ref.repository}@${digest}${whole ? '' : ' index'}`;
    let once = this.#digests.get(key);
    if (!once) {
      once = this.#digest(ref, digest, whole);
      this.#digests.set(key, once);
    }
    return once;
  }

  async #digest(ref: Reference, digest: string, whole: boolean): Promise<Recorded> {
    const repository = this.world.repository(ref.host, ref.repository, 'create') as RepositoryData;
    const serve = (each: string) => {
      if (!repository.manifests.includes(each)) repository.manifests.push(each);
    };
    const top = await this.registry.manifest(ref, digest);
    this.world.blobs.put(top.bytes);
    serve(top.digest);
    this.counts.images++;
    const json = JSON.parse(top.bytes.toString('utf-8')) as {
      mediaType?: string;
      manifests?: { digest: string; platform?: { os?: string; architecture?: string } }[];
      config?: { digest: string };
    };
    const recorded: Recorded = { ref: { ...ref, digest }, digest, platforms: [] };
    if (!whole) return recorded;
    const platformOf = async (manifestDigest: string, single?: Buffer) => {
      const bytes = single ?? (await this.registry.manifest(ref, manifestDigest)).bytes;
      this.world.blobs.put(bytes);
      serve(manifestDigest);
      recorded.platforms.push(manifestDigest);
      const config = (JSON.parse(bytes.toString('utf-8')) as { config?: { digest?: string } }).config?.digest;
      if (!config) return undefined;
      const configBytes = await this.registry.blob(ref, config);
      this.world.blobs.put(configBytes);
      return JSON.parse(configBytes.toString('utf-8')) as Record<string, unknown>;
    };
    if (isIndex(json.mediaType) || Array.isArray(json.manifests)) {
      for (const platform of PLATFORMS) {
        const entry = (json.manifests ?? []).find(
          (each) => each.platform?.os === platform.os && each.platform.architecture === platform.architecture,
        );
        if (!entry) continue;
        const config = await platformOf(entry.digest);
        if (platform.architecture === 'amd64') {
          recorded.amd64 = entry.digest;
          recorded.config = config;
        }
      }
    } else {
      recorded.amd64 = digest;
      recorded.config = await platformOf(digest, top.bytes);
    }
    return recorded;
  }

  /** A tag's digest now, and its index's bytes, so a listing names it and a pull of it finds its manifest. */
  async listed(ref: Reference, tag: string) {
    const digest = await this.registry.digest(ref, tag);
    await this.digest(ref, digest, false);
    const repository = this.world.repository(ref.host, ref.repository, 'create') as RepositoryData;
    repository.tags[tag] = digest;
  }

  /**
   * The tags of an image's line to record, by the scan's rules (choose.ts): the newest few after the pin whole, with
   * their contents queued, and the rest of the line listed.
   */
  async tags(reference: string, priority: number) {
    const ref = parseReference(reference);
    const { repository: pinned } = splitReference(reference);
    if (!ref.tag || this.#tagged.has(`${ref.host}/${ref.repository}:${ref.tag}`)) return;
    this.#tagged.add(`${ref.host}/${ref.repository}:${ref.tag}`);
    let all: string[];
    try {
      all = await this.registry.tags(ref);
    } catch (error) {
      this.missed.push(`tags of ${ref.host}/${ref.repository}: ${(error as Error).message}`);
      return;
    }
    const named = [...(NAMED_TAGS[pinned] ?? []), ...(NAMED_TAGS[`${ref.host}/${ref.repository}`] ?? [])];
    const choice = chooseTags(ref.tag, all, { newer: this.options.newer, named });
    await pool(choice.whole, 4, async (tag, index) => {
      const target = `${ref.host}/${ref.repository}:${tag}`;
      const recorded = await this.image(target);
      // The pinned tag too where it has moved on from the pin's digest: what it serves now is a fix the scan reads.
      if (recorded && (tag !== ref.tag || recorded.digest !== ref.digest))
        this.queue(target, recorded, named.includes(tag) ? 2 : priority + index, `after ${reference}`);
    });
    await pool(choice.listed, 4, (tag) =>
      this.listed(ref, tag).catch((error: unknown) => {
        this.missed.push(`tag ${ref.host}/${ref.repository}:${tag}: ${(error as Error).message}`);
      }),
    );
  }

  /** An image's contents, queued for Trivy by priority. */
  queue(reference: string, recorded: Recorded, priority: number, why: string) {
    const key = recorded.amd64 ?? recorded.digest;
    const known = this.#contents.get(key);
    if (known && known.priority <= priority) return;
    this.#contents.set(key, { key, reference, recorded, priority, why });
  }

  /**
   * The copies CI keeps of an image (inventory.ts's `ciCopy`, `clusterCopy`), under the factory's GHCR as the code at
   * either side of the copies names it: served by digest, the same bytes as the image, so the same manifests; served
   * by tag, what the tag names there.
   */
  async copies(copy: string | undefined, original: Recorded | undefined) {
    if (!copy) return;
    const forms = new Set([copy, copy.replace(MIRROR_SCRATCH, MIRROR_REAL), copy.replace(MIRROR_REAL, MIRROR_SCRATCH)]);
    for (const form of forms) {
      const ref = parseReference(form);
      try {
        if (ref.digest && original) {
          const digest = await this.registry.digest(ref, ref.digest);
          if (digest !== ref.digest) continue;
          const repository = this.world.repository(ref.host, ref.repository, 'create') as RepositoryData;
          for (const each of [original.digest, ...original.platforms])
            if (!repository.manifests.includes(each)) repository.manifests.push(each);
        } else if (ref.tag) {
          // Asked first, so a copy not kept is no image the recording missed.
          await this.registry.digest(ref);
          await this.image(form);
        }
      } catch {
        // Not copied there: the scan reads the image's own registry instead, as it does in CI.
      }
    }
  }

  /** Every image recorded whole, by the reference it was recorded at. */
  wholeImages(): [string, Recorded][] {
    return [...this.#whole.entries()];
  }

  /** What Node an image runs, read by the pin step's own reader, whose every answer is recorded. */
  async node(reference: string, recorded: Recorded) {
    const { repository } = splitReference(reference);
    if (!runsNode(repository)) return;
    try {
      const node = await nodeInImage(repository, recorded.digest, (url, init) => this.recordingGet(url, init));
      this.log(`  ${reference} runs Node ${node}`);
    } catch (error) {
      this.missed.push(`Node in ${reference}: ${(error as Error).message}`);
    }
  }

  /**
   * A `Get` for registry.ts's readers that keeps what they read: each manifest and blob into the world's blobs, served
   * by its repository. Docker Hub's by digest are asked of its copy first (registry.ts).
   */
  async recordingGet(url: string, init?: RequestInit): Promise<Response> {
    const method = (init?.method ?? 'GET') as 'GET' | 'HEAD';
    const headers = Object.fromEntries(new Headers(init?.headers).entries());
    const parsed = /^https:\/\/([^/]+)\/v2\/(.+)\/(manifests|blobs)\/(sha256:[0-9a-f]{64})$/.exec(url);
    if (!parsed) return asResponse(await this.http.get(url, { method, headers, keep: false }), method);
    const [, host = '', name = '', kind = '', digest = ''] = parsed;
    const ref: Reference = { host, repository: name };
    // By digest, through the recording's own reader, which asks for its token and holds the bytes to the digest.
    const bytes =
      kind === 'manifests' ? (await this.registry.manifest(ref, digest)).bytes : await this.registry.blob(ref, digest);
    this.world.blobs.put(bytes);
    if (kind === 'manifests') {
      const repository = this.world.repository(host, name, 'create') as RepositoryData;
      if (!repository.manifests.includes(digest)) repository.manifests.push(digest);
    }
    return asResponse({ url, status: 200, headers: { 'docker-content-digest': digest }, body: bytes }, method);
  }

  /** Reads the contents queued, the most wanted first, until the time given for them runs out. */
  async contents(until: number) {
    const jobs = [...this.#contents.values()].sort((a, b) => a.priority - b.priority);
    this.log(`Contents: ${jobs.length} images for Trivy, ${this.options.concurrency} at a time`);
    const reports = join(this.cache, 'reports');
    mkdirSync(reports, { recursive: true });
    let done = 0;
    await pool(jobs, this.options.concurrency, async (job) => {
      if (Date.now() > until && job.priority > 1) {
        this.counts.contentsSkipped++;
        this.missed.push(`contents of ${job.reference} (${job.why}): the time given ran out`);
        return;
      }
      const ref = job.recorded.ref;
      const file = join(reports, `${sha(`${ref.host}/${ref.repository}@${job.recorded.digest}`)}.json`);
      let report: Report;
      if (existsSync(file)) report = JSON.parse(readFileSync(file, 'utf-8')) as Report;
      else {
        // Docker Hub's from Google's copy of it first, then its own; any read tried twice, as a layer's download
        // may fail part way.
        const own = `${ref.host === HUB_HOST ? 'docker.io' : ref.host}/${ref.repository}@${job.recorded.digest}`;
        const forms =
          ref.host === HUB_HOST ? [`${HUB_COPY}/${ref.repository}@${job.recorded.digest}`, own] : [own, own];
        report = await this.trivy.image(forms[0] as string).catch(() => this.trivy.image(forms[1] as string));
        writeFileSync(file, JSON.stringify(report));
      }
      const contents = contentsOf(report);
      if (job.recorded.amd64) this.world.data.contents[job.recorded.amd64] = contents;
      this.world.data.contents[job.recorded.digest] = contents;
      this.findings.push(...findingsIn(report));
      this.counts.contents++;
      if (++done % 10 === 0) this.log(`  contents: ${done} of ${jobs.length} read`);
    }).then((results) => {
      results.forEach((result, index) => {
        if (!result.ok)
          this.missed.push(`contents of ${jobs[index]?.reference}: ${(result.error as Error).message.slice(0, 300)}`);
      });
    });
  }

  // Ours.

  /** An image of ours: its manifests, its SBOMs verified against its signer, and its signature as `build.yml` gave it. */
  async ours(item: Item) {
    const reference = item.image ?? item.name;
    const recorded = await this.image(reference);
    if (!recorded) return;
    this.queue(reference, recorded, 3, 'ours');
    const signer = item.signer;
    if (!signer) {
      this.missed.push(`${reference}: no signer the scan names, so no signature or SBOM`);
      return;
    }
    const tools = {
      ...this.trivy.tools(),
      attestations: (image: string, identity: string) => this.attestations(image, identity),
    };
    const read = await readOurs(tools, {
      item,
      key: itemKey(item),
      label: reference,
      image: reference,
      signer,
    });
    if (read.unreadable) this.missed.push(`${reference}'s SBOM: ${read.unreadable}`);
    for (const report of read.reports) this.findings.push(...findingsIn(report as Report));
    const predicates = await this.attestations(reference, signer).catch(() => []);
    const labels = ((recorded.config?.config as { Labels?: Record<string, string> } | undefined)?.Labels ??
      {}) as Record<string, string>;
    const revision = labels['org.opencontainers.image.revision'];
    const workflowRepository = /^https:\/\/github\.com\/([^/]+\/[^/]+)\//.exec(signer)?.[1];
    const signature: Signature = {
      identity: signer,
      issuer: OIDC_ISSUER,
      ...(workflowRepository ? { workflowRepository } : {}),
      workflowRef: 'refs/heads/main',
      ...(revision ? { workflowSha: revision } : {}),
    };
    const verified = await this.verify(reference, signature);
    const signed = this.world.data.signed[recorded.digest] ?? { signatures: [], attestations: [] };
    if (verified) signed.signatures.push(signature);
    else this.missed.push(`${reference}: cosign did not verify build.yml's signature on main; recorded unsigned`);
    for (const predicate of predicates)
      signed.attestations.push({
        signer: signature,
        predicateType: 'https://spdx.dev/Document',
        predicate: this.world.blobs.putJson(predicate),
      });
    this.world.data.signed[recorded.digest] = signed;
    this.log(`  ${reference}: ${verified ? 'signed' : 'not signed'}, ${predicates.length} SBOMs`);
  }

  /** The SPDX predicates cosign verifies an image's attestations against a signer for, as scan.ts's realTools reads them. */
  readonly #attested = new Map<string, Promise<unknown[]>>();
  attestations(image: string, signer: string): Promise<unknown[]> {
    let once = this.#attested.get(`${image} ${signer}`);
    if (!once) {
      once = (async () => {
        const file = join(this.cache, 'cosign', `${sha(`attest ${image} ${signer}`)}.jsonl`);
        let stdout: string;
        if (existsSync(file)) stdout = readFileSync(file, 'utf-8');
        else {
          const ran = await run(
            'cosign',
            [
              'verify-attestation',
              '--type',
              'spdxjson',
              '--certificate-identity',
              signer,
              '--certificate-oidc-issuer',
              OIDC_ISSUER,
              image,
            ],
            { timeoutMs: 10 * 60_000, env: this.env() },
          );
          stdout = ran.stdout.toString('utf-8');
          mkdirSync(join(this.cache, 'cosign'), { recursive: true });
          writeFileSync(file, stdout);
        }
        return stdout
          .split('\n')
          .filter((line) => line.trim())
          .map((line) => {
            const envelope = JSON.parse(line) as { payload: string };
            return (JSON.parse(Buffer.from(envelope.payload, 'base64').toString('utf-8')) as { predicate: unknown })
              .predicate;
          });
      })();
      this.#attested.set(`${image} ${signer}`, once);
    }
    return once;
  }

  /** Whether cosign verifies an image's signature with every claim a signature of `build.yml` on main carries. */
  async verify(image: string, signature: Signature): Promise<boolean> {
    const file = join(this.cache, 'cosign', `${sha(`verify ${image} ${JSON.stringify(signature)}`)}.verdict`);
    if (existsSync(file)) return readFileSync(file, 'utf-8') === 'verified';
    const args = [
      'verify',
      '--certificate-identity',
      signature.identity,
      '--certificate-oidc-issuer',
      signature.issuer,
      ...(signature.workflowRepository
        ? ['--certificate-github-workflow-repository', signature.workflowRepository]
        : []),
      ...(signature.workflowRef ? ['--certificate-github-workflow-ref', signature.workflowRef] : []),
      ...(signature.workflowSha ? ['--certificate-github-workflow-sha', signature.workflowSha] : []),
      image,
    ];
    const verdict = await run('cosign', args, { timeoutMs: 5 * 60_000, env: this.env() }).then(
      () => 'verified',
      (error: unknown) => `refused: ${(error as Error).message}`,
    );
    mkdirSync(join(this.cache, 'cosign'), { recursive: true });
    writeFileSync(file, verdict);
    return verdict === 'verified';
  }

  // Charts.

  /** A chart repository's index, as JSON through yq, as the scan reads YAML: its entries, by chart. */
  readonly #indexes = new Map<string, Promise<Record<string, ChartVersion[]>>>();
  index(repo: string): Promise<Record<string, ChartVersion[]>> {
    const key = repo.replace(/\/$/, '');
    let once = this.#indexes.get(key);
    if (!once) {
      once = (async () => {
        const answer = await this.http.get(`${key}/index.yaml`, { timeoutMs: 300_000 });
        if (answer.status !== 200) throw new Error(`${key}/index.yaml: ${answer.status}`);
        const file = join(this.work, `index-${sha(key).slice(0, 12)}.yaml`);
        writeFileSync(file, answer.body);
        const read = await run('yq', ['eval', '--output-format=json', '--indent=0', '.entries', file], {
          timeoutMs: 5 * 60_000,
          env: { PATH: process.env.PATH ?? '' },
        });
        return JSON.parse(read.stdout.toString('utf-8')) as Record<string, ChartVersion[]>;
      })();
      this.#indexes.set(key, once);
    }
    return once;
  }

  /** A chart version's tarball, downloaded from its index's URL after any redirect, and kept by that URL. */
  async tarball(repo: string, entry: ChartVersion): Promise<string | undefined> {
    const first = entry.urls[0];
    if (!first) return undefined;
    const url = new URL(first, `${repo.replace(/\/$/, '')}/`).toString();
    const answer = await this.http.get(url, { timeoutMs: 300_000 });
    if (answer.status !== 200) {
      this.missed.push(`chart ${entry.name} ${entry.version}: ${url} answered ${answer.status}`);
      return undefined;
    }
    this.world.data.downloads[url] = this.world.blobs.put(answer.body);
    const file = join(this.cache, 'charts', `${entry.name}-${entry.version}.tgz`);
    mkdirSync(join(this.cache, 'charts'), { recursive: true });
    writeFileSync(file, answer.body);
    return file;
  }

  /** A chart rendered by the real Helm with the checkout's values, as scan.ts's `helmTemplateArgs` gives Argo CD's. */
  async render(chart: Chart, root: string, tarball: string, kubeVersion?: string, apiVersions?: readonly string[]) {
    const file = join(this.cache, 'renders', `${sha(`${root} ${JSON.stringify(chart)} ${kubeVersion}`)}.yaml`);
    if (existsSync(file)) return readFileSync(file, 'utf-8');
    const args = helmTemplateArgs(chart, root, kubeVersion, apiVersions);
    if (args[3] !== '--repo' || args[5] !== '--version') throw new Error('helm template is given its chart otherwise');
    const home = mkdtempSync(join(this.work, 'helm-'));
    const ran = await run('helm', ['template', args[1] ?? '', tarball, ...args.slice(7)], {
      timeoutMs: 5 * 60_000,
      env: {
        PATH: process.env.PATH ?? '',
        HOME: home,
        HELM_CACHE_HOME: join(home, 'cache'),
        HELM_CONFIG_HOME: join(home, 'config'),
        HELM_DATA_HOME: join(home, 'data'),
      },
    });
    this.counts.renders++;
    mkdirSync(join(this.cache, 'renders'), { recursive: true });
    writeFileSync(file, ran.stdout);
    return ran.stdout.toString('utf-8');
  }

  async charts(items: Item[], root: string) {
    const kubeVersion = kubeVersionOf(items);
    const apiVersions = apiVersionsOf(root);
    const charts = items.filter((item) => item.kind === 'chart' && item.chart);
    const installed = new Map<string, Set<string>>();
    for (const item of charts) {
      const chart = item.chart as Chart;
      const key = chart.repo.replace(/\/$/, '');
      installed.set(key, new Set([...(installed.get(key) ?? []), chart.chart]));
    }
    // Each repository's index, kept for the charts installed and those they depend on from the same repository.
    for (const [repo, names] of installed) {
      let entries: Record<string, ChartVersion[]>;
      try {
        entries = await this.index(repo);
      } catch (error) {
        this.missed.push(`chart repository ${repo}: ${(error as Error).message}`);
        continue;
      }
      const kept = new Set(names);
      for (const name of names)
        for (const entry of entries[name] ?? [])
          for (const dependency of (entry.dependencies ?? []) as { name?: string; repository?: string }[])
            if (dependency.name && dependency.repository?.replace(/\/$/, '') === repo && entries[dependency.name])
              kept.add(dependency.name);
      this.world.data.charts[repo] = Object.fromEntries(
        [...kept].map((name) => [
          name,
          [...(entries[name] ?? [])].sort((a, b) => compareVersions(b.version, a.version)),
        ]),
      );
      this.counts.charts += kept.size;
      this.log(`  ${repo}: ${[...kept].join(', ')}`);
    }
    // Each chart at its pin and at the versions after it the scan may render, downloaded and rendered with our values.
    for (const item of charts) {
      const chart = item.chart as Chart;
      const repo = chart.repo.replace(/\/$/, '');
      const versions = this.world.data.charts[repo]?.[chart.chart] ?? [];
      const chosen = chooseChartVersions(
        versions.map((entry) => entry.version),
        chart.version,
      );
      for (const named of NAMED_CHARTS[chart.chart] ?? [])
        if (!chosen.includes(named) && versions.some((entry) => entry.version === named)) chosen.push(named);
      for (const [index, version] of [chart.version, ...chosen].entries()) {
        const entry = versions.find((each) => each.version === version);
        if (!entry) {
          this.missed.push(`chart ${chart.chart} ${version}: not in its index`);
          continue;
        }
        const tarball = await this.tarball(repo, entry);
        if (!tarball) continue;
        await this.dependencies(repo, entry);
        let rendered: string;
        try {
          rendered = await this.render({ ...chart, version }, root, tarball, kubeVersion, apiVersions);
        } catch (error) {
          this.missed.push(`chart ${item.name} ${version} does not render: ${(error as Error).message.slice(0, 200)}`);
          continue;
        }
        const images = imagesIn(rendered);
        const pinned = index === 0;
        this.log(`  ${item.name} ${version}: ${images.length} images`);
        await pool(images, 4, async (image) => {
          const recorded = await this.image(image);
          if (!recorded) return;
          this.queue(image, recorded, pinned ? 1 : 4 + Math.min(index, 10) / 10, `${item.name} ${version}`);
          if (pinned) {
            await this.copies(clusterCopy(image), recorded);
            // A chart's image a values file pins is a pin of its own: its line is recorded as an image's.
            if (splitReference(image).digest) await this.tags(image, 3);
          }
        });
      }
    }
  }

  /** The tarballs of the charts a chart version depends on, from the same repository, at the versions it names. */
  async dependencies(repo: string, entry: ChartVersion) {
    for (const dependency of (entry.dependencies ?? []) as { name?: string; version?: string; repository?: string }[]) {
      if (!dependency.name || dependency.repository?.replace(/\/$/, '') !== repo) continue;
      const found = this.world.data.charts[repo]?.[dependency.name]?.find(
        (each) => each.version === dependency.version,
      );
      if (found) await this.tarball(repo, found);
    }
  }

  // k3s.

  /** k3s's lists of images: the pinned release's, and those after it on its line, the newest few's images recorded. */
  async k3s(items: Item[]) {
    const release = items.find((item) => item.kind === 'k3s-release');
    const node = items.find((item) => item.kind === 'k3s');
    if (!release?.list || !node?.image) return;
    const pinnedRelease = decodeURIComponent(/\/download\/([^/]+)\//.exec(release.list)?.[1] ?? '');
    let tags: string[] = [];
    try {
      tags = await this.registry.tags(parseReference(node.image));
    } catch (error) {
      this.missed.push(`k3s's node image's tags: ${(error as Error).message}`);
    }
    const line = k3sLine(pinnedRelease, tags);
    const newest = newestReleases(line, 3);
    this.log(`  k3s ${pinnedRelease}: ${line.length} releases after it on its line (${line.join(', ')})`);
    for (const each of [pinnedRelease, ...line]) {
      const url = `https://github.com/k3s-io/k3s/releases/download/${encodeURIComponent(each)}/k3s-images.txt`;
      const answer = await this.http.get(url, { timeoutMs: 120_000 });
      if (answer.status !== 200) {
        this.missed.push(`${url}: ${answer.status}`);
        continue;
      }
      const digest = this.world.blobs.put(answer.body);
      this.world.data.downloads[url] = digest;
      this.world.data.downloads[url.replace('%2B', '+')] = digest;
      const nodeTag = `${node.image.replace(/:[^:/]+$/, '')}:${each.replace('+k3s', '-k3s')}`;
      const pinned = each === pinnedRelease;
      if (!pinned && !newest.includes(each)) {
        await this.listed(parseReference(nodeTag), each.replace('+k3s', '-k3s')).catch(() => {});
        continue;
      }
      const listed = answer.body
        .toString('utf-8')
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => line && !line.startsWith('#'));
      if (!pinned) {
        const recorded = await this.image(nodeTag);
        if (recorded) this.queue(nodeTag, recorded, 5, `k3s ${each}`);
      }
      await pool(listed, 4, async (image) => {
        const recorded = await this.image(image);
        if (!recorded) return;
        this.queue(image, recorded, pinned ? 1 : 5, `k3s ${each}`);
        if (pinned) await this.copies(clusterCopy(image), recorded);
      });
    }
  }

  // GitHub's releases, and the tools' downloads.

  async releases(repositories: string[]) {
    for (const repository of repositories) {
      const url = `https://api.github.com/repos/${repository}/releases?per_page=100`;
      const answer = await this.http.get(url, {
        headers: { accept: 'application/vnd.github+json', 'x-github-api-version': '2022-11-28' },
      });
      if (answer.status !== 200) {
        this.missed.push(`${repository}'s releases: ${answer.status} ${answer.body.toString('utf-8').slice(0, 120)}`);
        continue;
      }
      const left = answer.headers['x-ratelimit-remaining'];
      const body = JSON.parse(answer.body.toString('utf-8')) as Record<string, unknown>[];
      this.world.data.releases[repository] = body.map(trimRelease);
      this.log(`  ${repository}: ${body.length} releases${left ? ` (${left} anonymous reads left this hour)` : ''}`);
    }
  }

  async tools(checkouts: string[]) {
    if (this.options.toolContents === 'none') return;
    for (const root of checkouts) {
      const lockFile = join(root, 'mise.lock');
      if (!existsSync(lockFile)) continue;
      const lock = readFileSync(lockFile, 'utf-8');
      const toml = existsSync(join(root, 'mise.toml')) ? readFileSync(join(root, 'mise.toml'), 'utf-8') : '';
      for (const [tool, pinned] of miseTools(lock)) {
        const repository = aquaRepository(lock, tool);
        if (!repository || !toolUrl(lock, tool, pinned)) continue;
        const range = miseRange(toml, tool) ?? pinned.split('.')[0] ?? '';
        const versions =
          this.options.toolContents === 'pinned'
            ? [pinned]
            : [
                pinned,
                ...(this.world.data.releases[repository] ?? [])
                  .map((release) => release.tag_name.replace(/^(.*\/)?v/, ''))
                  .filter((v) => (v === range || v.startsWith(`${range}.`)) && compareVersions(v, pinned) > 0),
              ];
        for (const version of versions) {
          const url = toolUrl(lock, tool, version);
          if (!url || this.world.data.tools[url]) continue;
          if (Date.now() > this.deadline) {
            this.missed.push(`${tool} ${version}'s contents: the time given ran out`);
            continue;
          }
          try {
            this.world.data.tools[url] = await this.tool(url);
            this.log(`  ${tool} ${version}: read`);
          } catch (error) {
            this.missed.push(`${tool} ${version}'s contents: ${(error as Error).message.slice(0, 200)}`);
          }
        }
      }
    }
  }

  /** A tool's download unpacked, read by Trivy as deadlines.ts's `tool` reads it, its packages listed. */
  async tool(url: string) {
    const file = join(this.cache, 'reports', `${sha(`tool ${url}`)}.json`);
    let report: Report;
    if (existsSync(file)) report = JSON.parse(readFileSync(file, 'utf-8')) as Report;
    else {
      const answer = await this.http.get(url, { timeoutMs: 600_000, keep: false });
      if (answer.status !== 200) throw new Error(`${url}: ${answer.status}`);
      const dir = this.trivy.temp();
      writeFileSync(join(dir, 'release.tar.gz'), answer.body);
      await run(
        'tar',
        ['--extract', '--gzip', '--no-same-owner', '--file', join(dir, 'release.tar.gz'), '--directory', dir],
        {
          timeoutMs: 5 * 60_000,
        },
      );
      rmSync(join(dir, 'release.tar.gz'));
      report = await this.trivy.report(['rootfs', '--scanners', 'vuln', '--list-all-pkgs', '/src'], dir);
      mkdirSync(join(this.cache, 'reports'), { recursive: true });
      writeFileSync(file, JSON.stringify(report));
      rmSync(dir, { recursive: true, force: true });
    }
    this.findings.push(...findingsIn(report));
    return contentsOf(report);
  }

  // Node.

  async nodeReleases(lines: Map<string, string>) {
    const index = JSON.parse(await this.http.text('https://nodejs.org/dist/index.json')) as Record<string, unknown>[];
    this.world.data.node.releases = index as { version: string; date: string }[];
    for (const release of this.world.data.node.releases) {
      const version = release.version.replace(/^v/, '');
      const major = version.split('.')[0] ?? '';
      const oldest = lines.get(major);
      if (!oldest || compareVersions(version, oldest) < 0) continue;
      const answer = await this.http.get(`https://nodejs.org/dist/v${version}/SHASUMS256.txt`);
      if (answer.status === 200) this.world.data.node.shasums[version] = this.world.blobs.put(answer.body);
      else this.missed.push(`Node ${version}'s SHASUMS256.txt: ${answer.status}`);
    }
    this.world.data.node.database = JSON.parse(await this.http.text(NODE_DATABASE)) as Record<
      string,
      Record<string, unknown>
    >;
    this.log(
      `  ${index.length} releases, ${Object.keys(this.world.data.node.shasums).length} SHASUMS256.txt, ${Object.keys(this.world.data.node.database).length} entries of Node's database`,
    );
  }

  // npm.

  /**
   * Every package the lockfiles resolve, and those a newer release of one depends on, transitively, up to the bound:
   * a locked package's every version after its oldest locked one is followed; a package reached only through another,
   * the versions a range may take (`reachedVersions`).
   */
  async npm(locked: Map<string, Set<string>>) {
    const dir = join(this.cache, 'npm');
    mkdirSync(dir, { recursive: true });
    const seen = new Set<string>(locked.keys());
    let level = [...locked.keys()].sort();
    let depth = 0;
    while (level.length) {
      const room = this.options.npmBound - this.counts.npm;
      if (room <= 0 || Date.now() > this.deadline) {
        this.counts.npmCut += level.length;
        this.missed.push(
          `npm: ${level.length} packages at depth ${depth} and all past them not kept (${room <= 0 ? `the bound of ${this.options.npmBound}` : 'the time given ran out'})`,
        );
        break;
      }
      const taken = level.slice(0, room);
      if (taken.length < level.length) {
        this.counts.npmCut += level.length - taken.length;
        this.missed.push(`npm: ${level.length - taken.length} packages at depth ${depth} cut by the bound`);
      }
      this.log(`  npm depth ${depth}: ${taken.length} packages`);
      const next = new Set<string>();
      await pool(taken, 16, async (name) => {
        const pkg = await this.packument(name, dir);
        if (!pkg) return;
        this.world.setNpmPackage(pkg);
        this.counts.npm++;
        const versions = locked.has(name)
          ? [
              ...(locked.get(name) ?? []),
              ...newerVersions(pkg, [...(locked.get(name) ?? [])].sort(compareVersions)[0] ?? '0.0.0'),
            ]
          : reachedVersions(pkg);
        for (const version of versions)
          for (const dependency of dependenciesOf(pkg.versions[version]))
            if (!seen.has(dependency)) {
              seen.add(dependency);
              next.add(dependency);
            }
      });
      level = [...next].sort();
      depth++;
    }
  }

  async packument(name: string, dir: string) {
    const file = join(dir, npmFile(name));
    if (existsSync(file)) {
      const text = readFileSync(file, 'utf-8');
      if (text !== 'null') return JSON.parse(text) as ReturnType<typeof trimPackument>;
      this.missed.push(`npm has no package ${name}`);
      return undefined;
    }
    try {
      const answer = await this.http.get(npmUrl(name), {
        headers: { accept: 'application/json' },
        keep: false,
        timeoutMs: 300_000,
      });
      if (answer.status === 404) {
        writeFileSync(file, 'null');
        this.missed.push(`npm has no package ${name}`);
        return undefined;
      }
      if (answer.status !== 200) throw new Error(`${answer.status}`);
      const pkg = trimPackument(JSON.parse(answer.body.toString('utf-8')) as Record<string, unknown>);
      writeFileSync(file, JSON.stringify(pkg));
      return pkg;
    } catch (error) {
      this.missed.push(`npm's ${name}: ${(error as Error).message}`);
      return undefined;
    }
  }
}

/** A GitHub release, as the releases API gives it, without its notes, its author or its reactions. */
function trimRelease(release: Record<string, unknown>): Release {
  const assets = (Array.isArray(release.assets) ? release.assets : []) as Record<string, unknown>[];
  return {
    id: Number(release.id),
    tag_name: String(release.tag_name),
    name: String(release.name ?? release.tag_name),
    draft: release.draft === true,
    prerelease: release.prerelease === true,
    created_at: String(release.created_at),
    published_at: typeof release.published_at === 'string' ? release.published_at : null,
    assets: assets.map((asset) => ({
      id: Number(asset.id),
      name: String(asset.name),
      size: Number(asset.size),
      content_type: String(asset.content_type ?? 'application/octet-stream'),
      created_at: String(asset.created_at),
      updated_at: String(asset.updated_at),
      browser_download_url: String(asset.browser_download_url),
      ...(typeof asset.digest === 'string' ? { digest: asset.digest } : {}),
    })),
  };
}

/** The recording, every step, then the world saved. */
export async function record(options: RecordOptions) {
  const r = new Recorder(options);
  const roots = options.checkouts.map((checkout) => resolve(checkout));
  r.log(`Recording a world of ${roots.join(' and ')} into ${options.out}, for ${minutes(options.budgetMs)} at most`);

  // 1. The list, by the scan's own reader, in each checkout.
  const sides = roots.map((root) => ({ root, items: inventory(root).items }));
  for (const side of sides) r.log(`The list of ${side.root}: ${side.items.length} items`);
  const factory = sides.find((side) => existsSync(join(side.root, 'deploy/images/trivy/Dockerfile')));
  const pin = factory && trivyPin(readFileSync(join(factory.root, 'deploy/images/trivy/Dockerfile'), 'utf-8'));
  if (!pin?.[1]) throw new Error('no checkout pins Trivy in deploy/images/trivy/Dockerfile');
  r.trivy = new Trivy({ image: pin[1], cache: join(r.cache, 'trivy'), dockerConfig: r.dockerConfig, work: r.work });

  // Trivy's databases, pulled once into the recording's cache, as scan.ts's `databases` pulls them.
  const cache = join(r.cache, 'trivy');
  if (!existsSync(join(cache, 'db', 'metadata.json'))) {
    r.log(`Trivy ${pin[2]}'s databases`);
    for (const args of [
      ['--download-db-only', '--db-repository', 'ghcr.io/aquasecurity/trivy-db:2'],
      ['--download-java-db-only', '--java-db-repository', 'ghcr.io/aquasecurity/trivy-java-db:1'],
    ])
      await run(
        'docker',
        [
          'run',
          '--rm',
          '-e',
          'DOCKER_CONFIG=/docker',
          '-v',
          `${r.dockerConfig}:/docker:ro`,
          '-v',
          `${cache}:/cache`,
          pin[1],
          'image',
          '--cache-dir',
          '/cache',
          '--quiet',
          ...args,
        ],
        { timeoutMs: 15 * 60_000 },
      );
  }

  // 2. The lockfiles, each read by Trivy as scan.ts's `readLockfile` reads one; and what they resolve, for npm.
  r.log('Lockfiles');
  const locked = new Map<string, Set<string>>();
  for (const side of sides)
    for (const item of side.items.filter((each) => each.kind === 'lockfile')) {
      const read = await readLockfile(r.trivy.tools(), side.root, { item, key: itemKey(item), label: item.file });
      if (read.unreadable) r.missed.push(`lockfile ${item.file}: ${read.unreadable}`);
      for (const report of read.reports) r.findings.push(...findingsIn(report as Report));
      for (const [name, versions] of lockedIn(readFileSync(join(side.root, item.file), 'utf-8')))
        locked.set(name, new Set([...(locked.get(name) ?? []), ...versions]));
      r.log(`  ${side.root.split('/').at(-1)} ${item.file}: ${read.reports.length} documents read`);
    }
  // npm's documents, read beside the images, as they ask of other hosts.
  const npm = r.npm(locked).catch((error: unknown) => {
    r.missed.push(`npm: ${(error as Error).message}`);
  });

  // 3. Images: every pin, its line's newest after it, and CI's copies.
  r.log('Images');
  for (const side of sides) {
    const images = side.items.filter((item) => item.image && !['ours', 'chart', 'k3s-release'].includes(item.kind));
    await pool(images, 4, async (item) => {
      const reference = item.image as string;
      const recorded = await r.image(reference);
      if (!recorded) return;
      r.queue(reference, recorded, 1, `${item.kind} ${item.file}`);
      await r.copies(item.ci ?? ciCopy(reference), recorded);
      await r.copies(clusterCopy(reference), recorded);
      await r.tags(reference, 3);
    });
  }
  for (const reference of options.also) {
    const recorded = await r.image(reference);
    if (recorded) r.queue(reference, recorded, 2, 'asked for');
  }

  // 4. Ours, and the scan's proof: signatures and SBOMs by the real cosign.
  r.log('Images of ours');
  const proof: Item = {
    kind: 'ours',
    name: PROOF.image,
    file: PROOF.file,
    line: 1,
    image: PROOF.image,
    signer: PROOF.signer,
  };
  for (const item of [...sides.flatMap((side) => side.items.filter((each) => each.kind === 'ours')), proof])
    await r.ours(item).catch((error: unknown) => {
      r.missed.push(`ours ${item.name}: ${(error as Error).message.slice(0, 300)}`);
    });

  // 5. Charts, rendered by the real Helm with the factory's values; k3s's lists.
  if (factory) {
    r.log('Charts');
    await r.charts(factory.items, factory.root);
    r.log('k3s');
    await r.k3s(factory.items);
  }

  // 6. The Node each image runs, by the pin step's reader.
  r.log('Node in images');
  for (const [reference, recorded] of r.wholeImages()) await r.node(reference, recorded);

  // 7. Node's releases, from the oldest each line pins up.
  r.log("Node's releases");
  const oldest = new Map<string, string>();
  const note = (version: string | undefined) => {
    const v = version?.match(/^v?(\d+\.\d+\.\d+)/)?.[1];
    if (!v) return;
    const major = v.split('.')[0] ?? '';
    const known = oldest.get(major);
    if (!known || compareVersions(v, known) < 0) oldest.set(major, v);
  };
  for (const side of sides) {
    note(
      miseTools(
        existsSync(join(side.root, 'mise.lock')) ? readFileSync(join(side.root, 'mise.lock'), 'utf-8') : '',
      ).get('node'),
    );
    for (const item of side.items)
      if (item.image && /(^|\/)node:/.test(item.image)) note(splitReference(item.image).tag);
  }
  note('24.22.0');
  await r.nodeReleases(oldest).catch((error: unknown) => {
    r.missed.push(`Node's releases: ${(error as Error).message}`);
  });

  // 8. GitHub's releases of every tool mise pins, and of k3s and k3d; the tools' downloads' contents.
  r.log("GitHub's releases");
  const repositories = new Set(['k3s-io/k3s', 'k3d-io/k3d']);
  for (const side of sides) {
    const lockFile = join(side.root, 'mise.lock');
    if (!existsSync(lockFile)) continue;
    const lock = readFileSync(lockFile, 'utf-8');
    for (const tool of miseTools(lock).keys()) {
      const repository = aquaRepository(lock, tool);
      if (repository) repositories.add(repository);
    }
  }
  await r.releases([...repositories].sort());
  r.log("Tools' contents");
  await r.tools(roots);

  // 9. What each image holds, by the real Trivy, the pins first, until the time given runs out; npm's documents.
  const left = r.deadline - Date.now();
  await r.contents(Date.now() + Math.max(left - 5 * 60_000, 60_000));
  r.log('Waiting for npm');
  await npm;
  // The tarballs a step fetches itself: pnpm's releases its move may go to, and the host's binary of each (tarballs.ts).
  const pnpm = r.world.npmPackage('pnpm');
  const manager = roots
    .map(managerOf)
    .filter((v): v is string => Boolean(v))
    .sort(compareVersions)[0];
  for (const name of pnpm && manager ? SELF_UPDATE : []) {
    const pkg = r.world.npmPackage(name) ?? (await r.packument(name, join(r.cache, 'npm')));
    if (!pkg || !pnpm || !manager) continue;
    r.world.setNpmPackage(pkg);
    r.missed.push(...(await keepTarballs(r.world, r.http, pkg, wantedReleases(pnpm, manager))));
  }

  // 10. The advisories, from every report the real Trivy gave.
  r.world.data.advisories = advisoriesFromFindings(r.findings);
  r.world.data.recordedAt = r.started;
  r.log('Saving');
  r.world.save(options.out);
  const summary = {
    name: r.world.data.name,
    recordedAt: new Date(r.started).toISOString(),
    minutes: Number(((Date.now() - r.started) / 60_000).toFixed(1)),
    counts: {
      ...r.counts,
      repositories: Object.values(r.world.data.registries).reduce((n, each) => n + Object.keys(each).length, 0),
      manifests: Object.values(r.world.data.registries).reduce(
        (n, each) => n + Object.values(each).reduce((m, repo) => m + repo.manifests.length, 0),
        0,
      ),
      contents: Object.keys(r.world.data.contents).length,
      signed: Object.keys(r.world.data.signed).length,
      advisories: r.world.data.advisories.length,
      npmPackages: r.world.npmNames().length,
      chartRepositories: Object.keys(r.world.data.charts).length,
      releaseRepositories: Object.keys(r.world.data.releases).length,
      releases: Object.values(r.world.data.releases).reduce((n, each) => n + each.length, 0),
      downloads: Object.keys(r.world.data.downloads).length,
      tools: Object.keys(r.world.data.tools).length,
      trivyRuns: r.trivy.runs,
      http: r.http.counts,
    },
    missed: r.missed,
  };
  writeFileSync(join(options.out, 'record.json'), `${JSON.stringify(summary, null, 2)}\n`);
  // Trivy's databases, 3.4 GB: a world is read without them, and a recording made again pulls the day's.
  rmSync(cache, { recursive: true, force: true });
  r.log(`Done in ${summary.minutes} min: ${JSON.stringify(summary.counts)}`);
  r.log(`${r.missed.length} things not recorded: see ${join(options.out, 'record.json')}`);
  return summary;
}

export type { Recorded };
