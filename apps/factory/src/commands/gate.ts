/**
 * `factory gate`: the gates that need the factory's senses, run in the app's CI
 * (docs/COMPONENTS/CI-PIPELINE.md#journeys) and, aimed at the cluster, by the canary's analysis
 * (docs/COMPONENTS/PROGRESSIVE-DELIVERY.md#the-journeys).
 *
 *     factory gate journeys --base <url> --change <url> [--summary <file>]
 *
 * `journeys` compares the base's app with the change's, and adds its summary to the file as Markdown, or prints it. It
 * exits 1 when a check regressed. CRAWL_LIMIT caps the resources a crawl asks for, 150 by default. With COMPARISON_FILE
 * set, it also writes there, as JSON, what the line reads of a canary's journeys (`comparisonMessage`).
 */
import { appendFile, mkdtemp, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { parseArgs } from 'node:util';
import { DiskArtifacts } from '@software-factory/store';
import { compareJourneys, comparisonMessage, type Observe, summary } from '../gates/journeys.ts';
import { annotate } from '../gates/report.ts';
import { log } from '../log.ts';
import { observeApp } from '../senses/observe.ts';

export const USAGE = '  factory gate journeys --base <url> --change <url> [--summary <file>]';

export async function run(args: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args,
    allowPositionals: true,
    options: { base: { type: 'string' }, change: { type: 'string' }, summary: { type: 'string' } },
  });
  if (positionals[0] !== 'journeys' || !values.base || !values.change) {
    console.log(`Usage:\n${USAGE}`);
    return 2;
  }
  const store = new DiskArtifacts(await mkdtemp(join(tmpdir(), 'gate-')));
  const limit = Number(process.env.CRAWL_LIMIT ?? 150);

  const observe: Observe = async (url, only) => (await observeApp(url, only, { store, log, limit, device: true })).seen;

  const comparison = await compareJourneys(observe, values.base, values.change);
  const markdown = summary(comparison);
  if (values.summary) await appendFile(values.summary, `${markdown}\n`);
  else console.log(markdown);
  if (process.env.COMPARISON_FILE) await writeFile(process.env.COMPARISON_FILE, comparisonMessage(comparison));
  for (const r of comparison.regressions)
    annotate('error', `${r.sense} ${r.check} on ${r.route}: ${r.message ?? r.trouble ?? 'failed'}`);
  return comparison.regressions.length ? 1 : 0;
}
