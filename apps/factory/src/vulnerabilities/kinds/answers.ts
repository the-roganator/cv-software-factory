/**
 * The day's answers: everything a kind of pin asks of a registry, a release index or the checkout, each asked once a
 * run, so a finding's fix (deadlines.ts) and a routine update (routine.ts) of one pin read one answer.
 *
 * A source that does not answer (a fault after its retries, or an answer that is none) is thrown on as `Unanswered`,
 * by the name the log gives it, and kept in `unanswered`: it costs the results that asked it and no others, and the
 * log names it once, never what was asked of npm. Two readers ask a registry itself and keep its own error, because
 * they read the answer "there is no such thing" from it: `head`, and a chart's rendering, which is passed over.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Chart } from '../inventory.ts';
import { repositoryOf } from '../reference.ts';
import { type Finding, SEVERITIES, type Severity } from '../sarif.ts';
import { imagesIn, publisherOf, type TrivyReport } from '../scan.ts';

/** What the kinds read: the registries, the release indexes and the checkout, so the tests give recorded answers. */
export interface Registries {
  /** When npm published a version of a package, or undefined when npm has no such version. */
  published(name: string, version: string): Promise<string | undefined>;
  /**
   * A package's releases in npm's registry, for a routine move (routine.ts): each version that is no prerelease and
   * not deprecated, with when it was published, and the version its `latest` tag names; undefined when npm has no
   * such package. Absent, no package is listed as behind.
   */
  versions?(name: string): Promise<PackageVersions | undefined>;
  /** Node's releases, from its release index: each version with its day. */
  releases(): Promise<{ version: string; date: string }[]>;
  /** Every tag of an image's repository. */
  tags(repository: string): Promise<string[]>;
  /** Trivy's report of an image. */
  image(reference: string): Promise<TrivyReport>;
  /** An image's index digest, as `scripts/ci-images.sh current` reads one: the SHA-256 of its raw manifest. */
  digest(reference: string): Promise<string>;
  /**
   * An image's index digest, as `digest` gives it, asked with a HEAD, which no registry counts as a pull: for every
   * read that wants the digest alone. Absent, `digest` is asked.
   */
  served?(reference: string): Promise<string>;
  /** A chart's versions in its repository's index, each with when it was published. */
  chartVersions(repo: string, chart: string): Promise<{ version: string; created: string }[]>;
  /** A chart, rendered as the scan renders it, with its values files from the checkout. */
  render(chart: Chart, kubeVersion?: string): Promise<string>;
  /** A tool's releases, from its publisher's repository, as mise.lock names it, each with when it was published. */
  toolReleases(tool: string): Promise<{ version: string; published: string }[]>;
  /** Trivy's report of a tool's release, as mise.lock's download for linux-x64 at that version; none if not built. */
  tool(tool: string, version: string): Promise<TrivyReport | undefined>;
  /** A k3s release (`v1.37.2+k3s1`): when it was published, and the images its `k3s-images.txt` lists. */
  k3s(release: string): Promise<{ published: string; images: string[] } | undefined>;
  /** The Node release an image at a digest runs, as the pin step reads it, or undefined where it names none. */
  node(image: string, digest: string): Promise<string | undefined>;
  /** A file of the scanned checkout, or undefined. */
  file(path: string): string | undefined;
}

/** A package's releases, as `Registries.versions` gives them. */
export interface PackageVersions {
  latest?: string | undefined;
  versions: { version: string; published: string }[];
}

/** A source that gave no answer, by the name the log gives it: what costs the results that asked it their fix. */
export class Unanswered extends Error {
  readonly source: string;
  constructor(source: string) {
    super(`${source} could not be read`);
    this.source = source;
  }
}

/** The earliest time an image may say it was made: before it, the build set none (a reproducible one says 1970). */
export const EARLIEST = Date.parse('2000-01-01T00:00:00Z');

/** A time from its text, or not a number. */
export const time = (text: string | null | undefined) => (text ? Date.parse(text) : Number.NaN);

/** An error's first line, short enough for the log. */
export const firstLine = (error: unknown) =>
  (error instanceof Error ? error.message : String(error)).split('\n')[0]?.slice(0, 300);

/** Runs each task, a few at a time; the first failure is thrown once all have settled. */
export async function pool(tasks: (() => Promise<void>)[], size = 8) {
  let next = 0;
  let failed: unknown;
  const worker = async () => {
    while (next < tasks.length) {
      const task = tasks[next++];
      try {
        await task?.();
      } catch (error) {
        failed ??= error;
      }
    }
  };
  await Promise.all(Array.from({ length: size }, worker));
  if (failed) throw failed;
}

