/**
 * The synthetic world end to end: the real scan (scan.ts's `main`) run on a small checkout against it, its Trivy
 * through the docker shim and its requests through a gateway to the world's hosts, as a job runs it, and the findings
 * it hands deadlines.ts what the world's advisories say they are. Then the real pin step's moves of Node and of a
 * base image against the same world.
 */
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { Handoff } from '../../../../../apps/factory/src/vulnerabilities/scan.ts';
import { main as scan } from '../../../../../apps/factory/src/vulnerabilities/scan.ts';
import { moveImage } from '../../../../../apps/runner/src/pins.ts';
import { type Synthetic, syntheticWorld } from './synthetic.ts';
import { type TestGateway, testGateway } from './test-gateway.ts';
import { worldFetch } from './tools/fetch.ts';

const clock = { now: () => Date.parse('2026-12-19T12:00:00Z') };

let synthetic: Synthetic;
let gateway: TestGateway;
const path = process.env.PATH;

beforeAll(async () => {
  // The scan reads the time from `Date`, as a job does, and refuses a database built more than a day before it: `Date`
  // is the world's clock here, as the preload makes it in a simulated job, or the test fails a day after the clock's day.
  vi.useFakeTimers({ toFake: ['Date'], now: clock.now() });
  synthetic = syntheticWorld(clock);
  gateway = await testGateway(synthetic.world);
  process.env.PATH = `${synthetic.world.shimDir()}${delimiter}${path ?? ''}`;
  vi.stubGlobal('fetch', worldFetch(synthetic.world));
});

afterAll(async () => {
  vi.useRealTimers();
  process.env.PATH = path;
  vi.unstubAllGlobals();
  await gateway.close();
});

const LOCKFILE = `lockfileVersion: '9.0'

settings:
  autoInstallPeers: true
  excludeLinksFromLockfile: false

importers:

  .:
    dependencies:
      '@sim/lib':
        specifier: ^1.0.0
        version: 1.0.0

packages:

  '@sim/lib@1.0.0':
    resolution: {integrity: sha512-a}

  sim-dep@2.0.0:
    resolution: {integrity: sha512-b}

snapshots:

  '@sim/lib@1.0.0':
    dependencies:
      sim-dep: 2.0.0

  sim-dep@2.0.0: {}
`;

/** A Dockerfile that pins the synthetic world's Trivy, as deploy/images/trivy/Dockerfile pins the real one. */
function trivyPin(refs: Record<string, string>) {
  const file = join(mkdtempSync(join(tmpdir(), 'sim-trivy-')), 'Dockerfile');
  writeFileSync(file, `FROM ghcr.io/aquasecurity/trivy:0.77.0@${refs['ghcr.io/aquasecurity/trivy:0.77.0']}\n`);
  return file;
}

/** A checkout git tracks: a Dockerfile on Node's Alpine image, and a lockfile. */
function checkout(refs: Record<string, string>) {
  const dir = mkdtempSync(join(tmpdir(), 'sim-checkout-'));
  const node = `node:24.22.3-alpine3.24@${refs['node:24.22.3-alpine3.24']}`;
  writeFileSync(join(dir, 'Dockerfile'), `FROM ${node} AS build\nRUN true\n`);
  writeFileSync(join(dir, 'pnpm-lock.yaml'), LOCKFILE);
  writeFileSync(join(dir, 'package.json'), JSON.stringify({ name: 'x', dependencies: { '@sim/lib': '^1.0.0' } }));
  writeFileSync(join(dir, 'mise.toml'), '[tools]\nnode = "24.22.3"\n');
  const git = (...args: string[]) =>
    execFileSync('git', ['-C', dir, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args]);
  git('init', '-q');
  git('add', '.');
  git('commit', '-qm', 'baseline');
  return dir;
}

describe('the synthetic world', () => {
  it('answers the real scan, which finds what its advisories say', async () => {
    const dir = checkout(synthetic.refs);
    const out = mkdtempSync(join(tmpdir(), 'sim-scan-'));
    mkdirSync(out, { recursive: true });
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const error = vi.spyOn(console, 'error').mockImplementation(() => {});
    let code: number;
    let said = '';
    try {
      code = await scan([dir, '--trivy-pin', trivyPin(synthetic.refs), '--out', out]);
    } finally {
      said = [...log.mock.calls, ...error.mock.calls].map((call) => String(call[0])).join('\n');
      log.mockRestore();
      error.mockRestore();
    }
    expect(code, said).toBe(0);
    expect(said).toContain('The proof image shows CVE-2026-111497 in its Node 24.22.0');
    const handoff = JSON.parse(readFileSync(join(out, 'deadlines.json'), 'utf-8')) as Handoff;
    const found = handoff.findings.map((f) => `${f.file} ${f.package} ${f.advisory} ${f.severity}`).sort();
    expect(found).toEqual([
      'Dockerfile cross-spawn CVE-2026-90003 HIGH',
      'Dockerfile libssl3 CVE-2026-90001 CRITICAL',
      'Dockerfile node CVE-2026-200001 MEDIUM',
      'pnpm-lock.yaml @sim/lib GHSA-sim1-lib0-0001 HIGH',
    ]);
    // Every request went to the gateway, and the gateway answered each from the world.
    expect(gateway.asked.every((url) => url.startsWith('https://'))).toBe(true);
    expect(gateway.asked).toContain('https://world.sim.invalid/call');
  }, 60_000);

  it("answers the real pin step's move of a base image that brings its Node", async () => {
    const dir = checkout(synthetic.refs);
    writeFileSync(
      join(dir, 'mise.lock'),
      `[[tools.node]]\nversion = "24.22.3"\nbackend = "core:node"\n\n[tools.node."platforms.linux-x64"]\nchecksum = "sha256:${'0'.repeat(64)}"\nurl = "https://nodejs.org/dist/v24.22.3/node-v24.22.3-linux-x64.tar.gz"\n`,
    );
    const to = `24.23.0-alpine3.24@${synthetic.refs['node:24.23.0-alpine3.24']}`;
    await moveImage(
      dir,
      {
        ecosystem: 'docker',
        name: 'node',
        from: `24.22.3-alpine3.24@${synthetic.refs['node:24.22.3-alpine3.24']}`,
        to,
        days: 3,
      },
      worldFetch(synthetic.world),
      clock.now(),
    );
    expect(readFileSync(join(dir, 'Dockerfile'), 'utf-8')).toContain(`FROM node:${to} AS build`);
    expect(readFileSync(join(dir, 'mise.toml'), 'utf-8')).toContain('node = "24.23.0"');
    expect(readFileSync(join(dir, 'mise.lock'), 'utf-8')).toContain('node-v24.23.0-linux-x64.tar.gz');
  });
});
