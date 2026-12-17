/**
 * A package: a lockfile's entry, which pnpm moves.
 *
 * - **Where its pin is**: the lockfile's entry for it, where the scan found it; a package in an image of ours that a
 *   lockfile of ours resolves at that version is the lockfile's too.
 * - **What fixes a finding**: the first fixed version above each copy installed, from Trivy's list of fixed versions,
 *   once npm has published every one of them: a package in several versions is fixed by a version for each copy. Its
 *   day is npm's publish time, the latest of its versions', and it is never installable inside pnpm's own release age.
 * - **How its move is written**: by the pin step (apps/runner/src/pins.ts's `movePackage`): `pnpm update`, a fix's
 *   target a floor and a routine update's exact.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Finding } from '../sarif.ts';
import type { ReadTarget } from '../scan.ts';
import { compareVersions, isPrerelease } from '../versions.ts';
import type { Answers } from './answers.ts';
import type { Found, Where } from './release.ts';

/**
 * The first fixed version above what is installed, from Trivy's list of fixed versions, or undefined. Never a
 * pre-release, as a routine update's target never is: a fix one alone has is none yet.
 */
export function firstFixed(installed: string, fixed: string | undefined) {
  if (!fixed) return undefined;
  const [lowest] = installed.split(', ').filter(Boolean).sort(compareVersions);
  return fixed
    .split(/,\s*/)
    .map((version) => version.trim())
    .filter(
      (version) => /^v?\d/.test(version) && !isPrerelease(version) && (!lowest || compareVersions(version, lowest) > 0),
    )
    .sort(compareVersions)[0];
}

/** What a package is made over: the day's answers, the targets the scan read, and pnpm's release age, in minutes. */
export interface PackageReading {
  answers: Pick<Answers, 'file' | 'published'>;
  targets: readonly ReadTarget[];
  minimumReleaseAge: number;
}

export function packages({ answers, targets, minimumReleaseAge }: PackageReading) {
  // The repository's lockfiles, read once.
  const lockfiles = targets
    .filter((target) => target.kind === 'lockfile')
    .map((target) => answers.file(target.file) ?? '');
  return {
    /** Whether a lockfile of the repository resolves a package at a version. */
    resolves(name: string, version: string) {
      const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
      const entry = new RegExp(`^  '?${literal(name)}@${literal(version)}['(:]`, 'm');
      return lockfiles.some((lockfile) => entry.test(lockfile));
    },

    /** Where moving a finding of a package writes: the line the scan found it at, and the versions installed. */
    where: (finding: Finding): Where => ({
      kind: 'lockfile',
      name: finding.package,
      pin: { file: finding.file, line: finding.line },
      from: finding.installed,
    }),

    /** The versions that fix a finding, one for each copy installed, and the day the last of them was published. */
    async fix(finding: Finding): Promise<Found | undefined> {
      // Every copy of the package must be fixable: the clock runs from the last of their fixes.
      const times: number[] = [];
      const fixed: string[] = [];
      for (const installed of finding.installed.split(', ').filter(Boolean)) {
        const version = firstFixed(installed, finding.fixed);
        const when = version ? await answers.published(finding.package, version) : Number.NaN;
        if (!version || Number.isNaN(when)) return undefined;
        times.push(when);
        if (!fixed.includes(version)) fixed.push(version);
      }
      if (!times.length) return undefined;
      const day = Math.max(...times);
      return {
        release: {
          target: { kind: 'version', versions: fixed.sort(compareVersions) },
          day,
          // A package is never installable inside pnpm's own age, whatever the table says.
          notBefore: day + minimumReleaseAge * 60_000,
        },
      };
    },
  };
}

export type Packages = ReturnType<typeof packages>;
