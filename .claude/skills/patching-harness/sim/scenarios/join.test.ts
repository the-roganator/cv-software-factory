/**
 * The join itself, on the harness's baseline and its recorded world, with no store: the copies set up as copies.sh sets
 * them up, a push from a clone meeting the rulesets through the hooks and the gateway, said as a push, and the scenario's
 * own reads going to the fakes. Seconds, not minutes: nothing here waits for a workflow's run to end.
 */
import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { appSides, simBaseline } from '../baseline.ts';
import { type Joined, joinParts } from '../join.ts';
import { SCRATCH } from '../orchestrator/product.ts';
import { Simulation } from '../orchestrator/simulation.ts';
import type { GitHubEvent } from '../ports.ts';
import { World } from '../world/world.ts';
import { worldFor } from './campaign.ts';

let simulation: Simulation;
let joined: Joined;
const keys = new Map([
  [SCRATCH.factory, Buffer.alloc(32, 1)],
  [SCRATCH.app, Buffer.alloc(32, 2)],
]);
const events: GitHubEvent[] = [];

beforeAll(async () => {
  const baseline = simBaseline();
  const dir = worldFor(baseline);
  const joining = joinParts({ world: (clock) => World.load(dir, clock), stateKeys: keys, contentSeenDaysAgo: 14 });
  simulation = await Simulation.start({
    parts: joining.parts,
    start: World.load(dir, { now: () => 0 }).data.recordedAt,
    // An app's run's, whose factory is a clone with no files.
    baseline: appSides(baseline),
    productRoot: baseline.productRoot,
    stateKeys: keys,
  });
  joined = joining.joined();
  joined.github.onEvent((event) => events.push(event));
});
afterAll(async () => {
  await simulation?.stop();
});

describe('the join', () => {
  it('gives the runners the tools the baseline pins, whatever this checkout does', () => {
    const lock = readFileSync(join(simBaseline().productRoot, 'mise.lock'), 'utf8');
    const pinned = /^\[\[tools\.pnpm\]\]\nversion = "([^"]+)"$/m.exec(lock)?.[1];
    const path = (joined.runner.toolEnvironment('tools', SCRATCH.factory).PATH ?? '').split(':');
    expect(path.filter((dir) => dir.includes('/installs/pnpm/')).map((dir) => basename(dir))).toEqual([pinned]);
  });

  it('sets the copies up as copies.sh does: settings, variables and each environment’s keys', async () => {
    const { github } = joined;
    expect(github.variables(SCRATCH.app)).toMatchObject({
      FACTORY_REPOSITORY: SCRATCH.factory,
      APP_REPOSITORY: SCRATCH.app,
      SCRATCH_CONTENT_SEEN_DAYS_AGO: '14',
    });
    expect(github.secrets(SCRATCH.factory, 'scan-state').SCAN_STATE_KEY).toBe(
      keys.get(SCRATCH.factory)?.toString('base64'),
    );
    expect(github.secrets(SCRATCH.app, 'review').REVIEW_APP_PRIVATE_KEY).toBe(github.apps.review.privateKey);
    // Neither key is the repository's: a job that names no environment has none.
    expect(github.secrets(SCRATCH.factory).SCAN_STATE_KEY).toBeUndefined();
    const rulesets = await simulation.reader.api<{ name: string }[]>(SCRATCH.factory, 'rulesets');
    expect(rulesets.map((r) => r.name).sort()).toEqual(['branches', 'main', 'tag main']);
  });

  it('pushes from a clone through the hooks: Martin’s branch in and said, Dependabot refused on main', async () => {
    const clone = mkdtempSync(join(tmpdir(), 'sim-join-'));
    try {
      const git = (...args: string[]) =>
        execFileSync('git', ['-C', clone, '-c', 'user.name=t', '-c', 'user.email=t@sim.invalid', ...args], {
          stdio: 'pipe',
        });
      execFileSync('git', ['clone', '-q', joined.github.gitDir(SCRATCH.factory), clone], { stdio: 'pipe' });
      writeFileSync(join(clone, 'NOTE.md'), 'a note\n');
      git('add', 'NOTE.md');
      git('commit', '-qm', 'docs: a note');
      await simulation.parts.github.push('martin', SCRATCH.factory, clone, 'HEAD:refs/heads/a-note');
      expect(joined.github.repo(SCRATCH.factory).git.resolve('refs/heads/a-note')).toBeDefined();
      expect(events.some((e) => e.name === 'push' && e.payload.ref === 'refs/heads/a-note')).toBe(true);
      await expect(
        simulation.parts.github.push('dependabot', SCRATCH.factory, clone, 'HEAD:refs/heads/main'),
      ).rejects.toThrow(/was refused/);
    } finally {
      rmSync(clone, { recursive: true, force: true });
    }
  });

  it('answers the simulation’s own requests from the fakes, and refuses any other host', async () => {
    expect((await simulation.reader.main(SCRATCH.factory)).length).toBe(40);
    const refused = await fetch('https://example.com/');
    expect(refused.status).toBe(599);
    const release = await simulation.parts.runner.fetch('https://api.github.com/repos/k3s-io/k3s/releases?per_page=1');
    expect(release.status).toBe(200);
  });
});