/** What a finding is known by in an image or a download: its package and its advisory. */
export const findingKey = (pkg: string, advisory: string) => JSON.stringify([pkg, advisory]);

/** The higher of Trivy's rating and the publisher's. */
export function severityOf(finding: Pick<Finding, 'severity' | 'publisher'>): Severity {
  const { severity, publisher } = finding;
  return publisher && SEVERITIES.indexOf(publisher) < SEVERITIES.indexOf(severity) ? publisher : severity;
}

/** Keeps the higher of two severities under a key. */
export function worst(rated: Map<string, Severity>, key: string, severity: Severity) {
  const seen = rated.get(key);
  if (seen === undefined || SEVERITIES.indexOf(severity) < SEVERITIES.indexOf(seen)) rated.set(key, severity);
}

/** An image, or a tool's download, as Trivy read it: when it says it was made, what it has, and how each is rated. */
export interface Scanned {
  /** None where the build set no time: a reproducible one (distroless's) says 1970. */
  created?: number | undefined;
  /** Each finding it has, by `findingKey`. */
  has: Set<string>;
  /** Each rated as a finding of the scan's is: the higher of Trivy's and the publisher's. */
  rated: Map<string, Severity>;
}

/** Trivy's report, as a kind reads it. */
export function scannedOf(report: TrivyReport): Scanned {
  let created: number | undefined = time(report.Metadata?.ImageConfig?.created);
  if (Number.isNaN(created) || created < EARLIEST) created = undefined;
  const has = new Set<string>();
  const rated = new Map<string, Severity>();
  for (const result of report.Results ?? [])
    for (const v of result.Vulnerabilities ?? [])
      if (v.PkgName && v.VulnerabilityID) {
        has.add(findingKey(v.PkgName, v.VulnerabilityID));
        const severity = SEVERITIES.includes(v.Severity as Severity) ? (v.Severity as Severity) : 'UNKNOWN';
        worst(rated, findingKey(v.PkgName, v.VulnerabilityID), severityOf({ severity, publisher: publisherOf(v) }));
      }
  return { created, has, rated };
}

/** The day's answers, each asked once. */
export interface Answers {
  /** A file of the scanned checkout, or undefined. */
  file(path: string): string | undefined;
  /** Every tag of an image's repository. */
  tags(repository: string): Promise<string[]>;
  /** A reference's index digest. */
  digest(reference: string): Promise<string>;
  /**
   * A reference's index digest, asked of its registry every time and with the registry's own error: for a reader that
   * tells "it has no such digest" (scan.ts's `isAnswer`) from a fault.
   */
  head(reference: string): Promise<string>;
  /** An image as Trivy reads it. With `dated`, one that gives no time it was made is said in the log, once. */
  scanned(reference: string, dated: boolean): Promise<Scanned>;
  /** The Node release the image at a reference runs, its digest given, or undefined where it names none. */
  node(reference: string, digest: string): Promise<string | undefined>;
  /** Node's releases, each with its day. */
  nodeReleases(): Promise<{ version: string; date: string }[]>;
  /** A k3s release: when it was published and the images it lists, or undefined where it has no published release. */
  k3s(release: string): Promise<{ published: string; images: string[] } | undefined>;
  /** A chart's versions, each with when its index says it was made. */
  chartVersions(chart: Chart): Promise<{ version: string; created: string }[]>;
  /** The images a chart runs at its version with our values, or undefined where it does not render: passed over. */
  rendered(chart: Chart): Promise<string[] | undefined>;
  /** When npm published a version of a package, in milliseconds; not a number where npm has no such version. */
  published(name: string, version: string): Promise<number>;
  /** A package's releases, or undefined where npm has no such package; absent where the sources list none. */
  versions: ((name: string) => Promise<PackageVersions | undefined>) | undefined;
  /** A tool's releases, each with when it was published. */
  toolReleases(tool: string): Promise<{ version: string; published: string }[]>;
  /** What a tool's download at a version has, or undefined where it is not built. */
  toolScanned(tool: string, version: string): Promise<Set<string> | undefined>;
  /** How many of each were asked, for the log: counted as they are asked, a routine update's among them. */
  looked: { npm: number; images: number; charts: number; tools: number };
  /** Each source that did not answer, by its name: why, and how many results it cost, which the caller counts. */
  unanswered: Map<string, { why: string; results: number }>;
}

