/**
 * A tool mise pins: its entry in `mise.lock`, within the range `mise.toml` gives it.
 *
 * - **Where its pin is**: the `version` line of its entry in `mise.lock`. A tool reaches the scan through an image of
 *   ours that carries it (`/opt/pnpm/…`): what it brings there is fixed by the tool's release, not the image's.
 * - **What fixes a finding**: a release in `mise.toml`'s range for it whose download for linux-x64 has not the
 *   finding, chosen by age among those read (`Found.among`), as the pin step moves no release younger than its wait.
 *   Its day is its publication on its publisher's repository.
 * - **Never merely behind**: the toolchain moves only when someone upgrades it, or for a finding.
 * - **How its move is written**: by the pin step (apps/runner/src/pins.ts's `moveTool`), with mise, which only the
 *   factory's scan and review gate have.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Waits } from '../../../../../policy/vulnerabilities.ts';
import type { Kind } from '../inventory.ts';
import type { Finding } from '../sarif.ts';
import { compareVersions } from '../versions.ts';
import { type Answers, findingKey, time } from './answers.ts';
import { byAge, CANDIDATES, type Found, type Release, type Where } from './release.ts';

/** A tool in mise.toml whose release brings a package into an image of ours, from where Trivy found it (`opt/pnpm/…`). */
export function toolOf(path: string | undefined, tools: string[]) {
  const name = /^\/?opt\/([\w.-]+)\//.exec(path ?? '')?.[1];
  return name && tools.includes(name) ? name : undefined;
}

/** The tools mise.lock holds, with each one's version. */
export function miseTools(lock: string | undefined) {
  const found = new Map<string, string>();
  let tool: string | undefined;
  for (const line of (lock ?? '').split('\n')) {
    const header = /^\[\[tools\.([\w.-]+|"[^"]+")\]\]$/.exec(line.trim());
    if (header?.[1]) {
      tool = header[1].replace(/"/g, '');
      continue;
    }
    const version = /^version = "([^"]+)"$/.exec(line.trim())?.[1];
    if (tool && version && !found.has(tool)) found.set(tool, version);
  }
  return found;
}

/** A tool's range in mise.toml (`pnpm = "12"`), or undefined. */
export function miseRange(toml: string | undefined, tool: string) {
  let inTools = false;
  for (const line of (toml ?? '').split('\n')) {
    const section = /^\s*\[([^\]]+)\]\s*$/.exec(line)?.[1];
    if (section !== undefined) {
      inTools = section.trim() === 'tools';
      continue;
    }
    const m = /^\s*"?([\w.:/-]+)"?\s*=\s*"([^"]+)"/.exec(line);
    if (inTools && m?.[1] === tool) return m[2];
  }
  return undefined;
}

/** What a tool is made over: the day's answers, the table of waits and the time. */
export interface ToolReading {
  answers: Pick<Answers, 'file' | 'toolReleases' | 'toolScanned'>;
  waits: Waits;
  now: number;
}

export function tools({ answers, waits, now }: ToolReading) {
  const locked = miseTools(answers.file('mise.lock'));
  return {
    /** The tool that brings a finding into an image of ours, from where Trivy found its package, or none. */
    of: (finding: Pick<Finding, 'path'>) => toolOf(finding.path, [...locked.keys()]),

    /** Where moving a tool writes: its entry's version in mise.lock, named as the item it was found in is. */
    where(tool: string, kind: Kind): Where {
      const header = (answers.file('mise.lock') ?? '')
        .split('\n')
        .findIndex((line) => [`[[tools.${tool}]]`, `[[tools."${tool}"]]`].includes(line.trim()));
      return { kind, name: tool, pin: { file: 'mise.lock', line: header + 2 }, from: locked.get(tool) ?? '' };
    },

    /**
     * The releases of a tool that fix a finding, newest first, each with the day it was released: those in
     * mise.toml's range for it whose download lacks the finding. Read: a few either side of each wait a fix may have
     * (`byAge`), so a tool that releases faster than a wait still comes due.
     */
    async fix(tool: string, finding: Finding): Promise<Found> {
      const pinned = locked.get(tool);
      if (!pinned) return { among: [] };
      const listed = await answers.toolReleases(tool);
      // Within mise.toml's range for it (`pnpm = "12"`, `kubectl = "1.37"`), as `mise upgrade` moves it; the locked
      // major where mise.toml gives none.
      const range = miseRange(answers.file('mise.toml'), tool) ?? pinned.split('.')[0] ?? '';
      const inRange = listed
        .filter(
          (each) =>
            (each.version === range || each.version.startsWith(`${range}.`)) &&
            compareVersions(each.version, pinned) > 0,
        )
        .map((each) => ({ ...each, day: time(each.published) }))
        .filter((each) => !Number.isNaN(each.day))
        .sort((a, b) => compareVersions(b.version, a.version));
      const among: Release[] = [];
      for (const candidate of byAge(inRange, CANDIDATES, waits, now)) {
        const has = await answers.toolScanned(tool, candidate.version);
        if (has && !has.has(findingKey(finding.package, finding.advisory)))
          among.push({ day: candidate.day, target: { kind: 'tool', tool, version: candidate.version } });
      }
      return { among };
    },
  };
}

export type Tools = ReturnType<typeof tools>;
