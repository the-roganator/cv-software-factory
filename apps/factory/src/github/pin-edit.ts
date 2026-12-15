/**
 * A pin's line, and the edit a move makes there: where a text is on a line as a word of its own (`spans`), the edit at
 * one pin's line (`editAt`), and the edit only where the line is the move's own pin still (`ownEdit`, `chartPinAt`).
 *
 * One rule, read by three: the pin watch writes by it (`pins.ts`), its guard holds a commit to it (`pin-guard.ts`), and
 * the review gate makes each move again by it (scripts/move.ts). It is text in and text out, and imports only the
 * scan's own grammar, so the gate's scripts load it with nothing installed (scripts/imports.test.ts).
 */
import type { Target } from '../vulnerabilities/fixes.ts';
import type { ScannedImage } from '../vulnerabilities/moves.ts';
import type { ReadMove } from '../vulnerabilities/read-moves.ts';
import { DIGEST_PATTERN, splitReference } from '../vulnerabilities/reference.ts';

/** One pin a commit moves: where it is, and the text it pins before and after (`2.14.2@sha256:…`, `13.7.0`). */
export interface PinEdit {
  file: string;
  line: number;
  from: string;
  to: string;
}

/** A character a pin's text could run on into: a word's, a reference's, or a path's. */
const WORDISH = /[A-Za-z0-9._+@:~/-]/;

/**
 * Where a text is on a line as a word of its own, every time it is: after the line's start, `:` (a tag, `syft:v1.54.0`)
 * or a character no word has (a space, a quote, `=`), and before the line's end or such a character, or, with
 * `digestAfter`, `@` (a tag the watch reads with its digest after it). The one rule for the watch's edit and the guard.
 */
export function spans(line: string, text: string, { digestAfter = false } = {}): number[] {
  const found: number[] = [];
  if (!text) return found;
  for (let at = line.indexOf(text); at !== -1; at = line.indexOf(text, at + 1)) {
    const before = at === 0 ? '' : (line[at - 1] ?? '');
    const after = line[at + text.length] ?? '';
    const startsWord = before === '' || before === ':' || !WORDISH.test(before);
    const endsWord = after === '' || !WORDISH.test(after) || (digestAfter && after === '@');
    if (startsWord && endsWord) found.push(at);
  }
  return found;
}

/** Two reasons a line takes no edit that are the target's, not the line's: the pin watch tells them from the rest (`pins.ts`'s `endedBy`). */
export const DIGEST_UNNAMED = 'pins a digest the target does not name';
export const SEVERAL_VERSIONS = 'writes one version, and the target names several';

/** A digest written after a pin's tag, as `@sha256:…`. */
const DIGEST_AFTER = new RegExp(`^@${DIGEST_PATTERN}`);

/** The repository a line writes before a tag, which follows its `:`; none where the tag stands alone (a values file's). */
const REPOSITORY_BEFORE = /([A-Za-z0-9._/:-]+):$/;

/**
 * The edit a move makes at one pin's line, or why it cannot be written there: what it pins now, as the line writes it
 * (a tag and its digest, or a version), replaced by the target, in the same shape.
 *
 * An image's line must be the move's own pin still, or main has moved since the scan and the edit would be written on
 * another's: where `from` carries the digest the scan read there (`tag@sha256:…`), the line writes that digest after the
 * tag; and with the move's `name`, the repository the line writes before the tag is the move's. A line that writes a tag
 * alone (a chart's value) names no repository, and is known by its digest or not at all.
 */
export function editAt(
  pin: { file: string; line: number },
  line: string,
  from: string,
  target: Target,
  name?: string,
): PinEdit | { reason: string } {
  const at = `${pin.file}:${pin.line}`;
  const tries: { from: string; to: (digested: boolean) => string | undefined }[] = [];
  const { name: tag, digest: read } = splitReference(from);
  const moved = strayed(pin, name ?? 'the move', from);
  switch (target.kind) {
    case 'image':
      tries.push({ from: tag, to: (digested) => (digested ? `${target.tag}@${target.digest}` : target.tag) });
      break;
    case 'chart':
      tries.push({ from, to: (digested) => (digested ? undefined : target.version) });
      break;
    case 'k3s':
      // k3s's image tag writes its release's `+` as `-`.
      tries.push({ from, to: (digested) => (digested ? undefined : target.release) });
      tries.push({
        from: from.replace('+', '-'),
        to: (digested) => (digested ? undefined : target.release.replace('+', '-')),
      });
      break;
    case 'version':
      // One line writes one version: a fix of a package in several versions is a target no line takes.
      if (target.versions.length > 1) return { reason: `${at} ${SEVERAL_VERSIONS}` };
      if (!from.includes(',')) tries.push({ from, to: (digested) => (digested ? undefined : target.versions[0]) });
      break;
    default:
      break;
  }
  for (const each of tries) {
    const found = spans(line, each.from, { digestAfter: true });
    if (found.length !== 1) continue;
    const start = found[0] as number;
    const digest = DIGEST_AFTER.exec(line.slice(start + each.from.length))?.[0];
    const written = `${each.from}${digest ?? ''}`;
    // What the guard reads as a word of its own, the same rule: the span with its digest, once on the line.
    if (spans(line, written).length !== 1) continue;
    if (target.kind === 'image') {
      if (read !== undefined && digest !== `@${read}`) return { reason: moved };
      // A chart's image is named `<chart>: <repository>`, and pinned by a value that writes its tag alone.
      const repository = REPOSITORY_BEFORE.exec(line.slice(0, start))?.[1];
      const own = name?.slice(name.lastIndexOf(': ') + 1).trim();
      if (own !== undefined && (repository === undefined ? read === undefined : repository !== own))
        return { reason: moved };
    }
    const to = each.to(digest !== undefined);
    if (to === undefined) return { reason: `${at} ${DIGEST_UNNAMED}` };
    return { file: pin.file, line: pin.line, from: written, to };
  }
  return { reason: `${at} does not write ${from} once as a word of its own` };
}

