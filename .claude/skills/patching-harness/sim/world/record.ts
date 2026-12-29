/**
 * Records a world (model.ts's `WorldData`, written by `World.save`) for a harness baseline from the real registries,
 * read-only and anonymously. It reaches the network, so it is run by hand, never by a test.
 *
 *     mise exec -- node .claude/skills/patching-harness/sim/world/record.ts <checkout>… --out <dir> [--name <name>]
 *         [--tool-contents none|pinned|all-in-range] [--minutes <n>] [--npm <n>] [--concurrency <n>] [--newer <n>]
 *         [--also <reference>]…
 *
 * The checkouts are the baseline's two clones (the harness's `work/factory` and `work/app`), read and never changed.
 * Answers and reports are kept under `<out>/.cache/`, so a run stopped part way starts again where it stopped. It needs
 * the tools the factory pins (`mise exec`), and Docker for the pinned Trivy.
 */
import { execFileSync } from 'node:child_process';
import { resolve } from 'node:path';
import { parseArgs } from 'node:util';

const { values, positionals } = parseArgs({
  allowPositionals: true,
  options: {
    out: { type: 'string' },
    name: { type: 'string' },
    'tool-contents': { type: 'string', default: 'pinned' },
    minutes: { type: 'string', default: '90' },
    npm: { type: 'string', default: '6000' },
    concurrency: { type: 'string', default: '4' },
    newer: { type: 'string', default: '3' },
    also: { type: 'string', multiple: true, default: [] },
    factory: { type: 'string', default: 'the-roganator/cv-software-factory-scratch' },
    app: { type: 'string', default: 'the-roganator/cv-worlds-worst-website-scratch' },
  },
});
const toolContents = values['tool-contents'];
if (!values.out || !positionals.length || !['none', 'pinned', 'all-in-range'].includes(toolContents ?? '')) {
  console.error(
    'Usage: record.ts <checkout>… --out <dir> [--name <name>] [--tool-contents none|pinned|all-in-range] [--minutes <n>] [--npm <n>] [--concurrency <n>] [--newer <n>] [--also <reference>]…',
  );
  process.exit(2);
}
// Set before record/main.ts is imported: the factory's repositories.ts reads them once, as it is first imported, and
// the scan reads the images of ours by them, as the copies' own scan does.
process.env.FACTORY_REPOSITORY = values.factory;
process.env.APP_REPOSITORY = values.app;
for (const name of ['GH_TOKEN', 'GITHUB_TOKEN', 'NPM_TOKEN', 'NODE_AUTH_TOKEN', 'DOCKER_AUTH_CONFIG'])
  delete process.env[name];

// The name the baseline's commits give it, where none is given.
const name =
  values.name ??
  positionals
    .map((checkout) =>
      execFileSync('git', ['-C', checkout, 'rev-parse', '--short', 'HEAD'], { encoding: 'utf-8' }).trim(),
    )
    .join('-');
const { record } = await import('./record/main.ts');
await record({
  checkouts: positionals.map((checkout) => resolve(checkout)),
  out: resolve(values.out),
  name,
  toolContents: toolContents as 'none' | 'pinned' | 'all-in-range',
  budgetMs: Number(values.minutes) * 60_000,
  npmBound: Number(values.npm),
  concurrency: Number(values.concurrency),
  newer: Number(values.newer),
  also: values.also ?? [],
});
