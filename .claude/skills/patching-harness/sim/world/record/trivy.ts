/**
 * The real Trivy, at the version the factory's checkout pins (`deploy/images/trivy/Dockerfile`), run in Docker as the
 * scan runs it: anonymous (a Docker config of its own with nothing in it), on the advisory database the recording
 * pulled once, each run with a time limit. What it reads of an image, a lockfile, an SBOM or a tool's download is what
 * the world's fake Trivy answers from: its packages become the world's contents (`contentsOf`), and its findings the
 * world's advisories (`findingsIn`, then advisories.ts's `advisoriesFromFindings`).
 */
import { randomUUID } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { join } from 'node:path';
import type { Tools, TrivyReport } from '../../../../../../apps/factory/src/vulnerabilities/scan.ts';
import { ecosystemOf, type TrivyVulnerability } from '../advisories.ts';
import type { ContentResult, Contents } from '../model.ts';
import { run } from './run.ts';

/** A Trivy report as far as the recording reads it: its OS, and each result's packages and findings. */
export interface Report {
  Metadata?: { OS?: { Family?: string; Name?: string } | undefined; ImageID?: string | undefined } | undefined;
  Results?:
    | {
        Target?: string;
        Class?: string;
        Type?: string;
        Packages?: {
          ID?: string;
          Name?: string;
          Version?: string;
          Release?: string;
          Epoch?: number;
          PkgPath?: string;
          FilePath?: string;
          SrcName?: string;
          SrcVersion?: string;
        }[];
        Vulnerabilities?: Partial<TrivyVulnerability>[];
      }[]
    | undefined;
}

/** The operating system a report names, as the world keeps it. */
export function osOf(report: Report): Contents['os'] {
  const os = report.Metadata?.OS;
  return os?.Family && os.Name ? { family: os.Family, name: os.Name } : undefined;
}

/**
 * A package's whole version, as Trivy's findings name it (`InstalledVersion`): an operating system's package lists its
 * epoch and release apart (`Epoch: 1`, `Version: 2.36`, `Release: 9+deb12u10`), which a finding joins as `1:2.36-9+deb12u10`.
 */
export function fullVersion(pkg: { Version?: string; Release?: string; Epoch?: number }) {
  return `${pkg.Epoch ? `${pkg.Epoch}:` : ''}${pkg.Version ?? ''}${pkg.Release ? `-${pkg.Release}` : ''}`;
}

/** What a report says an image or a download holds: each result's target, class, type and packages. */
export function contentsOf(report: Report): Contents {
  const results: ContentResult[] = (report.Results ?? []).map((result) => ({
    target: result.Target ?? '',
    class: result.Class ?? '',
    type: result.Type ?? '',
    packages: (result.Packages ?? []).flatMap((pkg) =>
      pkg.Name && pkg.Version
        ? [
            {
              name: pkg.Name,
              version: fullVersion(pkg),
              ...(pkg.PkgPath || pkg.FilePath ? { path: pkg.PkgPath ?? pkg.FilePath } : {}),
              ...(pkg.ID ? { id: pkg.ID } : {}),
              ...(pkg.SrcName ? { srcName: pkg.SrcName } : {}),
              ...(pkg.SrcVersion ? { srcVersion: pkg.SrcVersion } : {}),
            },
          ]
        : [],
    ),
  }));
  const os = osOf(report);
  return { ...(os ? { os } : {}), results };
}

/** Every finding in a report, each with the ecosystem its package's versions are of. */
export function findingsIn(report: Report) {
  const os = osOf(report);
  return (report.Results ?? []).flatMap((result) =>
    (result.Vulnerabilities ?? []).map((vulnerability) => ({
      ecosystem: ecosystemOf({ class: result.Class ?? '', type: result.Type ?? '' }, os),
      vulnerability,
    })),
  );
}

export interface TrivyOptions {
  image: string;
  /** Trivy's cache, holding the advisory databases. */
  cache: string;
  /** An empty Docker config: no login of anyone's reaches a registry. */
  dockerConfig: string;
  /** Where each run's report and inputs go. */
  work: string;
  timeoutMs?: number;
}

export class Trivy {
  readonly #options: TrivyOptions;
  runs = 0;

  constructor(options: TrivyOptions) {
    this.#options = options;
    mkdirSync(options.work, { recursive: true });
  }

  /** A fresh directory to hand Trivy. */
  temp() {
    return mkdtempSync(join(this.#options.work, 'in-'));
  }

  /** Trivy's report: its command and arguments as the scan gives them, with `/src` holding `src` where given. */
  async report(args: readonly string[], src?: string): Promise<Report> {
    const out = mkdtempSync(join(this.#options.work, 'out-'));
    const name = `trivy-record-${randomUUID().slice(0, 12)}`;
    try {
      await run(
        'docker',
        [
          'run',
          '--rm',
          '--name',
          name,
          '-e',
          'DOCKER_CONFIG=/docker',
          '-v',
          `${this.#options.dockerConfig}:/docker:ro`,
          '-v',
          `${this.#options.cache}:/cache`,
          '-v',
          `${out}:/out`,
          ...(src ? ['-v', `${src}:/src:ro`] : []),
          this.#options.image,
          ...args.slice(0, 1),
          '--cache-dir',
          '/cache',
          // Each run's layers in its own memory: runs side by side would otherwise wait on one another's lock.
          '--cache-backend',
          'memory',
          '--skip-db-update',
          '--skip-java-db-update',
          '--quiet',
          '--timeout',
          '15m',
          '--format',
          'json',
          '--output',
          '/out/report.json',
          ...args.slice(1),
        ],
        { timeoutMs: this.#options.timeoutMs ?? 20 * 60_000, container: name },
      );
      this.runs++;
      return JSON.parse(readFileSync(join(out, 'report.json'), 'utf-8')) as Report;
    } finally {
      rmSync(out, { recursive: true, force: true });
    }
  }

  /** An image, read from its registry, linux/amd64's, as the scan's image kind reads it. */
  image(reference: string, platform = 'linux/amd64') {
    return this.report([
      'image',
      '--scanners',
      'vuln',
      '--list-all-pkgs',
      '--image-src',
      'remote',
      '--platform',
      platform,
      '--',
      reference,
    ]);
  }

  /** The scan's tools as readLockfile and the SBOM's read need them: Trivy, and its directories. */
  tools(): Tools {
    const refuse = () => Promise.reject(new Error('the recording reads this otherwise'));
    return {
      trivy: (args, src) => this.report(args, src) as Promise<TrivyReport>,
      temp: () => this.temp(),
      attestations: refuse,
      render: refuse,
      fetch: refuse,
      retry: (what) => what(),
    };
  }
}