/** The day's answers over the sources given. `kubeVersion` is the Kubernetes a chart is rendered for. */
export function answering(sources: Registries, log: (line: string) => void = () => {}, kubeVersion?: string): Answers {
  const looked = { npm: 0, images: 0, charts: 0, tools: 0 };
  const unanswered = new Map<string, { why: string; results: number }>();
  const asking = async <T>(source: string, ask: () => Promise<T>): Promise<T> => {
    try {
      return await ask();
    } catch (error) {
      if (error instanceof Unanswered) throw error;
      if (!unanswered.has(source)) unanswered.set(source, { why: firstLine(error) ?? '', results: 0 });
      throw new Unanswered(source);
    }
  };
  /** An answer asked once under its key, and kept, a failure too. */
  const kept = <T>() => {
    const answers = new Map<string, Promise<T>>();
    return (key: string, ask: () => Promise<T>) => {
      let once = answers.get(key);
      if (!once) {
        once = ask();
        answers.set(key, once);
      }
      return once;
    };
  };
  const tags = kept<string[]>();
  const digests = kept<string>();
  const images = kept<Scanned>();
  const undated = new Set<string>();
  const k3s = kept<{ published: string; images: string[] } | undefined>();
  const charts = kept<{ version: string; created: string }[]>();
  const renders = kept<string[] | undefined>();
  const npm = kept<string | undefined>();
  const packages = kept<PackageVersions | undefined>();
  const tools = kept<{ version: string; published: string }[]>();
  const downloads = kept<Set<string> | undefined>();
  let releases: Promise<{ version: string; date: string }[]> | undefined;
  const { versions } = sources;
  return {
    looked,
    unanswered,
    file: (path) => sources.file(path),
    tags: (repository) => tags(repository, () => asking(`The tags of ${repository}`, () => sources.tags(repository))),
    digest: (reference) =>
      digests(reference, () =>
        asking(`The digest of ${reference}`, () => (sources.served ?? sources.digest)(reference)),
      ),
    head: (reference) => (sources.served ?? sources.digest)(reference),
    scanned(reference, dated) {
      const once = images(reference, () => {
        looked.images++;
        return asking(`The image ${reference}`, () => sources.image(reference)).then(scannedOf);
      });
      if (!dated) return once;
      return once.then((image) => {
        if (image.created === undefined && !undated.has(reference)) {
          undated.add(reference);
          log(
            `::warning::${reference} gives no time it was made: its fixes count from the day the scan first saw them.`,
          );
        }
        return image;
      });
    },
    node: (reference, digest) =>
      asking(`The Node ${reference} runs`, () => sources.node(repositoryOf(reference), digest)),
    nodeReleases() {
      releases ??= asking("Node's release index", () => sources.releases());
      return releases;
    },
    k3s: (release) => k3s(release, () => asking(`k3s's release ${release}`, () => sources.k3s(release))),
    chartVersions: (chart) =>
      charts(JSON.stringify([chart.repo, chart.chart]), () =>
        asking(`The versions of the chart ${chart.chart}`, () => sources.chartVersions(chart.repo, chart.chart)),
      ),
    rendered: (chart) =>
      renders(JSON.stringify([chart.repo, chart.chart, chart.version, chart.values]), () => {
        looked.charts++;
        return sources.render(chart, kubeVersion).then(
          (text) => imagesIn(text),
          (error: unknown) => {
            log(
              `::warning::${chart.chart} ${chart.version} does not render with our values: passed over (${firstLine(error)}).`,
            );
            return undefined;
          },
        );
      }),
    async published(name, version) {
      return time(
        await npm(`${name}@${version}`, () => {
          looked.npm++;
          return asking("npm's registry", () => sources.published(name, version));
        }),
      );
    },
    versions: versions && ((name) => packages(name, () => versions(name))),
    toolReleases: (tool) => tools(tool, () => asking(`The releases of ${tool}`, () => sources.toolReleases(tool))),
    toolScanned: (tool, version) =>
      downloads(`${tool}@${version}`, () => {
        looked.tools++;
        return asking(`The download of ${tool} ${version}`, () => sources.tool(tool, version)).then((report) =>
          report ? scannedOf(report).has : undefined,
        );
      }),
  };
}
