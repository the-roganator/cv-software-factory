/**
 * Findings counted by severity, as Patching's summary and its sheet draw them (the design system's README, "Patching",
 * "Counts" and "Critical"): four counts, Critical to Low, under the headers C, H, M and L, each read at a glance (1.4K,
 * 11K) with the exact count as its title and in what a screen reader hears. Where a row has no headers over it, each
 * count follows its letter. A Critical above zero is in `attn`; a zero is muted; what the moves clear is a minus in
 * `ok`, whatever its severity. A count the day does not hold is a dash, never a figure worked out from another.
 */
import { count, glance } from '../format.ts';
import type { Counts } from '../projection/patching.ts';

const SEVERITY = ['Critical', 'High', 'Medium', 'Low'] as const;
export type Severity = (typeof SEVERITY)[number];
const columns = (c: Counts) => [c.critical, c.high, c.medium, c.low];

/** "2 Critical, 45 High, 60 Medium, 12 Low", with the unrated after, when there are any. */
export const severityWords = (c: Counts) =>
  [
    ...columns(c).map((n, i) => `${count(n)} ${SEVERITY[i]}`),
    ...(c.unknown ? [`${count(c.unknown)} unrated`] : []),
  ].join(', ');

/** The headers, C, H, M and L, each named in full on a hover. A screen reader hears the counts' words instead. */
export function CountsHead() {
  return (
    <span className="clr clr-head" aria-hidden="true">
      {SEVERITY.map((name) => (
        <span key={name} title={name}>
          {name[0]}
        </span>
      ))}
    </span>
  );
}

/**
 * Four counts in four fixed columns. `words` is what a screen reader hears before them ("clears"); `cleared` draws
 * them as what goes, a minus in `ok`. With no counts, the day did not count them: a dash in each column. With `link`,
 * each count above zero is a link to where its findings are, named in full for a screen reader, which hears the
 * links, and before them the zeros and the unrated, which have none.
 */
export function SeverityCounts({
  counts,
  words,
  cleared = false,
  link,
}: {
  counts: Counts | undefined;
  words: string;
  cleared?: boolean;
  /** Where a severity's findings are, and what a screen reader hears of its link. */
  link?: ((severity: Severity) => { href: string; label: string }) | undefined;
}) {
  if (!counts) {
    return (
      <span className="clr">
        <span className="sr">{words} not counted: the day’s scan is from before every open finding was counted</span>
        {SEVERITY.map((name) => (
          <span key={name} className="zero" aria-hidden="true" title="Not counted by the day’s scan">
            <i>{name[0]}</i>—
          </span>
        ))}
      </span>
    );
  }
  if (link) {
    return (
      <span className="clr">
        <span className="sr">
          {words}{' '}
          {[
            ...SEVERITY.filter((_, i) => columns(counts)[i] === 0).map((name) => `0 ${name}`),
            // The unrated have no column, so no link: a screen reader hears them here, as it would without links.
            ...(counts.unknown ? [`${count(counts.unknown)} unrated`] : []),
          ].join(', ')}
        </span>
        {columns(counts).map((n, i) => {
          const severity = SEVERITY[i] ?? 'Low';
          if (n === 0) {
            return (
              <span key={severity} className="zero" title="0" aria-hidden="true">
                <i>{severity[0]}</i>0
              </span>
            );
          }
          const to = link(severity);
          return (
            <a
              key={severity}
              className={i === 0 ? 'crit' : undefined}
              href={to.href}
              target="_blank"
              rel="noopener"
              title={count(n)}
              aria-label={`${count(n)} ${severity}: ${to.label}`}
            >
              <i>{severity[0]}</i>
              {glance(n)}
            </a>
          );
        })}
      </span>
    );
  }
  return (
    <span className="clr">
      <span className="sr">
        {words} {severityWords(counts)}
      </span>
      {columns(counts).map((n, i) => (
        <span
          key={SEVERITY[i]}
          className={n === 0 ? 'zero' : cleared ? 'cleared' : i === 0 ? 'crit' : undefined}
          title={count(n)}
          aria-hidden="true"
        >
          <i>{SEVERITY[i]?.[0]}</i>
          {cleared && n > 0 && '−'}
          {glance(n)}
        </span>
      ))}
    </span>
  );
}
