/**
 * A tool mise pins: its entry in `mise.lock`, within the range `mise.toml` gives it.
 *
 * - **Where its pin is**: the `version` line of its entry in `mise.lock`. A tool reaches the scan through an image of
 *   ours that carries it (`/opt/pnpm/…`): what it brings there is fixed by the tool's release, not the image's.
 * - **Its releases**: those in `mise.toml`'s range for it, each dated by its publication on its publisher's
 *   repository. What fixes a finding is one whose download for linux-x64 has not the finding, by wait.ts's `fixOf`.
 * - **Which pin has routine updates**: each `moveTool` moves (a plain name, a range in mise.toml) but Node, its image's.
 * - **How its move is written**: by the pin step (apps/runner/src/pins.ts's `moveTool`), with mise, which only the
 *   factory's scan and review gate have.
 *
 * Node runs this with no dependencies, from a sparse checkout of this repository.
 */
import type { Kind } from '../inventory.ts';
import type { Finding } from '../sarif.ts';
import { compareVersions } from '../versions.ts';
import { type Answers, findingKey, time } from './answers.ts';
import type { Found, Where } from './release.ts';
import { fixOf, type Newer, type Updates } from './wait.ts';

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
    if (header?.[1]) tool = header[1].replace(/"/g, '');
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
    if (section !== undefined) inTools = section.trim() === 'tools';
    const m = /^\s*"?([\w.:/-]+)"?\s*=\s*"([^"]+)"/.exec(line);
    if (inTools && m?.[1] === tool) return m[2];
  }
  return undefined;
}

type ToolReading = { answers: Pick<Answers, 'file' | 'toolReleases' | 'toolScanned'>; now: number };

// A tool's releases newer than a version, newest first, within mise.toml's range for it (`pnpm = "12"`) as `mise
// upgrade` moves it, or the locked major where it gives none.
async function releases(answers: ToolReading['answers'], tool: string, from: string): Promise<Newer[]> {
  const range = miseRange(answers.file('mise.toml'), tool) ?? from.split('.')[0] ?? '';
  return (await answers.toolReleases(tool))
    .filter((each) => `${each.version}.`.startsWith(`${range}.`) && compareVersions(each.version, from) > 0)
    .sort((a, b) => compareVersions(b.version, a.version))
    .map((each) => ({ target: { kind: 'tool', tool, version: each.version }, day: time(each.published) }));
}

export function tools({ answers, now }: ToolReading) {
  const locked = miseTools(answers.file('mise.lock'));
  /** Where moving a tool writes: its entry's version in mise.lock, named as the item it was found in is. */
  const where = (tool: string, kind: Kind): Where => {
    const header = (answers.file('mise.lock') ?? '')
      .split('\n')
      .findIndex((line) => [`[[tools.${tool}]]`, `[[tools."${tool}"]]`].includes(line.trim()));
    return { kind, name: tool, pin: { file: 'mise.lock', line: header + 2 }, from: locked.get(tool) ?? '' };
  };
  const updates: Updates<null> = {
    pins: () => ({
      found: [...locked.keys()]
        .filter((tool) => /^(?!node$)[a-z0-9][a-z0-9_-]*$/.test(tool) && miseRange(answers.file('mise.toml'), tool))
        .map((tool) => ({ where: where(tool, 'ours'), part: null })),
      left: 0,
    }),
    source: (pin) => `${pin.name}'s releases`,
    releases: (pin) => releases(answers, pin.name, pin.from),
  };
  return {
    where,
    updates,
    /** The tool that brings a finding into an image of ours, from where Trivy found its package, or none. */
    of: (finding: Pick<Finding, 'path'>) => toolOf(finding.path, [...locked.keys()]),

    /** The release of a tool in mise.toml's range for it that fixes a finding (`fixOf`): its download lacks it. */
    async fix(tool: string, finding: Finding): Promise<Found | undefined> {
      const pinned = locked.get(tool);
      if (!pinned) return undefined;
      const fix = await fixOf(await releases(answers, tool, pinned), now, async ({ target }) => {
        const has = target.kind === 'tool' ? await answers.toolScanned(tool, target.version) : undefined;
        return has !== undefined && !has.has(findingKey(finding.package, finding.advisory));
      });
      return fix && { release: fix };
    },
  };
}

export type Tools = ReturnType<typeof tools>;