/** What a refusal says of a line that is not the move's own pin now. */
export const strayed = (pin: { file: string; line: number }, name: string, from: string) =>
  `${pin.file}:${pin.line} is not ${name}'s pin at ${from} now: main moved since the scan`;

/** A chart's `chart:` line, and its `targetRevision:` at a version, as an Application writes them (inventory.ts). */
const literal = (text: string) => text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
const keyLine = (key: string, value: string) =>
  new RegExp(`^\\s*-?\\s*${key}:\\s*['"]?${literal(value)}['"]?\\s*(?:#.*)?$`);

/**
 * Whether a line is a chart's pin at a version, placed as the list places it (inventory.ts): in its YAML document, the
 * `targetRevision` at that version nearest the chart's `chart:` line; or in the Makefile, which installs one chart,
 * the line that sets `ARGOCD_CHART`.
 */
export function chartPinAt(lines: readonly string[], line: number, chart: string, version: string): boolean {
  const text = lines[line - 1] ?? '';
  if (/^ARGOCD_CHART\s*:?=/.test(text)) return true;
  let [start, end] = [line - 1, line - 1];
  while (start > 0 && lines[start - 1] !== '---') start--;
  while (end < lines.length && lines[end] !== '---') end++;
  const [named, revision] = [keyLine('chart', chart), keyLine('targetRevision', version)];
  const at = lines.findIndex((each, index) => index >= start && index < end && named.test(each));
  if (at < 0) return false;
  const revisions = lines.flatMap((each, index) =>
    index >= start && index < end && revision.test(each) ? [index] : [],
  );
  return revisions.sort((a, b) => Math.abs(a - at) - Math.abs(b - at))[0] === line - 1;
}

/**
 * The edit a move makes at one of its pins, in a file's lines, or why it is not written there: `editAt`, on the line
 * only where it is the move's own pin. The one check the pin watch writes by and the review gate makes the move again
 * by (scripts/move.ts), with the same inputs, so a move the watch writes is one the gate makes on the same line:
 *
 * - an image's line writes the move's repository before the tag, and after it the digest the scan read at that pin
 *   (`scanned`, `moves.json`'s list of the images read: the one at this pin with the move's repository and tag). A
 *   values file's line, which writes a tag alone, is known by that digest or not at all;
 * - a chart's is the `targetRevision` nearest its `chart:` (`chartPinAt`);
 * - a version's line names what it is a version of.
 */
export function ownEdit(
  move: Pick<ReadMove, 'name' | 'from'>,
  pin: { file: string; line: number },
  lines: readonly string[],
  target: Target,
  scanned: readonly Pick<ScannedImage, 'image' | 'pin'>[] = [],
): PinEdit | { reason: string } {
  const line = lines[pin.line - 1] ?? '';
  if (
    (target.kind === 'chart' && !chartPinAt(lines, pin.line, target.chart, move.from)) ||
    (target.kind === 'version' && !line.includes(move.name))
  )
    return { reason: strayed(pin, move.name, move.from) };
  let from = move.from;
  if (target.kind === 'image') {
    // The image the scan read at the pin, by its repository and tag: the digest the move is from.
    const repository = move.name.slice(move.name.lastIndexOf(': ') + 1).trim();
    const [digest] = scanned
      .filter((each) => each.pin.file === pin.file && each.pin.line === pin.line)
      .map((each) => splitReference(each.image))
      .filter((each) => each.repository === repository && each.tag === move.from)
      .flatMap((each) => each.digest ?? []);
    if (digest) from = `${move.from}@${digest}`;
  }
  return editAt(pin, line, from, target, move.name);
}
