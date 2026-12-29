/**
 * The probes and the crawler, run once against any copy of the app, and what each check saw. Given the checks wanted
 * again, it runs only the probes that made them, and the crawl only when one of its checks is among them: a crawl
 * cannot look at one route alone.
 *
 * Asked to (`device`), each probe also answers `<probe>/device`, which fails on anything left on the device by the end
 * of it, or another origin its pages asked. The app keeps nothing on a visitor's device and loads nothing from anywhere
 * else, but for its preview cookie, which is allowed only once a check of the pass has asked for a preview (`preview`)
 * (docs/COMPONENTS/PROBES-AND-CRAWLER.md#the-probes).
 */
import type { ArtifactStore } from '@software-factory/store';
import { Crawler } from '../crawler/index.ts';
import { type Seen, toRunAgain } from '../gates/journeys.ts';
import { PROBES, probes } from '../probes/index.ts';
import { UNMEASURED, versionOf } from './http.ts';
import type { Device, Sense } from './types.ts';

export interface ObserveOptions {
  store: ArtifactStore;
  log: { warn(fields: object, message: string): void };
  /** The most resources a crawl asks for. */
  limit: number;
  /** Whether each probe also says what is on the device and which other origins its pages asked. */
  device?: boolean;
  /** A flag to ask the app to preview before the probes run, on the front page: Verify's check at the opt-in stage. */
  preview?: string | undefined;
}

/**
 * Runs the senses against the app at `url`, or only those that make `only`, and says what each check saw, with the
 * version the app ran before and after: `after` differs, or is null when the app did not say, when a release came
 * between and what was seen may be of either.
 */
export async function observeApp(
  url: string,
  only: readonly Pick<Seen, 'sense' | 'check'>[] | undefined,
  { store, log, limit, device = false, preview }: ObserveOptions,
): Promise<{ version: string; seen: Seen[]; after: string | null }> {
  const app = url.replace(/\/$/, '');
  const version = await versionOf(app, UNMEASURED);
  const again = only && toRunAgain(only);
  const senses: Array<Sense & { close(): Promise<void> }> = [
    ...(!again || again.probes.size ? [probes({ app, store, log, device, preview })] : []),
    ...(!again || again.crawl ? [new Crawler({ app, store, log, limit })] : []),
  ];
  const skip = again && new Set(PROBES.map((p) => p.id).filter((id) => !again.probes.has(id)));
  const seen: Seen[] = [];
  for (const sense of senses) {
    try {
      for (const o of await sense.pass(version, skip)) {
        seen.push({
          sense: sense.name,
          check: o.check,
          route: o.route,
          failed: o.finding !== null && !o.trouble,
          ...(o.trouble ? { trouble: o.trouble } : {}),
          ...(o.finding ? { message: o.finding.message, symptom: o.finding.symptom } : {}),
          ...(o.finding?.evidence?.length ? { evidence: o.finding.evidence } : {}),
        });
        if (o.device) seen.push(deviceSeen(sense.name, o.check, o.device));
      }
    } finally {
      await sense.close();
    }
  }
  const after = await versionOf(app, UNMEASURED).catch(() => null);
  return { version, seen, after };
}

/** What was on the device after a probe, and what its pages asked of other origins, as a check of its own. */
function deviceSeen(sense: Seen['sense'], check: string, { route, kept, allowed, asked, trouble }: Device): Seen {
  const said = [
    ...(kept.length ? [`left ${list(kept)} on the device`] : []),
    ...(asked.length ? [`asked ${list(asked)}`] : []),
  ];
  return {
    sense,
    check: `${check}/device`,
    // The probe's own route, whatever its finding's, so the base's and the change's are the same check.
    route,
    failed: said.length > 0,
    ...(said.length ? { message: `The pages ${said.join(', and ')}.` } : {}),
    ...(trouble && !said.length && { trouble }),
    ...(kept.length > 0 && { kept }),
    ...(allowed.length > 0 && { allowed }),
  };
}

const list = (things: string[]) =>
  things.length > 5 ? `${things.slice(0, 5).join(', ')} and ${things.length - 5} more` : things.join(', ');
