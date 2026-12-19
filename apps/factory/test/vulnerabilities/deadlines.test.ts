import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import * as policy from '../../../../policy/vulnerabilities.ts';
import type { Alert } from '../../src/vulnerabilities/alerts.ts';
import {
  aquaRepository,
  assess,
  byDigest,
  DAYS,
  main as deadlines,
  ending,
  findingsTable,
  indexVersions,
  manifestDigests,
  NotCarried,
  npmUrl,
  realSources,
  registryName,
  rewrite,
  type Sources,
  scannedImages,
  stateOf,
  takeToken,
  toolUrl,
  verdict,
} from '../../src/vulnerabilities/deadlines.ts';
import type { Policy } from '../../src/vulnerabilities/exceptions.ts';
import { type Target, targetText } from '../../src/vulnerabilities/fixes.ts';
import { severityOf } from '../../src/vulnerabilities/kinds/answers.ts';
import { dockerfileOf, newestOnLine, runtimeStage, UNBUILT_DAYS } from '../../src/vulnerabilities/kinds/image.ts';
import { k3sLine, k3sReleaseOf } from '../../src/vulnerabilities/kinds/k3s.ts';
import { firstFixed } from '../../src/vulnerabilities/kinds/package.ts';
import { miseRange, miseTools, toolOf } from '../../src/vulnerabilities/kinds/tool.ts';
import { fewer, type Worth } from '../../src/vulnerabilities/kinds/worth.ts';
import { type Judged, moves, movesFile, publicWaiting, waiting } from '../../src/vulnerabilities/moves.ts';
import { joined, readMovesFile, type ScanRun } from '../../src/vulnerabilities/read-moves.ts';
import { releasedAt } from '../../src/vulnerabilities/registry.ts';
import { alertKey, type Finding, fingerprint, merge, messageOf, sarif } from '../../src/vulnerabilities/sarif.ts';
import {
  type Handoff,
  minimumReleaseAge,
  publisherOf,
  type ReadTarget,
  type TrivyReport,
} from '../../src/vulnerabilities/scan.ts';
import { open, type State, seal } from '../../src/vulnerabilities/state.ts';

/**
 * Each finding's deadline (deadlines.ts), on invented findings, alerts in the shape code scanning's API gives them, and
 * the registries' answers: the plan's list of tests (docs/PLAN/M07-ADMIN-AND-GUARDRAILS.md, task 30), in its order.
 */
const DAY = 86_400_000;
const NOW = Date.parse('2026-11-10T04:30:00Z');
const at = (iso: string) => Date.parse(iso);
const REPOSITORY = 'the-roganator/cv-software-factory';

const LOCKFILE: ReadTarget = {
  key: 'lockfile pnpm-lock.yaml',
  kind: 'lockfile',
  file: 'pnpm-lock.yaml',
  label: 'pnpm-lock.yaml',
};
const NODE_IMAGE = `node:24.22.1-trixie-slim@sha256:${'b'.repeat(64)}`;
const IMAGE: ReadTarget = {
  key: '.devcontainer/Dockerfile node',
  kind: 'dockerfile',
  file: '.devcontainer/Dockerfile',
  label: NODE_IMAGE,
  image: NODE_IMAGE,
};

const npm = (over: Partial<Finding> = {}): Finding => ({
  item: LOCKFILE.key,
  listed: 'pnpm-lock.yaml',
  label: 'pnpm-lock.yaml',
  file: 'pnpm-lock.yaml',
  line: 120,
  type: 'pnpm',
  package: 'example-a',
  installed: '1.0.0',
  fixed: '1.0.1',
  advisory: 'CVE-2099-20001',
  severity: 'HIGH',
  ...over,
});
const os = (over: Partial<Finding> = {}): Finding => ({
  item: IMAGE.key,
  listed: NODE_IMAGE,
  label: NODE_IMAGE,
  file: IMAGE.file,
  line: 2,
  type: 'debian',
  package: 'libexample',
  installed: '1.0-1',
  fixed: '1.0-2',
  advisory: 'CVE-2099-20002',
  severity: 'HIGH',
  ...over,
});

let alertNumber = 0;
/** The alert code scanning keeps for a finding, made at the time given. */
const alertOf = (finding: Finding, created: string, over: Partial<Alert> = {}): Alert => ({
  number: ++alertNumber,
  state: 'open',
  created_at: created,
  updated_at: created,
  tool: { name: 'Trivy' },
  rule: { id: finding.advisory },
  most_recent_instance: {
    category: 'vulnerabilities/01',
    message: { text: messageOf(finding) },
    location: { path: finding.file, start_line: finding.line },
  },
  ...over,
});

interface World {
  findings: Finding[];
  targets?: ReadTarget[];
  excepted?: Finding[];
  alerts?: Alert[];
  /** The state the last scan kept; with none, the sources have no state to read. */
  state?: State;
  published?: Record<string, string>;
  releases?: { version: string; date: string }[];
  tags?: Record<string, string[]>;
  images?: Record<string, TrivyReport>;
  files?: Record<string, string>;
  minimumReleaseAge?: number;
  k3s?: Record<string, { published: string; images: string[] }>;
  /** Each image's index digest, by reference; a digest made from the reference where none is given. */
  digests?: Record<string, string>;
  /** Whether the sources answer for a digest alone (`served`), as a registry does to a HEAD. */
  served?: boolean;
  /** Each chart's versions, by its name, and each version's rendering, by `<chart>@<version>`. */
  charts?: Record<string, { version: string; created: string }[]>;
  renders?: Record<string, string>;
  /** Each tool's releases, and each release's report, by `<tool>@<version>`. */
  toolReleases?: Record<string, { version: string; published: string }[]>;
  toolReports?: Record<string, TrivyReport>;
  kubeVersion?: string;
  /** The Node release each image at `<repository>@<digest>` runs. */
  runs?: Record<string, string>;
  /** The digests a registry no longer has, asked for by the digest, and those it does not answer for. */
  gone?: string[];
  silent?: string[];
  /** The exceptions a carried finding is judged by; the repository's own where none is given. */
  policy?: Policy;
}

/** The sources as the world has them, and what was asked of them. */
function sourcesOf(world: World) {
  const asked: string[] = [];
  const sources: Sources = {
    published: async (name, version) => world.published?.[`${name}@${version}`],
    releases: async () => world.releases ?? [],
    async tags(repository) {
      asked.push(`tags ${repository}`);
      return world.tags?.[repository] ?? [];
    },
    async image(reference) {
      asked.push(`image ${reference}`);
      const report = world.images?.[reference];
      if (!report) throw new Error(`${reference}: no such image`);
      return report;
    },
    async k3s(release) {
      asked.push(`k3s ${release}`);
      // A tag with no release published, as the real source answers it.
      return world.k3s?.[release];
    },
    async digest(reference) {
      asked.push(`digest ${reference}`);
      // Asked for by a digest, a registry serves that digest, says it has no such manifest, or does not answer.
      const at = reference.split('@')[1];
      if (at && world.gone?.includes(at)) throw new Error(`GET ${reference}: MANIFEST_UNKNOWN: manifest unknown`);
      if (at && world.silent?.includes(at)) throw new Error(`HEAD ${reference}: context deadline exceeded`);
      return world.digests?.[reference] ?? at ?? `sha256:${'d'.repeat(64)}`;
    },
    async manifests(reference) {
      asked.push(`manifests ${reference}`);
      return { digest: `sha256:${'f'.repeat(64)}`, platforms: [] };
    },
    async chartVersions(_repo, chart) {
      asked.push(`chart ${chart}`);
      return world.charts?.[chart] ?? [];
    },
    async render(chart) {
      asked.push(`render ${chart.chart}@${chart.version}`);
      const text = world.renders?.[`${chart.chart}@${chart.version}`];
      if (text === undefined) throw new Error(`${chart.chart} ${chart.version}: no such chart`);
      return text;
    },
    async toolReleases(tool) {
      asked.push(`releases ${tool}`);
      return world.toolReleases?.[tool] ?? [];
    },
    async tool(tool, version) {
      asked.push(`tool ${tool}@${version}`);
      return world.toolReports?.[`${tool}@${version}`];
    },
    async node(image, digest) {
      asked.push(`node ${image}@${digest}`);
      return world.runs?.[`${image}@${digest}`];
    },
    file: (path) => world.files?.[path],
    async alerts() {
      // A run with a state to read never reads the alerts.
      if (world.state) throw new Error('the alerts were read, with a state to read');
      return world.alerts ?? [];
    },
    ...(world.state && { state: async () => ({ state: world.state as State }) }),
    ...(world.served && {
      async served(reference: string) {
        asked.push(`served ${reference}`);
        return world.digests?.[reference] ?? `sha256:${'d'.repeat(64)}`;
      },
    }),
  };
  return { sources, asked };
}

/**
 * The policy with no waits (`WAITS` at zero): these cases are of what fixes a finding and its release's own day, which
 * a wait is counted on top of. The waits have their own cases, on the table as it is ("the waits", below). pnpm's own
 * age still holds here, which no table shortens.
 */
const UNWAITED: Policy = { ...policy, WAITS: { ...policy.WAITS, critical: 0, high: 0, other: 0, major: 0 } };

async function judge(world: World, now = NOW) {
  const handoff: Handoff = {
    repository: REPOSITORY,
    started: new Date(now - 600_000).toISOString(),
    cache: '/nowhere',
    minimumReleaseAge: world.minimumReleaseAge,
    findings: world.findings,
    excepted: (world.excepted ?? []).map(alertKey),
    targets: world.targets ?? [LOCKFILE, IMAGE],
    kubeVersion: world.kubeVersion,
  };
  const { sources, asked } = sourcesOf(world);
  const lines: string[] = [];
  const { rows, fixes, judged, looked, unread, excepted, missed, waits, held } = await assess(
    handoff,
    sources,
    now,
    (line) => lines.push(line),
    world.policy ?? UNWAITED,
  );
  /** The state this run would keep, as run 1's. */
  const kept = () =>
    stateOf(
      REPOSITORY,
      '1',
      rows,
      judged.map((each) => each.finding),
      [],
      waits,
    );
  const judgement = verdict(rows);
  /** How the run ends after its upload: its last lines and its exit code. */
  const ends = () => ending({ passes: judgement.passes, lines: judgement.lines.slice(3), unread, missed });
  return {
    rows,
    fixes,
    judged,
    looked,
    unread,
    excepted,
    missed,
    asked,
    lines,
    kept,
    ends,
    held,
    waits,
    verdict: judgement,
  };
}

/** A Trivy report of an image made at the time given, with the findings given. */
const imageReport = (created: string, found: { package: string; advisory: string }[] = []): TrivyReport => ({
  Metadata: { ImageID: 'sha256:image', ImageConfig: { created } },
  Results: [
    {
      Class: 'os-pkgs',
      Type: 'debian',
      Vulnerabilities: found.map((f) => ({ PkgName: f.package, VulnerabilityID: f.advisory })),
    },
  ],
});

describe('a finding’s deadline', () => {
  it('gives each severity its days from the clock’s start: critical 2, high 7, medium 30, low 90', async () => {
    const seen = '2026-10-01T00:00:00Z';
    for (const severity of ['CRITICAL', 'HIGH', 'MEDIUM', 'LOW'] as const) {
      const finding = npm({ severity });
      const { rows } = await judge({
        findings: [finding],
        published: { 'example-a@1.0.1': '2026-09-01T00:00:00Z' },
        alerts: [alertOf(finding, seen)],
      });
      expect(rows[0]?.due, severity).toBe(at(seen) + DAYS[severity] * DAY);
    }
    expect(DAYS).toMatchObject({ CRITICAL: 2, HIGH: 7, MEDIUM: 30, LOW: 90 });
  });

  it('takes the publisher’s higher rating, and not a lower one', () => {
    expect(severityOf({ severity: 'MEDIUM', publisher: 'CRITICAL' })).toBe('CRITICAL');
    expect(severityOf({ severity: 'HIGH', publisher: 'LOW' })).toBe('HIGH');
    expect(severityOf({ severity: 'UNKNOWN', publisher: 'LOW' })).toBe('LOW');
    expect(severityOf({ severity: 'HIGH' })).toBe('HIGH');
  });

  it('counts a fix published before the first scan from the first scan', async () => {
    const finding = npm({ severity: 'MEDIUM' });
    const { rows } = await judge({
      findings: [finding],
      published: { 'example-a@1.0.1': '2025-01-01T00:00:00Z' },
      alerts: [alertOf(finding, '2026-11-09T04:30:00Z')],
    });
    expect(rows[0]?.due).toBe(at('2026-11-09T04:30:00Z') + 30 * DAY);
    expect(rows[0]?.bucket).toBe('later');
  });

  it('counts a fix published after the first scan from its publish time and pnpm’s day', async () => {
    const finding = npm({ severity: 'HIGH' });
    const { rows } = await judge({
      findings: [finding],
      published: { 'example-a@1.0.1': '2026-11-05T12:00:00Z' },
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
    });
    expect(rows[0]?.due).toBe(at('2026-11-06T12:00:00Z') + 7 * DAY);
    expect(rows[0]?.bucket).toBe('week');
  });

  it('holds a fix still inside pnpm’s day, or the repository’s own wait, not yet installable', async () => {
    const finding = npm({ severity: 'CRITICAL' });
    const published = { 'example-a@1.0.1': '2026-11-09T12:00:00Z' };
    const alerts = [alertOf(finding, '2026-10-01T00:00:00Z')];
    const inside = await judge({ findings: [finding], published, alerts });
    // Installable at 12:00 on the 10th, after the run: no deadline yet.
    expect(inside.rows[0]?.installable).toBe(at('2026-11-10T12:00:00Z'));
    expect(inside.rows[0]?.due).toBeUndefined();
    expect(inside.rows[0]?.bucket).toBe('none');
    const after = await judge({ findings: [finding], published, alerts }, at('2026-11-10T13:00:00Z'));
    expect(after.rows[0]?.due).toBe(at('2026-11-12T12:00:00Z'));
    const longer = await judge({ findings: [finding], published, alerts, minimumReleaseAge: 3 * 24 * 60 });
    expect(longer.rows[0]?.installable).toBe(at('2026-11-12T12:00:00Z'));
  });

  it('keeps each copy’s fixed versions when two copies are one result', () => {
    const [one] = merge([npm({ installed: '1.2.0', fixed: '1.2.5' }), npm({ installed: '2.0.0', fixed: '2.0.3' })]);
    expect(one?.installed).toBe('1.2.0, 2.0.0');
    expect(one?.fixed).toBe('1.2.5, 2.0.3');
  });

  it('runs the clock of a package in two versions from the later of their fixes', async () => {
    const finding = npm({ installed: '1.2.0, 2.0.0', fixed: '1.2.5, 2.0.3' });
    const { rows } = await judge({
      findings: [finding],
      published: { 'example-a@1.2.5': '2026-09-01T00:00:00Z', 'example-a@2.0.3': '2026-11-01T00:00:00Z' },
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
    });
    expect(rows[0]?.installable).toBe(at('2026-11-02T00:00:00Z'));
  });

  it('gives a fix npm does not have, or none at all, no deadline', async () => {
    const { rows } = await judge({
      findings: [npm(), npm({ package: 'example-b', fixed: undefined })],
      alerts: [],
    });
    expect(rows.map((row) => row.bucket)).toEqual(['none', 'none']);
  });

  it('gives Node no fix from another major alone', async () => {
    const finding: Finding = { ...os(), type: 'node', package: 'node', installed: '22.30.0', fixed: '^24.22.1' };
    const { rows } = await judge({
      findings: [finding],
      releases: [{ version: 'v24.22.1', date: '2026-10-20' }],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
    });
    expect(rows[0]?.installable).toBeUndefined();
  });

  it('dates Node’s fix by its first patched release in Node’s index', async () => {
    const finding: Finding = {
      ...os(),
      type: 'node',
      package: 'node',
      installed: '24.22.0',
      fixed: '^24.22.1 || ^22.30.1',
      severity: 'HIGH',
      publisher: 'HIGH',
    };
    const { rows } = await judge({
      findings: [finding],
      releases: [
        { version: 'v24.22.2', date: '2026-11-03' },
        { version: 'v24.22.1', date: '2026-10-20' },
        { version: 'v22.30.1', date: '2026-10-01' },
        { version: 'v24.22.0', date: '2026-10-01' },
      ],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
    });
    expect(rows[0]?.installable).toBe(at('2026-10-20T00:00:00Z'));
  });

  it('dates Node’s fix, where mise.toml pins Node, from the day the release has waited its days: a High’s three, by Node’s own rating', async () => {
    const finding: Finding = { ...os(), type: 'node', package: 'node', installed: '24.22.0', fixed: '^24.22.1' };
    const { rows } = await judge({
      findings: [finding],
      files: { 'mise.toml': '[settings]\nminimum_release_age = "3d"\n\n[tools]\nnode = "24.22.0"\n' },
      releases: [{ version: 'v24.22.1', date: '2026-10-20' }],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      policy,
    });
    expect(rows[0]?.installable).toBe(at('2026-10-23T00:00:00Z'));
  });
});

describe('an image’s fix', () => {
  const finding = os();
  const alerts = [alertOf(finding, '2026-10-01T00:00:00Z')];
  const tags = { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim', '24.23.0-alpine3.24', '25.0.0-trixie-slim'] };

  it('is installable from the scan’s first sight of the newest image on the pin’s line, once it no longer has the finding', async () => {
    const { rows, asked } = await judge({
      findings: [finding],
      alerts,
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
    });
    expect(asked).toEqual(['tags node', 'image node:24.23.0-trixie-slim', 'digest node:24.23.0-trixie-slim']);
    expect(rows[0]?.installable).toBe(NOW);
    expect(rows[0]?.due).toBe(NOW + 7 * DAY);
  });

  it('waits, for an image that runs a Node newer than mise.toml pins, until that Node has waited the image’s days', async () => {
    const world = (date: string, state?: State) => ({
      findings: [finding],
      ...(state ? { state } : { alerts }),
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
      files: { 'mise.toml': '[settings]\nminimum_release_age = "3d"\n\n[tools]\nnode = "24.22.1"\n' },
      releases: [{ version: 'v24.23.0', date }],
      runs: { [`node@sha256:${'d'.repeat(64)}`]: '24.23.0' },
      policy,
    });
    // The factory's pin step moves Node with the image (apps/runner/src/pins.ts's `moveImage`), as the app's line does.
    // Three days on the image's content has waited a High's three, and its Node, released on the 11th, has not.
    const then = NOW + 3 * DAY;
    const young = await judge(world('2026-11-11', (await judge(world('2026-11-11'))).kept()), then);
    expect(young.fixes[0]).toBeUndefined();
    expect(young.rows[0]?.installable).toBe(at('2026-11-14T00:00:00Z'));
    // Held for its Node though its content has waited, until that Node's day: never in neither the moves nor waiting.
    expect(young.held[0]).toMatchObject({ why: 'content', until: at('2026-11-14T00:00:00Z') });
    const old = await judge(world('2026-10-25', (await judge(world('2026-10-25'))).kept()), then);
    expect(old.fixes[0]?.target).toMatchObject({ kind: 'image', tag: '24.23.0-trixie-slim' });
    expect(old.rows[0]?.installable).toBe(then - policy.WAITS.slackHours * 3_600_000);
  });

  it('reads the image’s digest with a HEAD where the sources have one, for the Node it runs and for the target', async () => {
    const { fixes, asked } = await judge({
      findings: [finding],
      alerts,
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
      files: { 'mise.toml': '[tools]\nnode = "24.23.0"\n' },
      runs: { [`node@sha256:${'d'.repeat(64)}`]: '24.23.0' },
      served: true,
    });
    expect(asked).toEqual([
      'tags node',
      'image node:24.23.0-trixie-slim',
      'served node:24.23.0-trixie-slim',
      `node node@sha256:${'d'.repeat(64)}`,
    ]);
    expect(fixes[0]?.target).toMatchObject({ kind: 'image', digest: `sha256:${'d'.repeat(64)}` });
  });

  it('has no deadline when the line has no patched image', async () => {
    const { rows } = await judge({
      findings: [finding],
      alerts,
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z', [finding]) },
    });
    expect(rows[0]?.installable).toBeUndefined();
    expect(rows[0]?.bucket).toBe('none');
  });

  it('scans no newest for a finding Trivy says has no fix, and each line’s newest once', async () => {
    const { asked } = await judge({
      findings: [os({ fixed: undefined }), os({ advisory: 'CVE-2099-20003' }), os({ advisory: 'CVE-2099-20004' })],
      alerts,
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
    });
    // Its index digest read once too, for the target the messages name.
    expect(asked).toEqual(['tags node', 'image node:24.23.0-trixie-slim', 'digest node:24.23.0-trixie-slim']);
  });

  describe('that must be better than the pin', () => {
    type Severe = 'CRITICAL' | 'HIGH' | 'MEDIUM' | 'LOW';
    /** A report with each finding at its severity, as Trivy rates it. */
    const rated = (created: string, found: { package: string; advisory: string; severity: Severe }[]): TrivyReport => ({
      Metadata: { ImageID: 'sha256:image', ImageConfig: { created } },
      Results: [
        {
          Class: 'os-pkgs',
          Type: 'debian',
          Vulnerabilities: found.map((f) => ({
            PkgName: f.package,
            VulnerabilityID: f.advisory,
            Severity: f.severity,
          })),
        },
      ],
    });
    const other = (advisory: string, severity: Severe) => ({ package: 'libother', advisory, severity });
    const NEWEST = 'node:24.23.0-trixie-slim';
    const NO_BETTER = 'No release read for node 24.22.1-trixie-slim is better than the pin';

    it('is not the newest when that has a Critical the pin has not: the newest below it that is better', async () => {
      const { fixes, asked, lines } = await judge({
        findings: [finding],
        alerts,
        tags: { node: [...tags.node, '24.22.4-trixie-slim', '24.22.5-trixie-slim', '24.22.0-trixie-slim'] },
        images: {
          // Rated Critical by its publisher alone, as a finding of the scan's would be.
          [NEWEST]: {
            ...imageReport('2026-11-01T00:00:00Z'),
            Results: [
              {
                Type: 'debian',
                Vulnerabilities: [
                  {
                    PkgName: 'libother',
                    VulnerabilityID: 'CVE-2099-29001',
                    Severity: 'LOW',
                    DataSource: { ID: 'debian' },
                    VendorSeverity: { debian: 4 },
                  },
                ],
              },
            ],
          },
          'node:24.22.5-trixie-slim': rated('2026-10-28T00:00:00Z', [other('CVE-2099-29002', 'MEDIUM')]),
        },
      });
      expect(asked).toEqual([
        'tags node',
        `image ${NEWEST}`,
        'image node:24.22.5-trixie-slim',
        'digest node:24.22.5-trixie-slim',
      ]);
      expect(fixes[0]?.target).toMatchObject({ kind: 'image', tag: '24.22.5-trixie-slim' });
      expect(fixes[0]?.day).toBe(NOW);
      expect(lines.join('\n')).not.toContain(NO_BETTER);
    });

    it('is none where a release has not the finding and none is better, said by the pin’s name', async () => {
      // As many Highs as the pin: another advisory in place of the one it clears.
      const world = {
        findings: [finding],
        alerts,
        tags,
        images: { [NEWEST]: rated('2026-11-01T00:00:00Z', [other('CVE-2099-29003', 'HIGH')]) },
      };
      const { fixes, rows, lines, held, judged } = await judge(world);
      expect(fixes[0]).toBeUndefined();
      expect(rows[0]?.bucket).toBe('none');
      expect(lines.filter((line) => line.includes(NO_BETTER))).toHaveLength(1);
      // The result is held as refused, and moves.json names its pin so, with what waits there.
      expect(held).toEqual([{ why: 'no-better' }]);
      expect(waiting(judged, held).map(publicWaiting)).toEqual([
        expect.objectContaining({ name: 'node', from: '24.22.1-trixie-slim', why: 'no-better', lockfile: false }),
      ]);
      // With fewer Criticals it is better, whatever its Highs.
      const critical = os({ advisory: 'CVE-2099-20009', severity: 'CRITICAL' });
      const fewer = await judge({
        ...world,
        findings: [finding, critical],
        alerts: [...alerts, alertOf(critical, '2026-10-01T00:00:00Z')],
        images: {
          [NEWEST]: rated('2026-11-01T00:00:00Z', [
            other('CVE-2099-29003', 'HIGH'),
            other('CVE-2099-29004', 'HIGH'),
            other('CVE-2099-29005', 'HIGH'),
          ]),
        },
      });
      expect(fewer.fixes.map((fix) => fix?.target.kind)).toEqual(['image', 'image']);
    });

    it('does not keep the last run’s fix for a pin whose releases it finds no better', async () => {
      const first = await judge({
        findings: [finding],
        alerts,
        tags,
        images: { [NEWEST]: imageReport('2026-11-03T00:00:00Z') },
      });
      expect(first.fixes[0]?.target.kind).toBe('image');
      const second = await judge(
        {
          findings: [finding],
          state: first.kept(),
          tags,
          images: { [NEWEST]: rated('2026-11-03T00:00:00Z', [other('CVE-2099-29003', 'HIGH')]) },
        },
        NOW + DAY,
      );
      expect(second.fixes[0]).toBeUndefined();
      expect(second.rows[0]?.due).toBeUndefined();
    });

    it('tries three releases at most, newest first, and never the pin’s own tag below a newer one', async () => {
      const worse = rated('2026-11-01T00:00:00Z', [other('CVE-2099-29006', 'CRITICAL')]);
      const { fixes, asked } = await judge({
        findings: [finding],
        alerts,
        tags: {
          node: [...tags.node, '24.22.2-trixie-slim', '24.22.3-trixie-slim', '24.22.4-trixie-slim'],
        },
        images: {
          [NEWEST]: worse,
          'node:24.22.4-trixie-slim': worse,
          'node:24.22.3-trixie-slim': worse,
          'node:24.22.2-trixie-slim': imageReport('2026-10-20T00:00:00Z'),
        },
      });
      expect(asked).toEqual([
        'tags node',
        `image ${NEWEST}`,
        'image node:24.22.4-trixie-slim',
        'image node:24.22.3-trixie-slim',
      ]);
      expect(fixes[0]).toBeUndefined();
    });

    it('counts neither the pin’s excepted findings nor the same in a candidate', async () => {
      const excepted = os({ advisory: 'CVE-2099-20008' });
      const world = (left: Finding[]) => ({
        findings: [finding, excepted],
        excepted: left,
        alerts: [...alerts, alertOf(excepted, '2026-10-01T00:00:00Z')],
        tags,
        // The newest still has the excepted one, and nothing else.
        images: {
          [NEWEST]: rated('2026-11-01T00:00:00Z', [{ ...excepted, severity: 'HIGH' }, other('CVE-2099-29007', 'HIGH')]),
        },
      });
      // Excepted, it is in neither count: one High against one, and no better.
      expect((await judge(world([excepted]))).fixes[0]).toBeUndefined();
      // Not excepted, it is in both: two Highs against two, and no better either; with one fewer, better.
      expect((await judge(world([]))).fixes[0]).toBeUndefined();
      const clean = await judge({
        ...world([excepted]),
        images: { [NEWEST]: rated('2026-11-01T00:00:00Z', [{ ...excepted, severity: 'HIGH' }]) },
      });
      expect(clean.fixes[0]?.target.kind).toBe('image');
    });

    it('moves a pin with neither a Critical nor a High for a Medium it clears', async () => {
      const medium = os({ severity: 'MEDIUM' });
      const world = {
        findings: [medium],
        alerts: [alertOf(medium, '2026-10-01T00:00:00Z')],
        tags,
      };
      // One Medium against none: better.
      const clean = await judge({ ...world, images: { [NEWEST]: imageReport('2026-11-01T00:00:00Z') } });
      expect(clean.fixes[0]?.target).toMatchObject({ kind: 'image', tag: '24.23.0-trixie-slim' });
      expect(clean.lines.join('\n')).not.toContain(NO_BETTER);
      // For two Lows in its place too: the first severity that differs is the Medium.
      const lows = await judge({
        ...world,
        images: {
          [NEWEST]: rated('2026-11-01T00:00:00Z', [other('CVE-2099-29008', 'LOW'), other('CVE-2099-29009', 'LOW')]),
        },
      });
      expect(lows.fixes[0]?.target.kind).toBe('image');
      // Another Medium in its place gains nothing, and a High in its place is worse.
      for (const severity of ['MEDIUM', 'HIGH'] as const) {
        const traded = await judge({
          ...world,
          images: { [NEWEST]: rated('2026-11-01T00:00:00Z', [other('CVE-2099-29010', severity)]) },
        });
        expect(traded.fixes[0]).toBeUndefined();
        expect(traded.lines.join('\n')).toContain(NO_BETTER);
      }
    });

    it('walks down from the newest for a pin whose worst is a Low', async () => {
      const low = os({ severity: 'LOW' });
      const { fixes, asked } = await judge({
        findings: [low],
        alerts: [alertOf(low, '2026-10-01T00:00:00Z')],
        tags: { node: [...tags.node, '24.22.5-trixie-slim'] },
        images: {
          [NEWEST]: rated('2026-11-01T00:00:00Z', [other('CVE-2099-29011', 'LOW')]),
          'node:24.22.5-trixie-slim': imageReport('2026-10-28T00:00:00Z'),
        },
      });
      expect(asked.slice(0, 3)).toEqual(['tags node', `image ${NEWEST}`, 'image node:24.22.5-trixie-slim']);
      expect(fixes[0]?.target).toMatchObject({ kind: 'image', tag: '24.22.5-trixie-slim' });
    });
  });

  describe('fewer', () => {
    const worth = (counts: Partial<Worth>): Worth => ({
      CRITICAL: 0,
      HIGH: 0,
      MEDIUM: 0,
      LOW: 0,
      UNKNOWN: 0,
      ...counts,
    });

    it('takes one Critical for two, whatever else the candidate has', () => {
      expect(fewer(worth({ CRITICAL: 1, HIGH: 9, MEDIUM: 9, LOW: 9 }), worth({ CRITICAL: 2 }))).toBe(true);
    });

    it('takes at most three Highs and no Critical for four Highs', () => {
      const pin = worth({ HIGH: 4 });
      expect(fewer(worth({ HIGH: 3, MEDIUM: 20 }), pin)).toBe(true);
      expect(fewer(worth({ HIGH: 4 }), pin)).toBe(false);
      expect(fewer(worth({ CRITICAL: 1 }), pin)).toBe(false);
    });

    it('decides at the first severity that differs, down every one the scan has', () => {
      expect(fewer(worth({ MEDIUM: 1 }), worth({ MEDIUM: 2 }))).toBe(true);
      expect(fewer(worth({ LOW: 5 }), worth({ MEDIUM: 1 }))).toBe(true);
      expect(fewer(worth({ MEDIUM: 1 }), worth({ LOW: 5 }))).toBe(false);
      expect(fewer(worth({ HIGH: 1, LOW: 0 }), worth({ HIGH: 1, LOW: 1 }))).toBe(true);
      expect(fewer(worth({ UNKNOWN: 0 }), worth({ UNKNOWN: 1 }))).toBe(true);
      expect(fewer(worth({ HIGH: 1, MEDIUM: 3 }), worth({ HIGH: 1, MEDIUM: 2 }))).toBe(false);
    });

    it('takes nothing that is equal at every severity', () => {
      expect(
        fewer(
          worth({ CRITICAL: 1, HIGH: 2, MEDIUM: 3, LOW: 4, UNKNOWN: 5 }),
          worth({ CRITICAL: 1, HIGH: 2, MEDIUM: 3, LOW: 4, UNKNOWN: 5 }),
        ),
      ).toBe(false);
      expect(fewer(worth({}), worth({}))).toBe(false);
    });
  });

  describe('kept from the last run', () => {
    const NEWEST = 'node:24.23.0-trixie-slim';
    const first = () =>
      judge({ findings: [finding], alerts, tags, images: { [NEWEST]: imageReport('2026-11-03T00:00:00Z') } });

    it('is dropped once its registry no longer lists its tag, and the log names it', async () => {
      const kept = (await first()).kept();
      // The release was pulled: the pin's own tag is the line's newest again, and has the finding.
      const second = await judge(
        {
          findings: [finding],
          state: kept,
          tags: { node: ['24.22.1-trixie-slim'] },
          images: { 'node:24.22.1-trixie-slim': imageReport('2026-10-01T00:00:00Z', [finding]) },
        },
        NOW + DAY,
      );
      expect(second.fixes[0]).toBeUndefined();
      expect(second.rows[0]?.bucket).toBe('none');
      expect(second.lines.join('\n')).toContain(`${NEWEST} is no longer listed by its registry`);
      expect(moves(second.judged, { repository: REPOSITORY, app: false, now: NOW + DAY })).toEqual([]);
    });

    it('stands while its tag is listed, and while its registry does not answer', async () => {
      const run = await first();
      const again = {
        findings: [finding],
        state: run.kept(),
        tags,
        images: { [NEWEST]: imageReport('2026-11-09T00:00:00Z', [finding]) },
      };
      expect((await judge(again, NOW + DAY)).fixes[0]).toEqual(run.fixes[0]);
      // The tags cannot be read: the result keeps what it had, and the source is named as any that did not answer.
      const { sources } = sourcesOf(again);
      const silent: Sources = {
        ...sources,
        tags: async () => {
          throw new Error('the registry is down');
        },
      };
      const handoff: Handoff = {
        repository: REPOSITORY,
        started: new Date(NOW).toISOString(),
        cache: '/nowhere',
        minimumReleaseAge: undefined,
        findings: [finding],
        excepted: [],
        targets: [LOCKFILE, IMAGE],
        kubeVersion: undefined,
      };
      const judged = await assess(handoff, silent, NOW + DAY);
      expect(judged.fixes[0]).toEqual(run.fixes[0]);
      expect(judged.missed.map((each) => each.source)).toEqual(['The tags of node']);
    });
  });

  describe('of ours', () => {
    const OURS = `ghcr.io/example/factory@sha256:${'c'.repeat(64)}`;
    const RUNTIME = `gcr.io/distroless/nodejs24-debian13:nonroot@sha256:${'d'.repeat(64)}`;
    const ours: ReadTarget = {
      key: 'deploy/x.yaml ghcr.io/example/factory',
      kind: 'ours',
      file: 'deploy/x.yaml',
      label: OURS,
      image: OURS,
    };
    const stage: ReadTarget = {
      key: 'apps/factory/Dockerfile gcr.io/distroless/nodejs24-debian13',
      kind: 'dockerfile',
      file: 'apps/factory/Dockerfile',
      label: RUNTIME,
      image: RUNTIME,
    };
    const files = {
      'apps/factory/Dockerfile': [
        'FROM node:24.22.1-alpine3.24@sha256:aa AS base',
        'FROM base AS deps',
        `FROM ${RUNTIME} AS runtime`,
      ].join('\n'),
    };
    const inOurs = (over: Partial<Finding> = {}) =>
      os({ item: ours.key, file: ours.file, label: OURS, listed: OURS, ...over });
    const inStage = (over: Partial<Finding> = {}) =>
      os({ item: stage.key, file: stage.file, label: RUNTIME, listed: RUNTIME, ...over });
    const world = (findings: Finding[], images: Record<string, TrivyReport>) => ({
      findings,
      targets: [ours, stage],
      alerts: findings.map((f) => alertOf(f, '2026-10-01T00:00:00Z')),
      files,
      images,
    });

    it('looks along its Dockerfile’s runtime stage, and a tag that is no version at its image now', async () => {
      const { rows, asked } = await judge(
        world([inOurs(), inStage()], {
          'gcr.io/distroless/nodejs24-debian13:nonroot': imageReport('2026-11-02T00:00:00Z'),
        }),
      );
      expect(asked).toEqual([
        'image gcr.io/distroless/nodejs24-debian13:nonroot',
        'digest gcr.io/distroless/nodejs24-debian13:nonroot',
      ]);
      expect(rows[0]?.installable).toBe(NOW);
    });

    it('gives what its Dockerfile adds no fix from a newer base, and npm packages its lockfile resolves npm’s', async () => {
      const added = inOurs({ package: 'libadded', advisory: 'CVE-2099-20011' });
      const copied = inOurs({ type: 'node-pkg', package: 'example-copied', installed: '3.0.0', fixed: '3.0.1' });
      const own = inOurs({ type: 'node-pkg', package: 'example-a', installed: '1.0.0', fixed: '1.0.1' });
      const bundled = inOurs({ type: 'node-pkg', package: 'cross-example', installed: '7.0.0', fixed: '7.0.5' });
      const { rows, asked } = await judge({
        ...world(
          [
            added,
            own,
            bundled,
            copied,
            inStage({ type: 'node-pkg', package: 'cross-example', installed: '7.0.0', fixed: '7.0.5' }),
          ],
          {
            'gcr.io/distroless/nodejs24-debian13:nonroot': imageReport('2026-11-02T00:00:00Z', [
              { package: 'cross-example', advisory: 'CVE-2099-20002' },
            ]),
          },
        ),
        targets: [ours, stage, LOCKFILE],
        files: {
          ...files,
          'pnpm-lock.yaml': ['lockfileVersion: 9.0', 'packages:', '  example-a@1.0.0:', '    resolution: {}'].join(
            '\n',
          ),
        },
        published: {
          'example-a@1.0.1': '2026-10-15T00:00:00Z',
          'cross-example@7.0.5': '2026-10-15T00:00:00Z',
          'example-copied@3.0.1': '2026-10-15T00:00:00Z',
        },
      });
      expect(rows[0]?.installable).toBeUndefined();
      expect(rows[1]?.installable).toBe(at('2026-10-16T00:00:00Z'));
      // npm's own copy, bundled with the base, waits for a base that no longer has it, not for npm.
      expect(rows[2]?.installable).toBeUndefined();
      // Copied in by the Dockerfile, not resolved by a lockfile of ours: no fix to count from.
      expect(rows[3]?.installable).toBeUndefined();
      expect(asked).toEqual(['image gcr.io/distroless/nodejs24-debian13:nonroot']);
    });

    it('drops the npm fix the last run kept once its lockfile no longer resolves the image’s copy: no base moves for it', async () => {
      const own = inOurs({ type: 'node-pkg', package: 'example-a', installed: '1.0.0', fixed: '1.0.1' });
      const lockfile = (version: string) =>
        ['lockfileVersion: 9.0', 'packages:', `  example-a@${version}:`, '    resolution: {}'].join('\n');
      const scanOf = (version: string) => ({
        ...world([own], { 'gcr.io/distroless/nodejs24-debian13:nonroot': imageReport('2026-11-02T00:00:00Z') }),
        targets: [ours, stage, LOCKFILE],
        files: { ...files, 'pnpm-lock.yaml': lockfile(version) },
        published: { 'example-a@1.0.1': '2026-10-15T00:00:00Z' },
      });
      const first = await judge(scanOf('1.0.0'));
      expect(first.fixes[0]?.target).toEqual({ kind: 'version', versions: ['1.0.1'] });
      expect(first.judged[0]).toMatchObject({ kind: 'lockfile', name: 'example-a' });
      // The lockfile moved to 1.0.1, and the image the scan read was built before it: its copy has no route to a fix
      // but a build of ours, and the version the last run kept is no target for the runtime stage's pin.
      const second = await judge({ ...scanOf('1.0.1'), state: first.kept() }, NOW + DAY);
      expect(second.judged[0]).toMatchObject({ kind: 'dockerfile', name: 'gcr.io/distroless/nodejs24-debian13' });
      expect(second.fixes[0]).toBeUndefined();
      expect(moves(second.judged, { repository: REPOSITORY, app: false, now: NOW + DAY })).toEqual([]);
    });

    it('counts from the day the scan first saw the fix, whatever day the newest says it was made: 1970, as a reproducible build says', async () => {
      const undated = world([inOurs(), inStage()], {
        'gcr.io/distroless/nodejs24-debian13:nonroot': imageReport('1970-01-01T00:00:00Z'),
      });
      const first = await judge(undated);
      expect(first.rows[0]?.installable).toBe(NOW);
      expect(first.fixes[0]?.target.kind).toBe('image');
      // The next day's run reads the state this one kept, and the day stays the first.
      const next = await judge({ ...undated, state: first.kept() }, NOW + DAY);
      expect(next.rows[0]?.installable).toBe(NOW);
    });

    it('has no fix from an undated newest that still has the finding', async () => {
      const { rows } = await judge(
        world([inOurs(), inStage()], {
          'gcr.io/distroless/nodejs24-debian13:nonroot': {
            ...imageReport('1970-01-01T00:00:00Z', [{ package: inStage().package, advisory: inStage().advisory }]),
          },
        }),
      );
      expect(rows[0]?.installable).toBeUndefined();
      expect(rows[0]?.bucket).toBe('none');
    });
  });

  describe('that arrives only with a k3s release', () => {
    const PINNED = 'rancher/mirrored-metrics-server:v0.8.9';
    const target: ReadTarget = {
      key: 'k3s rancher/mirrored-metrics-server',
      kind: 'k3s-release',
      file: 'deploy/k3d/cluster.yaml',
      label: PINNED,
      image: PINNED,
      list: 'https://github.com/k3s-io/k3s/releases/download/v1.37.1%2Bk3s1/k3s-images.txt',
    };
    const inK3s = os({
      item: target.key,
      file: target.file,
      label: PINNED,
      listed: 'k3s v1.37.1+k3s1',
      type: 'gobinary',
      package: 'example.org/x',
    });
    const world = (shipped: Finding[]) => ({
      findings: [inK3s],
      targets: [target],
      alerts: [alertOf(inK3s, '2026-10-01T00:00:00Z')],
      tags: {
        'rancher/k3s': ['v1.36.9-k3s1', 'v1.37.1-k3s1', 'v1.37.2-k3s1', 'v1.37.3-rc1-k3s1'],
        // The image's own line has a newer tag, which no k3s release on the pin's line ships.
        'rancher/mirrored-metrics-server': ['v0.8.9', 'v0.9.0', 'v0.9.1'],
      },
      k3s: {
        'v1.37.2+k3s1': {
          published: '2026-11-03T12:00:00Z',
          images: ['docker.io/rancher/klipper-lb:v0.4.17', 'rancher/mirrored-metrics-server:v0.9.0'],
        },
      },
      images: {
        'rancher/mirrored-metrics-server:v0.9.0': imageReport('2026-10-30T00:00:00Z', shipped),
        'rancher/mirrored-metrics-server:v0.9.1': imageReport('2026-11-05T00:00:00Z'),
      },
    });

    it('counts from the newest k3s release on the pin’s line whose image no longer has the finding', async () => {
      const { rows, asked } = await judge(world([]));
      expect(asked).toEqual(['tags rancher/k3s', 'k3s v1.37.2+k3s1', 'image rancher/mirrored-metrics-server:v0.9.0']);
      expect(rows[0]?.installable).toBe(at('2026-11-03T12:00:00Z'));
    });

    it('takes the newest release that ships it fixed and has waited, past one not yet published', async () => {
      const fixedCopy = 'docker.io/rancher/mirrored-metrics-server:v0.9.2';
      const base = world([inK3s]);
      const { rows, asked } = await judge({
        ...base,
        tags: {
          ...base.tags,
          'rancher/k3s': [
            'v1.37.1-k3s1',
            'v1.37.2-k3s1',
            'v1.37.2-k3s2',
            'v1.37.3-k3s1',
            'v1.37.4-k3s1',
            'v1.38.0-k3s1',
          ],
        },
        k3s: {
          'v1.37.2+k3s1': { published: '2026-11-03T12:00:00Z', images: ['rancher/mirrored-metrics-server:v0.9.0'] },
          'v1.37.2+k3s2': { published: '2026-11-05T00:00:00Z', images: [fixedCopy] },
          'v1.37.4+k3s1': { published: '2026-11-08T00:00:00Z', images: [fixedCopy] },
        },
        images: {
          'rancher/mirrored-metrics-server:v0.9.0': imageReport('2026-10-30T00:00:00Z', [inK3s]),
          // A reproducible build's 1970: the release's day counts, not the image's.
          [fixedCopy]: imageReport('1970-01-01T00:00:00Z'),
        },
      });
      expect(rows[0]?.installable).toBe(at('2026-11-08T00:00:00Z'));
      expect(asked).toEqual([
        'tags rancher/k3s',
        'k3s v1.37.4+k3s1',
        'k3s v1.37.3+k3s1',
        'k3s v1.37.2+k3s2',
        'k3s v1.37.2+k3s1',
        `image ${fixedCopy}`,
        'image rancher/mirrored-metrics-server:v0.9.0',
      ]);
    });

    it('skips a tag with no release published, and never crosses to another Kubernetes minor', async () => {
      const base = world([]);
      const { rows, asked } = await judge({
        ...base,
        tags: { ...base.tags, 'rancher/k3s': ['v1.37.1-k3s1', 'v1.37.2-k3s1', 'v1.37.3-k3s1', 'v1.38.0-k3s1'] },
        k3s: {},
      });
      expect(rows[0]?.installable).toBeUndefined();
      expect(asked).toEqual(['tags rancher/k3s', 'k3s v1.37.3+k3s1', 'k3s v1.37.2+k3s1']);
    });

    it('takes no fix from a release that lists the pinned image itself', async () => {
      const base = world([]);
      const { rows } = await judge({
        ...base,
        k3s: { 'v1.37.2+k3s1': { published: '2026-11-03T12:00:00Z', images: [`docker.io/${PINNED}`] } },
        images: { [`docker.io/${PINNED}`]: imageReport('2026-10-01T00:00:00Z') },
      });
      expect(rows[0]?.installable).toBeUndefined();
    });

    it('has no deadline while that release still ships it, whatever the image’s own newest tag', async () => {
      const { rows } = await judge(world([inK3s]));
      expect(rows[0]?.installable).toBeUndefined();
      expect(rows[0]?.bucket).toBe('none');
    });
  });

  describe('in k3s’s node image', () => {
    const PINNED = 'rancher/k3s:v1.37.1-k3s1';
    const target: ReadTarget = {
      key: 'k3s rancher/k3s',
      kind: 'k3s',
      name: PINNED,
      file: 'deploy/k3d/cluster.yaml',
      line: 9,
      label: PINNED,
      image: PINNED,
    };
    const inNode = os({
      item: target.key,
      file: target.file,
      line: 9,
      label: PINNED,
      listed: PINNED,
      type: 'gobinary',
      package: 'stdlib',
    });
    const release = (published: string) => ({ published, images: [] });
    const world = (tags: string[], k3s: NonNullable<World['k3s']>, images: Record<string, TrivyReport>) => ({
      findings: [inNode],
      targets: [target],
      alerts: [alertOf(inNode, '2026-10-01T00:00:00Z')],
      tags: { 'rancher/k3s': tags },
      k3s,
      images,
    });

    it('counts from the release’s publication, not the time the image says it was made', async () => {
      const { rows, fixes, asked } = await judge(
        world(
          ['v1.37.1-k3s1', 'v1.37.2-k3s1'],
          { 'v1.37.2+k3s1': release('2026-11-03T12:00:00Z') },
          { 'rancher/k3s:v1.37.2-k3s1': imageReport('2026-10-20T00:00:00Z') },
        ),
      );
      expect(asked).toEqual(['tags rancher/k3s', 'k3s v1.37.2+k3s1', 'image rancher/k3s:v1.37.2-k3s1']);
      expect(fixes[0]?.target).toEqual({ kind: 'k3s', release: 'v1.37.2+k3s1' });
      expect(rows[0]?.installable).toBe(at('2026-11-03T12:00:00Z'));
    });

    it('stays on the pin’s Kubernetes minor, and takes a later build of a release', async () => {
      const { rows, fixes, asked } = await judge(
        world(
          ['v1.37.1-k3s1', 'v1.37.1-k3s2', 'v1.37.2-rc1-k3s1', 'v1.38.0-k3s1'],
          { 'v1.37.1+k3s2': release('2026-11-05T00:00:00Z'), 'v1.38.0+k3s1': release('2026-11-06T00:00:00Z') },
          {
            'rancher/k3s:v1.37.1-k3s2': imageReport('2026-11-05T00:00:00Z'),
            'rancher/k3s:v1.38.0-k3s1': imageReport('2026-11-06T00:00:00Z'),
          },
        ),
      );
      expect(asked).toEqual(['tags rancher/k3s', 'k3s v1.37.1+k3s2', 'image rancher/k3s:v1.37.1-k3s2']);
      expect(fixes[0]?.target).toEqual({ kind: 'k3s', release: 'v1.37.1+k3s2' });
      expect(rows[0]?.installable).toBe(at('2026-11-05T00:00:00Z'));
    });

    it('passes over a tag with no release published, for the next below it', async () => {
      const { rows, fixes, asked, lines } = await judge(
        world(
          ['v1.37.1-k3s1', 'v1.37.2-k3s1', 'v1.37.3-k3s1'],
          { 'v1.37.2+k3s1': release('2026-11-03T12:00:00Z') },
          {
            'rancher/k3s:v1.37.2-k3s1': imageReport('2026-11-03T12:00:00Z'),
            'rancher/k3s:v1.37.3-k3s1': imageReport('2026-11-09T00:00:00Z'),
          },
        ),
      );
      expect(asked).toEqual([
        'tags rancher/k3s',
        'k3s v1.37.3+k3s1',
        'k3s v1.37.2+k3s1',
        'image rancher/k3s:v1.37.2-k3s1',
      ]);
      expect(fixes[0]?.target).toEqual({ kind: 'k3s', release: 'v1.37.2+k3s1' });
      expect(rows[0]?.installable).toBe(at('2026-11-03T12:00:00Z'));
      expect(lines.join('\n')).toContain('k3s v1.37.3+k3s1 has a node image and no published, stable release');
    });
  });

  it('keeps the fix the last run gave when the newest image cannot be pulled, and judges every other result', async () => {
    const other = npm();
    const world = { findings: [finding, other], tags, published: { 'example-a@1.0.1': '2025-01-01T00:00:00Z' } };
    const first = await judge({
      ...world,
      alerts,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
    });
    expect(first.fixes[0]?.day).toBe(NOW);
    expect(first.looked.unanswered).toEqual({ sources: 0, results: 0 });
    // The next day the registry does not serve the newest image: that fix stands, with its day and its deadline.
    const second = await judge({ ...world, state: first.kept(), images: {} }, NOW + DAY);
    expect(second.fixes).toEqual(first.fixes);
    expect(second.rows.map((row) => row.due)).toEqual(first.rows.map((row) => row.due));
    expect(second.looked.unanswered).toEqual({ sources: 1, results: 1 });
    // One warning for the source, which names the image and never a package or an advisory.
    const warnings = second.lines.filter((line) => line.startsWith('::warning::'));
    expect(warnings).toEqual([
      '::warning::The image node:24.23.0-trixie-slim could not be read (node:24.23.0-trixie-slim: no such image): 1 result keeps the fix the last run gave, and one with none has none today.',
    ]);
    expect(warnings.join('\n')).not.toMatch(/libexample|CVE-/);
    // Everything was judged and is kept, and the run does not pass: it ends failed on the source, by its name.
    expect(first.missed).toEqual([]);
    expect(second.ends().code).toBe(1);
    expect(second.ends().lines.at(-1)).toBe(
      '::error::Source not read: The image node:24.23.0-trixie-slim (node:24.23.0-trixie-slim: no such image): 1 result was judged without it, and keeps the fix the last run gave.',
    );
  });

  it('fails the day a new high or critical could not be dated, which no later day would fail as new', async () => {
    const fresh = os({ severity: 'CRITICAL' });
    // Day 1: first seen, and the registry gives no newest image: no fix, so the deadlines fail nothing.
    const first = await judge({ findings: [fresh], tags, images: {} });
    expect(first.rows[0]).toMatchObject({ firstSeenToday: true, bucket: 'none' });
    expect(first.verdict.passes).toBe(true);
    expect(first.ends().code).toBe(1);
    expect(first.ends().lines.at(-1)).toBe(
      '::error::Source not read: The image node:24.23.0-trixie-slim (node:24.23.0-trixie-slim: no such image): 1 result was judged without it, and keeps the fix the last run gave.',
    );
    // Day 2: the registry answers, and the finding is no longer new: day 1's red was the one day it could fail as new.
    const second = await judge(
      {
        findings: [fresh],
        tags,
        images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
        state: first.kept(),
      },
      NOW + DAY,
    );
    expect(second.rows[0]?.firstSeenToday).toBe(false);
    expect(second.verdict.fresh).toBe(0);
    expect(second.missed).toEqual([]);
  });

  it('gives a finding new today no fix when its source cannot be read, so it fails nothing that day, and counts it', async () => {
    const fresh = os({ severity: 'CRITICAL' });
    const failing = { findings: [fresh], images: {} };
    // The tags are read and the newest image is not; then neither: each is one source, named once.
    const pulled = await judge({ ...failing, tags });
    expect(pulled.rows[0]).toMatchObject({ firstSeenToday: true, bucket: 'none' });
    expect(pulled.verdict.passes).toBe(true);
    expect(pulled.verdict.waiting).toBe(1);
    expect(pulled.looked.unanswered).toEqual({ sources: 1, results: 1 });
    const { sources } = sourcesOf({ ...failing, tags });
    const handoff: Handoff = {
      repository: REPOSITORY,
      started: new Date(NOW - 600_000).toISOString(),
      cache: '/nowhere',
      findings: [fresh, os({ advisory: 'CVE-2099-20003' }), npm()],
      excepted: [],
      targets: [LOCKFILE, IMAGE],
    };
    const lines: string[] = [];
    const unlisted = {
      ...sources,
      tags: async () => Promise.reject(new Error('TOOMANYREQUESTS')),
      published: async () => Promise.reject(new Error("npm's registry answered 503")),
    };
    const judged = await assess(handoff, unlisted, NOW, (line) => lines.push(line));
    expect(judged.fixes).toEqual([undefined, undefined, undefined]);
    expect(judged.looked.unanswered).toEqual({ sources: 2, results: 3 });
    expect([...judged.missed].sort((a, b) => a.source.localeCompare(b.source))).toEqual([
      { source: "npm's registry", why: "npm's registry answered 503", results: 1 },
      { source: 'The tags of node', why: 'TOOMANYREQUESTS', results: 2 },
    ]);
    expect(
      ending({ passes: true, lines: [], missed: [{ source: "npm's registry", why: 'answered 503', results: 2 }] }),
    ).toEqual({
      lines: [
        "::error::Source not read: npm's registry (answered 503): 2 results were judged without it, and keep the fix the last run gave.",
      ],
      code: 1,
    });
    expect(lines.filter((line) => line.startsWith('::warning::')).sort()).toEqual([
      '::warning::The tags of node could not be read (TOOMANYREQUESTS): 2 results keep the fix the last run gave, and one with none has none today.',
      "::warning::npm's registry could not be read (npm's registry answered 503): 1 result keeps the fix the last run gave, and one with none has none today.",
    ]);
  });

  it('still fails the read on anything that is not a source’s answer', async () => {
    const { sources } = sourcesOf({ findings: [finding], alerts, tags });
    const handoff: Handoff = {
      repository: REPOSITORY,
      started: 'not a time',
      cache: '/nowhere',
      findings: [finding],
      excepted: [],
      targets: [IMAGE],
    };
    await expect(assess(handoff, sources, NOW)).rejects.toThrow(/gave no time it started/);
    const noAlerts = { ...sources, alerts: async () => Promise.reject(new Error('code scanning answered 503')) };
    await expect(assess({ ...handoff, started: new Date(NOW).toISOString() }, noAlerts, NOW)).rejects.toThrow(
      /code scanning answered 503/,
    );
  });
});

describe('an image’s fix, while the scan has known its digest less than a day', () => {
  const finding = os({ severity: 'CRITICAL' });
  const NEWEST = 'node:24.23.0-trixie-slim';
  const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
  /** A day's wait from the scan's first sight, as the policy gives it: less its slack. */
  const WAIT = DAY - policy.WAITS.slackHours * 3_600_000;
  const serving = (letter: string, state?: State): World => ({
    findings: [finding],
    ...(state ? { state } : { alerts: [alertOf(finding, '2026-10-01T00:00:00Z')] }),
    tags: { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] },
    // Its publisher says it was made long ago.
    images: { [NEWEST]: imageReport('2026-09-01T00:00:00Z') },
    digests: { [NEWEST]: digest(letter) },
    policy,
  });

  it('is no fix the day it is first seen, with a state or none, and one the next day, its deadline counted from then', async () => {
    const first = await judge(serving('c'));
    expect(first.fixes).toEqual([undefined]);
    expect(first.rows[0]).toMatchObject({ installable: NOW + WAIT, bucket: 'none' });
    // It is held for its wait, by its target and when that comes due; and for nothing once it lists.
    const target = { kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('c') };
    expect(first.held).toEqual([{ why: 'content', to: target, until: NOW + WAIT }]);
    expect(waiting(first.judged, first.held).map(publicWaiting)).toEqual([
      expect.objectContaining({
        name: 'node',
        why: 'content',
        to: `image 24.23.0-trixie-slim@${digest('c')}`,
        until: new Date(NOW + WAIT).toISOString().replace('.000Z', 'Z'),
      }),
    ]);
    expect((await judge(serving('c', first.kept()), NOW + DAY)).held).toEqual([undefined]);
    // A Critical first seen long ago with its fix a day off fails nothing: no move could be made today.
    expect(first.verdict.passes).toBe(true);
    expect(moves(first.judged, { repository: REPOSITORY, app: false, now: NOW })).toEqual([]);
    const next = await judge(serving('c', first.kept()), NOW + DAY);
    expect(next.fixes).toEqual([
      { target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('c') }, day: NOW + WAIT },
    ]);
    // Two days for a Critical, from the day the fix could first be installed.
    expect(next.rows[0]).toMatchObject({ installable: NOW + WAIT, due: NOW + WAIT + 2 * DAY, bucket: 'week' });
    // With the state lost the day after, the wait starts again, and the alert has nothing to keep.
    const lost = await judge(
      { ...serving('c'), alerts: [alertOf(first.judged[0]?.finding as Finding, '2026-10-01T00:00:00Z')] },
      NOW + DAY,
    );
    expect(lost.fixes).toEqual([undefined]);
  });

  it('is the newest digest that has waited where the tag is pushed again, and never the one pushed today', async () => {
    const day0 = await judge(serving('c'));
    const day1 = await judge(serving('d', day0.kept()), NOW + DAY);
    // The digest of the day before stands in: there is a move, and nothing is held.
    expect(day1.held).toEqual([undefined]);
    expect(day1.fixes[0]).toEqual({
      target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('c') },
      day: NOW + WAIT,
    });
    // Rebuilt every day, it is fixed every day by the digest of the day before, and its day never moves.
    const day2 = await judge(serving('e', day1.kept()), NOW + 2 * DAY);
    expect(day2.fixes[0]).toEqual({
      target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('d') },
      day: NOW + WAIT,
    });
    // Its move names that digest.
    const [move] = moves(day2.judged, { repository: REPOSITORY, app: false, now: NOW + 2 * DAY });
    expect(move?.to).toEqual({ kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('d') });
  });

  it('takes no target from the state’s sightings that its registry no longer lists: this run’s own waits its day', async () => {
    const day0 = await judge(serving('c'));
    // A later release is the newest the next day, first seen then; the one that has waited is still listed, or pulled.
    const later = (tags: string[]): World => ({
      ...serving('d', day0.kept()),
      tags: { node: ['24.22.1-trixie-slim', ...tags, '24.23.1-trixie-slim'] },
      images: { 'node:24.23.1-trixie-slim': imageReport('2026-09-02T00:00:00Z') },
      digests: { 'node:24.23.1-trixie-slim': digest('d') },
    });
    const listed = await judge(later(['24.23.0-trixie-slim']), NOW + DAY);
    expect(listed.fixes[0]?.target).toEqual({ kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('c') });
    const pulled = await judge(later([]), NOW + DAY);
    expect(pulled.fixes).toEqual([undefined]);
    expect(pulled.rows[0]).toMatchObject({ installable: NOW + DAY + WAIT, bucket: 'none' });
    expect(pulled.lines.join('\n')).toContain(`${NEWEST} is no longer listed by its registry`);
    expect(moves(pulled.judged, { repository: REPOSITORY, app: false, now: NOW + DAY })).toEqual([]);
    // Its own target comes due the day after, as if nothing had stood in.
    const due = await judge({ ...later([]), state: pulled.kept() }, NOW + 2 * DAY);
    expect(due.fixes[0]?.target).toEqual({ kind: 'image', tag: '24.23.1-trixie-slim', digest: digest('d') });
  });

  it('is a fix the next day though that day’s scan starts a few minutes earlier than the first did', async () => {
    const first = await judge(serving('c'));
    // GitHub starts the daily scan minutes either side of its time: 23 hours 58 minutes is the day waited.
    const early = await judge(serving('c', first.kept()), NOW + DAY - 2 * 60_000);
    expect(early.fixes[0]?.target).toEqual({ kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('c') });
    // A scan run by hand that afternoon is no next day.
    const sameDay = await judge(serving('c', first.kept()), NOW + 8 * 3_600_000);
    expect(sameDay.fixes).toEqual([undefined]);
    // With no slack in the policy, a day is 24 hours to the millisecond.
    const exact = { ...policy, WAITS: { ...policy.WAITS, slackHours: 0 } };
    const strict = await judge({ ...serving('c'), policy: exact });
    const strictNext = await judge({ ...serving('c', strict.kept()), policy: exact }, NOW + DAY - 2 * 60_000);
    expect(strictNext.fixes).toEqual([undefined]);
  });

  it('takes none whose digest its registry no longer serves, though its tag is listed, and keeps one it does not answer for', async () => {
    const day0 = await judge(serving('c'));
    // The tag is pushed again the next day: the digest that has waited stands in while the registry has it.
    const again = (over: Partial<World>): World => ({ ...serving('d', day0.kept()), ...over });
    const stands = await judge(again({}), NOW + DAY);
    expect(stands.fixes[0]?.target).toEqual({ kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('c') });
    expect(stands.asked).toContain(`digest node@${digest('c')}`);
    // Gone: the pin step would refuse the move every day, so it is no target, and today's waits its day.
    const gone = await judge(again({ gone: [digest('c')] }), NOW + DAY);
    expect(gone.fixes).toEqual([undefined]);
    // A day less the policy's slack for a scan that starts a little early.
    expect(gone.rows[0]).toMatchObject({ installable: NOW + 2 * DAY - 2 * 3_600_000, bucket: 'none' });
    expect(gone.lines.join('\n')).toContain(`node@${digest('c')} is no longer served by its registry`);
    expect(moves(gone.judged, { repository: REPOSITORY, app: false, now: NOW + DAY })).toEqual([]);
    // Forgotten in the state it keeps, and today's comes due the day after.
    expect(JSON.stringify(gone.kept().findings.map((each) => each.waits))).not.toContain(digest('c'));
    const due = await judge({ ...again({ gone: [digest('c')] }), state: gone.kept() }, NOW + 2 * DAY);
    expect(due.fixes[0]?.target).toEqual({ kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('d') });
    // Unanswered is not gone: the stand-in stays, and the log says the registry was not read.
    const silent = await judge(again({ silent: [digest('c')] }), NOW + DAY);
    expect(silent.fixes[0]?.target).toEqual({ kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('c') });
    expect(silent.lines.join('\n')).toContain(`The digest of node@${digest('c')} could not be read`);
  });

  it('drops a fix the last state kept once its digest is gone, when this run’s own target still waits its day', async () => {
    // The state lists the fix at one digest; the tag is pushed again, so today's own target waits and the state's is
    // what would be listed: only while its registry still serves it.
    const day0 = await judge(serving('c'));
    const day1 = await judge(serving('c', day0.kept()), NOW + DAY);
    expect(day1.fixes[0]?.target).toMatchObject({ digest: digest('c') });
    // Two days on the state has no waiting record of it left to stand in: the fix itself is all that names it.
    const state = { ...day1.kept() };
    state.findings = state.findings.map((each) => ({ ...each, waits: [] }));
    const kept = await judge(serving('d', state), NOW + 2 * DAY);
    expect(kept.fixes[0]?.target).toMatchObject({ digest: digest('c') });
    const gone = await judge({ ...serving('d', state), gone: [digest('c')] }, NOW + 2 * DAY);
    expect(gone.fixes).toEqual([undefined]);
    expect(gone.lines.join('\n')).toContain(`node@${digest('c')} is no longer served by its registry`);
    const silent = await judge({ ...serving('d', state), silent: [digest('c')] }, NOW + 2 * DAY);
    expect(silent.fixes[0]?.target).toMatchObject({ digest: digest('c') });
  });

  it('keeps the fix a state from before the wait lists, and moves it to a new digest only once that has waited', async () => {
    const listed = await judge({ ...serving('c'), policy: UNWAITED });
    expect(listed.fixes[0]?.target).toMatchObject({ digest: digest('c') });
    // The first run that waits: the state's fix stands, though it has no day for the digest.
    const kept = await judge(serving('c', listed.kept()), NOW + DAY);
    expect(kept.fixes[0]).toEqual(listed.fixes[0]);
    const pushed = await judge(serving('d', kept.kept()), NOW + 1.5 * DAY);
    expect(pushed.fixes[0]).toEqual(listed.fixes[0]);
    const waited = await judge(serving('d', pushed.kept()), NOW + 2.5 * DAY);
    expect(waited.fixes[0]).toEqual({
      ...listed.fixes[0],
      target: { ...listed.fixes[0]?.target, digest: digest('d') },
    });
  });
});

describe('the clock', () => {
  it('excepts an excepted finding from any deadline, and it fails nothing', async () => {
    const finding = npm({ severity: 'CRITICAL' });
    const { rows, verdict: v } = await judge({
      findings: [finding],
      excepted: [finding],
      published: { 'example-a@1.0.1': '2025-01-01T00:00:00Z' },
      alerts: [alertOf(finding, '2026-01-01T00:00:00Z', { state: 'dismissed' })],
    });
    expect(rows[0]?.excepted).toBe(true);
    expect(rows[0]?.due).toBeUndefined();
    expect(v.passes).toBe(true);
    expect(v.lines[0]).toContain('0 open results, 1 excepted');
  });

  it('returns an expired exception’s finding with the deadline it always had', async () => {
    const finding = npm({ severity: 'HIGH' });
    // Excepted from 1 October to 1 November: its alert dismissed, then reopened when the exception lapsed.
    const { rows, verdict: v } = await judge({
      findings: [finding],
      published: { 'example-a@1.0.1': '2025-01-01T00:00:00Z' },
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z', { updated_at: '2026-11-02T04:30:00Z' })],
    });
    expect(rows[0]?.due).toBe(at('2026-10-08T00:00:00Z'));
    expect(rows[0]?.bucket).toBe('overdue');
    expect(v.passes).toBe(false);
  });

  it('keeps a renamed item’s clock, and starts its own for the same package in another item that is no rename', async () => {
    const moved = npm({
      item: 'lockfile apps/new/pnpm-lock.yaml',
      label: 'apps/new/pnpm-lock.yaml',
      file: 'apps/new/pnpm-lock.yaml',
    });
    const old = npm({
      item: 'lockfile apps/old/pnpm-lock.yaml',
      label: 'apps/old/pnpm-lock.yaml',
      file: 'apps/old/pnpm-lock.yaml',
    });
    const other = npm({
      item: 'lockfile apps/other/pnpm-lock.yaml',
      label: 'apps/other/pnpm-lock.yaml',
      file: 'apps/other/pnpm-lock.yaml',
    });
    const target = (file: string): ReadTarget => ({ key: `lockfile ${file}`, kind: 'lockfile', file, label: file });
    const { rows } = await judge({
      findings: [moved, other],
      targets: [target('apps/new/pnpm-lock.yaml'), target('apps/other/pnpm-lock.yaml')],
      published: { 'example-a@1.0.1': '2025-01-01T00:00:00Z' },
      alerts: [
        // The old item's alert, closed by today's upload; the new item's, made by it.
        alertOf(old, '2026-10-01T00:00:00Z', {
          state: 'fixed',
          fixed_at: '2026-11-10T04:25:00Z',
          updated_at: '2026-11-10T04:25:00Z',
        }),
        alertOf(moved, '2026-11-10T04:25:00Z'),
        // The other item was on the list before, with an alert of its own: its new finding is its own.
        alertOf(npm({ ...other, package: 'example-z', advisory: 'CVE-2099-20009' }), '2026-09-01T00:00:00Z'),
        alertOf(other, '2026-11-10T04:25:00Z'),
      ],
    });
    expect(rows[0]?.seen).toBe(at('2026-10-01T00:00:00Z'));
    expect(rows[0]?.firstSeenToday).toBe(false);
    expect(rows[1]?.firstSeenToday).toBe(true);
    expect(rows[1]?.seen).toBe(at('2026-11-10T04:25:00Z'));
  });

  it('takes no clock from a gone image of another repository: that is another item, not a rename', async () => {
    const gone = os({ item: 'Dockerfile old', label: `example/old:1@sha256:${'e'.repeat(64)}`, file: 'Dockerfile' });
    const added = os();
    const { rows } = await judge({
      findings: [added],
      targets: [IMAGE],
      alerts: [
        alertOf(gone, '2026-09-01T00:00:00Z', { state: 'fixed', updated_at: '2026-11-10T04:25:00Z' }),
        alertOf(added, '2026-11-10T04:25:00Z'),
      ],
      tags: { node: ['24.22.1-trixie-slim'] },
      images: { 'node:24.22.1-trixie-slim': imageReport('2026-11-01T00:00:00Z', [added]) },
    });
    expect(rows[0]?.firstSeenToday).toBe(true);
  });

  describe('across a re-pin', () => {
    // Code scanning split each result of the item at 20:04:50 on the 9th: it closed the old alert and opened another.
    const REPIN = '2026-11-09T20:04:50Z';
    const before = os({ label: `node:24.22.1-trixie-slim@sha256:${'a'.repeat(64)}` });
    const after = os();
    const world = (findings: Finding[], alerts: Alert[]) => ({
      findings,
      targets: [IMAGE],
      alerts,
      tags: { node: ['24.22.1-trixie-slim'] },
      images: { 'node:24.22.1-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
    });

    it('keeps the first clock of a finding the new pin still has, and does not count it new', async () => {
      const { rows, verdict: v } = await judge(
        world(
          [after],
          [alertOf(before, '2026-11-01T00:00:00Z', { state: 'fixed', fixed_at: REPIN }), alertOf(after, REPIN)],
        ),
      );
      expect(rows[0]?.seen).toBe(at('2026-11-01T00:00:00Z'));
      expect(rows[0]?.firstSeenToday).toBe(false);
      expect(v.fresh).toBe(0);
    });

    it('carries the clock back across several re-pins, and counts a finding first seen today new once', async () => {
      const middle = os({ label: `node:24.22.1-trixie-slim@sha256:${'c'.repeat(64)}` });
      const added = os({ package: 'libnew', advisory: 'CVE-2099-20030' });
      const { rows, verdict: v } = await judge(
        world(
          [after, added],
          [
            alertOf(before, '2026-10-01T00:00:00Z', { state: 'fixed', fixed_at: '2026-10-20T08:00:00Z' }),
            alertOf(middle, '2026-10-20T08:00:00Z', { state: 'fixed', fixed_at: REPIN }),
            alertOf(after, REPIN),
            alertOf(added, '2026-11-10T04:25:00Z'),
          ],
        ),
      );
      expect(rows[0]?.seen).toBe(at('2026-10-01T00:00:00Z'));
      expect(rows[1]?.firstSeenToday).toBe(true);
      expect(v.fresh).toBe(1);
    });

    it('carries the day across an alert closed a minute after the next was made, as one upload’s categories do', async () => {
      const { rows } = await judge(
        world(
          [after],
          [
            alertOf(before, '2026-11-01T00:00:00Z', { state: 'fixed', fixed_at: '2026-11-09T20:05:51Z' }),
            alertOf(after, REPIN),
          ],
        ),
      );
      expect(rows[0]?.seen).toBe(at('2026-11-01T00:00:00Z'));
    });

    it('carries the day within ten minutes either side of the next one’s making, and no further', async () => {
      const at10 = (fixed: string) =>
        judge(
          world(
            [after],
            [alertOf(before, '2026-11-01T00:00:00Z', { state: 'fixed', fixed_at: fixed }), alertOf(after, REPIN)],
          ),
        );
      // Nine minutes before, and ten after: one upload's categories.
      expect((await at10('2026-11-09T19:55:50Z')).rows[0]?.seen).toBe(at('2026-11-01T00:00:00Z'));
      expect((await at10('2026-11-09T20:14:50Z')).rows[0]?.seen).toBe(at('2026-11-01T00:00:00Z'));
      // Eleven minutes either way: another upload.
      expect((await at10('2026-11-09T19:53:50Z')).rows[0]?.seen).toBe(at(REPIN));
      expect((await at10('2026-11-09T20:15:51Z')).rows[0]?.seen).toBe(at(REPIN));
    });

    it('takes no day from an alert closed an hour from the next one’s making: two uploads, not one', async () => {
      const { rows } = await judge(
        world(
          [after],
          [
            alertOf(before, '2026-11-01T00:00:00Z', { state: 'fixed', fixed_at: '2026-11-09T21:04:50Z' }),
            alertOf(after, REPIN),
          ],
        ),
      );
      expect(rows[0]?.seen).toBe(at(REPIN));
    });

    it('starts a new clock for a finding that was really fixed and came back', async () => {
      const { rows } = await judge(
        world(
          [after],
          [
            alertOf(before, '2026-09-01T00:00:00Z', { state: 'fixed', fixed_at: '2026-09-10T04:30:00Z' }),
            alertOf(after, '2026-11-08T04:30:00Z'),
          ],
        ),
      );
      expect(rows[0]?.seen).toBe(at('2026-11-08T04:30:00Z'));
    });

    it('closes a finding the new pin really fixed: it has no row and fails nothing', async () => {
      const { rows, verdict: v } = await judge(
        world([], [alertOf(before, '2026-11-01T00:00:00Z', { state: 'fixed', fixed_at: REPIN })]),
      );
      expect(rows).toEqual([]);
      expect(v.passes).toBe(true);
    });
  });

  it('matches an alert whose pin has moved since, by its item, package and advisory, never its line or version', async () => {
    const finding = npm({ line: 400, installed: '1.0.0' });
    const before = npm({ line: 120, installed: '0.9.0' });
    const { rows } = await judge({ findings: [finding], alerts: [alertOf(before, '2026-10-01T00:00:00Z')] });
    expect(rows[0]?.seen).toBe(at('2026-10-01T00:00:00Z'));
  });
});

describe('the clock, from the state the last scan kept', () => {
  const published = { 'example-a@1.0.1': '2025-01-01T00:00:00Z' };
  const target = (file: string): ReadTarget => ({ key: `lockfile ${file}`, kind: 'lockfile', file, label: file });
  const lockfile = (file: string, over: Partial<Finding> = {}) =>
    npm({ item: `lockfile ${file}`, label: file, file, ...over });

  it('reads each day from the state, and never the alerts', async () => {
    const finding = npm();
    const first = await judge({ findings: [finding], published, alerts: [alertOf(finding, '2026-10-01T00:00:00Z')] });
    const next = await judge({ findings: [finding], published, state: first.kept() }, NOW + DAY);
    expect(next.rows[0]?.seen).toBe(at('2026-10-01T00:00:00Z'));
    expect(next.rows[0]?.due).toBe(first.rows[0]?.due);
    expect(next.lines).toContain('Each day read from the state run 1 kept: 1 findings.');
  });

  it('reads the alerts when there is no state, and says why: the finding keeps its day', async () => {
    const finding = npm();
    const { sources } = sourcesOf({
      findings: [finding],
      published,
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
    });
    const lines: string[] = [];
    const handoff: Handoff = {
      repository: REPOSITORY,
      started: new Date(NOW - 600_000).toISOString(),
      cache: '/nowhere',
      findings: [finding],
      excepted: [],
      targets: [LOCKFILE],
    };
    const lost = { ...sources, state: async () => ({ none: 'the state does not open with this key' }) };
    const { rows } = await assess(handoff, lost, NOW, (line) => lines.push(line));
    expect(rows[0]?.seen).toBe(at('2026-10-01T00:00:00Z'));
    expect(lines).toContain(
      'No state to read (the state does not open with this key): each day is read from the alerts.',
    );
  });

  it('judges a day the same from the state as from the alerts', async () => {
    const old = npm();
    const fresh = os({ severity: 'CRITICAL' });
    const none = npm({ package: 'example-n', advisory: 'CVE-2099-20007', fixed: undefined });
    const world = {
      findings: [old, fresh, none],
      published,
      tags: { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] },
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-08T00:00:00Z') },
    };
    const alerts = [
      alertOf(old, '2026-10-01T00:00:00Z'),
      alertOf(fresh, '2026-11-09T04:30:00Z'),
      alertOf(none, '2026-09-01T00:00:00Z'),
    ];
    const first = await judge({ ...world, alerts }, NOW);
    // The alerts as the first run's upload left them: each message ends with its fix.
    const uploaded = first.judged.map((each, i) => alertOf(each.finding, alerts[i]?.created_at ?? ''));
    const fromAlerts = await judge({ ...world, alerts: uploaded }, NOW + DAY);
    const fromState = await judge({ ...world, state: first.kept() }, NOW + DAY);
    expect(fromState.rows).toEqual(fromAlerts.rows);
    expect(fromState.fixes).toEqual(fromAlerts.fixes);
    expect(fromState.verdict).toEqual(fromAlerts.verdict);
  });

  it('first sees today a finding the state has not, and keeps that day on the day’s next run', async () => {
    const known = npm();
    const added = npm({ package: 'example-b', advisory: 'CVE-2099-20003' });
    const first = await judge({ findings: [known], published, alerts: [alertOf(known, '2026-10-01T00:00:00Z')] });
    const second = await judge({ findings: [known, added], published, state: first.kept() }, NOW + DAY);
    expect(second.rows[1]).toMatchObject({ seen: NOW + DAY, firstSeenToday: true });
    const third = await judge({ findings: [known, added], published, state: second.kept() }, NOW + DAY + 3_600_000);
    expect(third.rows[1]).toMatchObject({ seen: NOW + DAY, firstSeenToday: true });
    const fourth = await judge({ findings: [known, added], published, state: third.kept() }, NOW + 2 * DAY);
    expect(fourth.rows[1]).toMatchObject({ seen: NOW + DAY, firstSeenToday: false });
  });

  it('starts afresh a finding that was fixed and came back: the state holds only what the last run found', async () => {
    const finding = npm();
    const first = await judge({ findings: [finding], published, alerts: [alertOf(finding, '2026-10-01T00:00:00Z')] });
    const fixed = await judge({ findings: [], published, state: first.kept() }, NOW + DAY);
    const back = await judge({ findings: [finding], published, state: fixed.kept() }, NOW + 2 * DAY);
    expect(back.rows[0]).toMatchObject({ seen: NOW + 2 * DAY, firstSeenToday: true });
  });

  it('keeps a renamed item’s clock, on the day of the rename and every day after', async () => {
    const old = lockfile('apps/old/pnpm-lock.yaml');
    const moved = lockfile('apps/new/pnpm-lock.yaml');
    const first = await judge({
      findings: [old],
      targets: [target('apps/old/pnpm-lock.yaml')],
      published,
      alerts: [alertOf(old, '2026-10-01T00:00:00Z')],
    });
    const renamed = { findings: [moved], targets: [target('apps/new/pnpm-lock.yaml')], published };
    const second = await judge({ ...renamed, state: first.kept() }, NOW + DAY);
    expect(second.rows[0]).toMatchObject({ seen: at('2026-10-01T00:00:00Z'), firstSeenToday: false });
    const third = await judge({ ...renamed, state: second.kept() }, NOW + 2 * DAY);
    expect(third.rows[0]).toMatchObject({ seen: at('2026-10-01T00:00:00Z'), firstSeenToday: false });
  });

  it('starts its own clock for the same package in an item that was on the list before: no rename', async () => {
    const old = lockfile('apps/old/pnpm-lock.yaml');
    const other = lockfile('apps/other/pnpm-lock.yaml');
    const others = lockfile('apps/other/pnpm-lock.yaml', { package: 'example-z', advisory: 'CVE-2099-20009' });
    const first = await judge({
      findings: [old, others],
      targets: [target('apps/old/pnpm-lock.yaml'), target('apps/other/pnpm-lock.yaml')],
      published,
      alerts: [alertOf(old, '2026-10-01T00:00:00Z'), alertOf(others, '2026-09-01T00:00:00Z')],
    });
    const second = await judge(
      { findings: [other, others], targets: [target('apps/other/pnpm-lock.yaml')], published, state: first.kept() },
      NOW + DAY,
    );
    expect(second.rows[0]).toMatchObject({ seen: NOW + DAY, firstSeenToday: true });
  });

  it('keeps the fix the state has when this run finds none, and never moves its day forward', async () => {
    const finding = os();
    const tags = { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] };
    const first = await judge({
      findings: [finding],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-03T00:00:00Z') },
    });
    expect(first.fixes[0]?.day).toBe(NOW);
    // The newest has the finding again: the fix once installable stands, with its day.
    const second = await judge(
      {
        findings: [finding],
        state: first.kept(),
        tags,
        images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-09T00:00:00Z', [finding]) },
      },
      NOW + DAY,
    );
    expect(second.fixes[0]).toEqual(first.fixes[0]);
    expect(second.rows[0]?.due).toBe(first.rows[0]?.due);
  });

  it('gives two results of one place the earlier day, and the later its own once the earlier is fixed, as the alerts do', async () => {
    // One package and advisory in one item, read by Trivy as two types: two results, two alerts, one place.
    const older = npm();
    const younger = npm({ type: 'node-pkg' });
    const first = await judge({ findings: [older], published, alerts: [alertOf(older, '2026-10-01T00:00:00Z')] });
    const both = await judge({ findings: [older, younger], published, state: first.kept() }, NOW + DAY);
    expect(both.rows.map((row) => row.seen)).toEqual([at('2026-10-01T00:00:00Z'), at('2026-10-01T00:00:00Z')]);
    expect(both.rows[1]?.own).toBe(NOW + DAY);
    const after = await judge({ findings: [older, younger], published, state: both.kept() }, NOW + 2 * DAY);
    expect(after.rows.map((row) => row.seen)).toEqual([at('2026-10-01T00:00:00Z'), at('2026-10-01T00:00:00Z')]);
    // The run that first finds the older one gone still has its day for the place, as its alert is open until
    // that run's upload closes it; the run after has the younger's own.
    const fixed = await judge({ findings: [younger], published, state: after.kept() }, NOW + 3 * DAY);
    expect(fixed.rows[0]).toMatchObject({ seen: at('2026-10-01T00:00:00Z'), own: NOW + DAY });
    const alone = await judge({ findings: [younger], published, state: fixed.kept() }, NOW + 4 * DAY);
    expect(alone.rows[0]).toMatchObject({ seen: NOW + DAY, firstSeenToday: false });
    const fromAlerts = await judge(
      { findings: [younger], published, alerts: [alertOf(younger, new Date(NOW + DAY).toISOString())] },
      NOW + 4 * DAY,
    );
    expect(alone.rows[0]?.due).toBe(fromAlerts.rows[0]?.due);
  });

  it('keeps each finding’s place in its move, and none for one excepted or with no fix', () => {
    const fix = { target: { kind: 'version', versions: ['1.0.1'] } as Target, day: at('2026-11-03T00:00:00Z') };
    const row = (finding: Finding) => ({
      finding,
      severity: finding.severity,
      excepted: false,
      seen: at('2026-10-01T00:00:00Z'),
      firstSeenToday: false,
      bucket: 'none' as const,
    });
    const findings = [
      npm({ fix, move: { index: 2, run: '1' } }),
      npm({ package: 'example-b', fix }),
      npm({ package: 'example-c', fixed: undefined }),
    ];
    expect(stateOf(REPOSITORY, '1', findings.map(row), findings).findings).toEqual([
      {
        advisory: 'CVE-2099-20001',
        package: 'example-a',
        installed: '1.0.0',
        file: 'pnpm-lock.yaml',
        line: 120,
        repository: 'pnpm-lock.yaml',
        type: 'pnpm',
        severity: 'HIGH',
        fixed: '1.0.1',
        seen: '2026-10-01T00:00:00Z',
        fix: { target: 'version 1.0.1', day: '2026-11-03T00:00:00Z' },
        move: 2,
        item: 'lockfile pnpm-lock.yaml',
        listed: 'pnpm-lock.yaml',
        label: 'pnpm-lock.yaml',
      },
      expect.objectContaining({ package: 'example-b', fix: { target: 'version 1.0.1', day: '2026-11-03T00:00:00Z' } }),
      expect.not.objectContaining({ fix: expect.anything() }),
    ]);
  });
});

describe('the run', () => {
  const published = { 'example-a@1.0.1': '2025-01-01T00:00:00Z' };

  it('fails on a new high or critical with a fix to install, and counts one with none, failing nothing', async () => {
    const fixable = npm({ severity: 'HIGH' });
    const today = '2026-11-10T04:25:00Z';
    const withFix = await judge({ findings: [fixable], published, alerts: [alertOf(fixable, today)] });
    expect(withFix.verdict.fresh).toBe(1);
    expect(withFix.verdict.passes).toBe(false);
    const none = npm({ severity: 'CRITICAL', package: 'example-b', fixed: undefined });
    const without = await judge({ findings: [none], alerts: [alertOf(none, today)] });
    expect(without.verdict.fresh).toBe(0);
    expect(without.verdict.waiting).toBe(1);
    expect(without.verdict.passes).toBe(true);
    expect(without.verdict.lines[2]).toBe(
      'New high or critical (first seen today, or its fix out of its wait today): 0 with a fix to install, 1 with none yet, which fail nothing.',
    );
    // A fix still inside pnpm's wait is none yet: nothing to move today.
    const waitingFix = npm({ severity: 'HIGH', package: 'example-c' });
    const inside = await judge({
      findings: [waitingFix],
      published: { 'example-c@1.0.1': '2026-11-10T00:00:00Z' },
      alerts: [alertOf(waitingFix, today)],
    });
    expect(inside.verdict.passes).toBe(true);
    const medium = npm({ severity: 'MEDIUM', fixed: undefined });
    expect((await judge({ findings: [medium], alerts: [] })).verdict.passes).toBe(true);
  });

  it('fails on one due within a day', async () => {
    const finding = npm({ severity: 'CRITICAL' });
    const { verdict: v } = await judge({
      findings: [finding],
      published,
      alerts: [alertOf(finding, '2026-11-08T12:00:00Z')],
    });
    expect(v.byBucket.day).toBe(1);
    expect(v.passes).toBe(false);
  });

  it('fails on one past its deadline', async () => {
    const finding = npm({ severity: 'LOW' });
    const { verdict: v } = await judge({
      findings: [finding],
      published,
      alerts: [alertOf(finding, '2026-08-01T00:00:00Z')],
    });
    expect(v.byBucket.overdue).toBe(1);
    expect(v.passes).toBe(false);
  });

  it('passes on findings due later, and a proving run on any of them, giving counts alone', async () => {
    const later = npm({ severity: 'MEDIUM' });
    const late = npm({ severity: 'LOW', package: 'example-b' });
    const world = {
      findings: [later, late],
      published: { ...published, 'example-b@1.0.1': '2025-01-01T00:00:00Z' },
      alerts: [alertOf(later, '2026-11-01T00:00:00Z'), alertOf(late, '2026-01-01T00:00:00Z')],
    };
    const { rows } = await judge({ ...world, findings: [later] });
    expect(verdict(rows).passes).toBe(true);
    const both = await judge(world);
    const proving = verdict(both.rows, true);
    expect(proving.passes).toBe(true);
    expect(proving.lines.join('\n')).toContain('a proving run fails on none');
    expect(proving.lines.join('\n')).not.toMatch(/example-|CVE-/);
    expect(proving.lines[1]).toBe(
      'By deadline: overdue 1, due within a day 0, within a week 0, later 1, no fix 0; 0 of those with no fix have one inside its wait.',
    );
  });
});

describe('what the scan starts', () => {
  const DIGEST = `sha256:${'d'.repeat(64)}`;

  /** A directory first on PATH with a crane and a yq of the test's own, each writing down what it was started with. */
  function started<T>(body: (dir: string, envOf: (tool: string) => Record<string, string>) => Promise<T>) {
    const dir = mkdtempSync(join(tmpdir(), 'deadlines-tools-'));
    const tool = (name: string, answer: string) => {
      writeFileSync(join(dir, name), `#!/bin/sh\nenv > '${join(dir, `${name}.env`)}'\necho '${answer}'\n`);
      chmodSync(join(dir, name), 0o755);
    };
    tool('crane', DIGEST);
    tool('yq', '[{"version":"1.2.3","created":"2026-01-01T00:00:00Z"}]');
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    vi.stubEnv('HOME', dir);
    vi.stubEnv('GH_TOKEN', 'the-job-token');
    vi.stubEnv('DOCKER_AUTH_CONFIG', '{"auths":{"ghcr.io":{"auth":"a-login"}}}');
    const envOf = (name: string) =>
      Object.fromEntries(
        readFileSync(join(dir, `${name}.env`), 'utf-8')
          .trim()
          .split('\n')
          .map((line) => line.split(/=(.*)/s).slice(0, 2)),
      ) as Record<string, string>;
    return body(dir, envOf).finally(() => {
      vi.unstubAllEnvs();
      rmSync(dir, { recursive: true, force: true });
    });
  }

  it('takes the job’s token out of the environment once read, so crane starts without it', async () => {
    await started(async (dir, envOf) => {
      const token = takeToken();
      expect(token).toBe('the-job-token');
      expect(process.env.GH_TOKEN).toBeUndefined();
      const sources = realSources({ cache: join(dir, 'cache') } as never, dir, 'trivy', dir, token);
      // With the job's login, as it lists a repository's tags.
      expect(await sources.tags('ghcr.io/o/r')).toEqual([DIGEST]);
      const listing = envOf('crane');
      expect(listing.PATH).toBe(process.env.PATH);
      expect(Object.keys(listing)).not.toContain('GH_TOKEN');
      expect(Object.values(listing)).not.toContain('the-job-token');
      // With no login at all, as it asks what a registry serves: a Docker config of its own, with nothing in it.
      expect(await sources.served?.('ghcr.io/o/r:1')).toBe(DIGEST);
      const anonymous = envOf('crane');
      expect(Object.keys(anonymous)).not.toContain('GH_TOKEN');
      expect(Object.keys(anonymous)).not.toContain('DOCKER_AUTH_CONFIG');
      expect(Object.values(anonymous)).not.toContain('the-job-token');
      expect(readFileSync(join(anonymous.DOCKER_CONFIG ?? '', 'config.json'), 'utf-8')).toBe('{}\n');
    });
  });

  it('starts yq with where it is found and the chart’s name, and nothing else', async () => {
    await started(async (dir, envOf) => {
      // The token still in the environment: yq is given none of it whatever is there.
      expect(await indexVersions(join(dir, 'index.yaml'), 'a-chart')).toEqual([
        { version: '1.2.3', created: '2026-01-01T00:00:00Z' },
      ]);
      const env = envOf('yq');
      // The shell that stands in for yq adds a few of its own.
      expect(
        Object.keys(env)
          .filter((name) => !['PWD', 'OLDPWD', 'SHLVL', '_'].includes(name))
          .sort(),
      ).toEqual(['CHART', 'PATH']);
      expect(env).toMatchObject({ CHART: 'a-chart', PATH: process.env.PATH });
    });
  });
});

describe('the parts', () => {
  it('reads the publisher’s rating from the advisory’s own source, and the repository’s wait from its workspace', () => {
    expect(publisherOf({ DataSource: { ID: 'ghsa' }, VendorSeverity: { ghsa: 4, nvd: 2 } })).toBe('CRITICAL');
    expect(publisherOf({ DataSource: { ID: 'debian' }, VendorSeverity: { nvd: 4, debian: 1 } })).toBe('LOW');
    expect(publisherOf({ DataSource: { ID: 'debian' }, VendorSeverity: { nvd: 4 } })).toBeUndefined();
    expect(publisherOf({ VendorSeverity: { nvd: 4 } })).toBeUndefined();
    expect(minimumReleaseAge('packages:\n  - apps/*\nminimumReleaseAge: 4320 # three days\n')).toBe(4320);
    expect(minimumReleaseAge('# pnpm already waits a day (minimumReleaseAge)\npackages: []\n')).toBeUndefined();
  });

  it('takes the first fixed version above what is installed', () => {
    expect(firstFixed('1.2.0', '1.2.5, 2.0.1, 1.3.0')).toBe('1.2.5');
    expect(firstFixed('2.0.0', '1.2.5, 2.0.1')).toBe('2.0.1');
    expect(firstFixed('1.0.0', undefined)).toBeUndefined();
  });

  it('never takes a pre-release for the first fixed version', () => {
    expect(firstFixed('1.4.0', '1.5.0-rc.1, 2.0.0')).toBe('2.0.0');
    expect(firstFixed('1.4.0', '1.5.0-rc.1, 1.5.0')).toBe('1.5.0');
    expect(firstFixed('1.4.0', '1.5.0-rc.1')).toBeUndefined();
    // A build is no pre-release.
    expect(firstFixed('1.4.0', '1.5.0+build.2')).toBe('1.5.0+build.2');
  });

  it('finds the newest tag on a line as ci-images.sh does', () => {
    const tags = [
      '24.21.0-alpine3.24',
      '24.22.2-alpine3.24',
      '24.9.0-alpine3.24',
      '25.0.0-alpine3.24',
      '24.22.3-trixie-slim',
    ];
    expect(newestOnLine('24.21.0-alpine3.24', tags)).toBe('24.22.2-alpine3.24');
    expect(newestOnLine('v1.64.1-noble', ['v1.64.1-noble', 'v1.65.0-noble', 'v2.0.0-noble', 'v1.66.0-jammy'])).toBe(
      'v1.65.0-noble',
    );
    expect(newestOnLine('nonroot', tags)).toBeUndefined();
  });

  it('follows a Dockerfile’s last stage back to the image it names', () => {
    const file = [
      'FROM node:24@sha256:aa AS node',
      'FROM mcr.microsoft.com/playwright:v1 AS browsers',
      'FROM browsers AS playwright',
      'FROM playwright AS runtime',
    ].join('\n');
    expect(runtimeStage(file)).toBe('mcr.microsoft.com/playwright:v1');
  });

  it('finds the Dockerfile of an image of ours by build.yml’s names', () => {
    const files = new Set([
      'apps/factory/Dockerfile',
      'apps/factory/Dockerfile.browser',
      'apps/runner/Dockerfile',
      'Dockerfile',
    ]);
    const exists = (path: string) => files.has(path);
    expect(dockerfileOf('ghcr.io/x/y/factory@sha256:aa', exists)).toBe('apps/factory/Dockerfile');
    expect(dockerfileOf('ghcr.io/x/y/factory-browser@sha256:aa', exists)).toBe('apps/factory/Dockerfile.browser');
    expect(dockerfileOf('ghcr.io/x/y/factory-runner@sha256:aa', exists)).toBe('apps/runner/Dockerfile');
    expect(dockerfileOf('ghcr.io/x/website/website@sha256:aa', exists)).toBe('Dockerfile');
  });

  it('asks npm for a package by its whole name, encoded', () => {
    expect(npmUrl('example-a')).toBe('https://registry.npmjs.org/example-a');
    expect(npmUrl('@types/node')).toBe('https://registry.npmjs.org/@types%2Fnode');
    expect(npmUrl('a/b/../c?d#e')).toBe('https://registry.npmjs.org/a%2Fb%2F..%2Fc%3Fd%23e');
  });

  it('lists the k3s releases after a pin on its Kubernetes minor, any build, oldest first', () => {
    const tags = [
      'v1.36.9-k3s1',
      'v1.37.1-k3s1',
      'v1.37.1-k3s2',
      'v1.37.10-k3s1',
      'v1.37.2-k3s1',
      'v1.37.3-rc1-k3s1',
      'v1.38.0-k3s1',
    ];
    expect(k3sLine('v1.37.1+k3s1', tags)).toEqual(['v1.37.1+k3s2', 'v1.37.2+k3s1', 'v1.37.10+k3s1']);
    expect(k3sLine('not a release', tags)).toEqual([]);
  });

  it('reads a k3s release from its list’s URL', () => {
    expect(k3sReleaseOf('https://github.com/k3s-io/k3s/releases/download/v1.37.1%2Bk3s1/k3s-images.txt')).toBe(
      'v1.37.1+k3s1',
    );
    expect(k3sReleaseOf('https://example.org/v1.37.1%2Bk3s1/k3s-images.txt')).toBeUndefined();
  });

  it('names a repository by its whole name, as crane reads it', () => {
    expect(registryName('node')).toBe('docker.io/library/node');
    expect(registryName('rancher/k3s')).toBe('docker.io/rancher/k3s');
    expect(registryName('ghcr.io/open-feature/flagd')).toBe('ghcr.io/open-feature/flagd');
  });
});

/**
 * What fixes each finding, as its message ends (fixes.ts), and the day that never moves forward: task 31's first pull
 * request (docs/PLAN/M07-ADMIN-AND-GUARDRAILS.md).
 */
describe('what fixes it', () => {
  const tags = { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] };
  const NEWEST = 'node:24.23.0-trixie-slim';
  const INDEX = `sha256:${'c'.repeat(64)}`;

  it('names a newer image by its tag and index digest, from the scan’s first sight', async () => {
    const finding = os();
    const { fixes } = await judge({
      findings: [finding],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      tags,
      images: { [NEWEST]: imageReport('2026-11-01T00:00:00Z') },
      digests: { [NEWEST]: INDEX },
    });
    expect(fixes[0]).toEqual({
      target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: INDEX },
      day: NOW,
    });
  });

  it('keeps the first day a rebuilt tag was seen fixed, from the alert, open or dismissed', async () => {
    const finding = os();
    // The alert as the last run wrote it: fixed by the same tag's earlier image, first seen on 3 November.
    const said = {
      ...finding,
      fix: {
        target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: INDEX } as Target,
        day: at('2026-11-03T00:00:00Z'),
      },
    };
    for (const state of ['open', 'dismissed']) {
      const { fixes, rows } = await judge({
        findings: [finding],
        alerts: [alertOf(said, '2026-10-01T00:00:00Z', { state })],
        tags,
        // Rebuilt since: its image is newer, and its digest another.
        images: { [NEWEST]: imageReport('2026-11-08T00:00:00Z') },
      });
      expect(fixes[0]?.day, state).toBe(at('2026-11-03T00:00:00Z'));
      expect(fixes[0]?.target, state).toEqual({
        kind: 'image',
        tag: '24.23.0-trixie-slim',
        digest: `sha256:${'d'.repeat(64)}`,
      });
      expect(rows[0]?.due, state).toBe(at('2026-11-10T00:00:00Z'));
    }
  });

  it('never takes a later day from the alert than the sources give', async () => {
    const finding = os();
    const said = {
      ...finding,
      fix: { target: { kind: 'version', versions: ['9'] } as Target, day: at('2026-11-11T00:00:00Z') },
    };
    const { fixes } = await judge({
      findings: [finding],
      alerts: [alertOf(said, '2026-10-01T00:00:00Z')],
      tags,
      images: { [NEWEST]: imageReport('2026-11-01T00:00:00Z') },
    });
    expect(fixes[0]?.day).toBe(NOW);
  });

  it('reads the day afresh from an alert whose ending does not parse, and says so', async () => {
    const finding = os();
    const alert = alertOf(finding, '2026-10-01T00:00:00Z');
    if (alert.most_recent_instance?.message)
      alert.most_recent_instance.message.text += ' Fixed by something else, first seen 2020-01-01T00:00:00Z.';
    const { fixes } = await judge({
      findings: [finding],
      alerts: [alert],
      tags,
      images: { [NEWEST]: imageReport('2026-11-01T00:00:00Z') },
    });
    expect(fixes[0]?.day).toBe(NOW);
  });

  it('names each copy’s version for a package in two versions, and Node’s release for Node', async () => {
    const two = npm({ installed: '1.2.0, 2.0.0', fixed: '1.2.5, 2.0.3' });
    const node: Finding = { ...os(), type: 'node', package: 'node', installed: '24.22.0', fixed: '^24.22.1' };
    const { fixes } = await judge({
      findings: [two, node],
      published: { 'example-a@1.2.5': '2026-10-01T00:00:00Z', 'example-a@2.0.3': '2026-10-02T00:00:00Z' },
      releases: [
        { version: 'v24.22.2', date: '2026-11-03' },
        { version: 'v24.22.1', date: '2026-10-20' },
      ],
      alerts: [alertOf(two, '2026-10-01T00:00:00Z'), alertOf(node, '2026-10-01T00:00:00Z')],
    });
    expect(fixes[0]?.target).toEqual({ kind: 'version', versions: ['1.2.5', '2.0.3'] });
    expect(fixes[1]?.target).toEqual({ kind: 'version', versions: ['24.22.1'] });
  });

  it('names no fix still inside pnpm’s day', async () => {
    const finding = npm();
    const { fixes } = await judge({
      findings: [finding],
      published: { 'example-a@1.0.1': new Date(NOW - 3_600_000).toISOString() },
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
    });
    expect(fixes[0]).toBeUndefined();
  });

  describe('a chart’s image', () => {
    const CHART = {
      repo: 'https://charts.example.test',
      chart: 'example',
      version: '13.2.7',
      release: 'example',
      values: [],
    };
    const OLD = 'quay.io/example/sidecar:2.11.2';
    const target: ReadTarget = {
      key: `chart example quay.io/example/sidecar`,
      kind: 'chart',
      file: 'deploy/base/example.yaml',
      label: OLD,
      image: OLD,
      chart: CHART,
    };
    const inChart = (over: Partial<Finding> = {}) =>
      os({ item: target.key, file: target.file, line: 14, label: OLD, listed: 'example', ...over });
    const render = (tag: string) => `spec:\n  containers:\n    - image: quay.io/example/sidecar:${tag}\n`;
    const world = (finding: Finding, images: Record<string, TrivyReport>) => ({
      findings: [finding],
      targets: [target],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      charts: {
        example: [
          { version: '13.2.7', created: '2026-09-01T00:00:00Z' },
          { version: '13.7.0', created: '2026-10-05T00:00:00Z' },
          { version: '14.3.1', created: '2026-10-20T00:00:00Z' },
          { version: '15.0.0-rc.1', created: '2026-11-01T00:00:00Z' },
        ],
      },
      renders: {
        'example@13.7.0': render('2.14.1'),
        'example@14.3.1': render('2.14.3'),
      },
      images,
      kubeVersion: '1.37.2',
    });

    it('names a chart two Applications pin at one version for the chart, as one move, and for each apart', async () => {
      // A second Application of the same chart, under a release of its own.
      const second = (version: string): ReadTarget => ({
        ...target,
        key: 'chart other quay.io/example/sidecar',
        file: 'deploy/base/other.yaml',
        chart: { ...CHART, release: 'other', version },
      });
      const named = async (version: string) => {
        const twice = second(version);
        const findings = [
          inChart(),
          inChart({ item: twice.key, file: twice.file, listed: 'other', advisory: 'CVE-2099-20077' }),
        ];
        const { judged } = await judge({
          ...world(findings[0] as Finding, { 'quay.io/example/sidecar:2.14.1': imageReport('2026-10-01T00:00:00Z') }),
          findings,
          targets: [target, twice],
          alerts: findings.map((each) => alertOf(each, '2026-10-01T00:00:00Z')),
        });
        return judged.map((each) => [each.name, each.pin.file, each.from]);
      };
      expect(await named(CHART.version)).toEqual([
        ['example', 'deploy/base/example.yaml', '13.2.7'],
        ['example', 'deploy/base/other.yaml', '13.2.7'],
      ]);
      // At two versions they are two moves, which one name would make one branch: each is its Application's.
      expect(await named('13.2.6')).toEqual([
        ['example', 'deploy/base/example.yaml', '13.2.7'],
        ['other', 'deploy/base/other.yaml', '13.2.6'],
      ]);
    });

    it('is fixed by the newest chart on the pinned major whose image lacks it, from the scan’s first sight', async () => {
      const finding = inChart();
      const { fixes, asked } = await judge(
        world(finding, { 'quay.io/example/sidecar:2.14.1': imageReport('2026-10-01T00:00:00Z') }),
      );
      expect(fixes[0]).toEqual({
        target: { kind: 'chart', chart: 'example', version: '13.7.0', major: false },
        day: NOW,
      });
      // No later major rendered once the pinned major has it.
      expect(asked).not.toContain('render example@14.3.1');
    });

    it('is fixed by the first later major that lacks it when no chart on the major does, marked a major', async () => {
      const finding = inChart();
      const { fixes } = await judge(
        world(finding, {
          'quay.io/example/sidecar:2.14.1': imageReport('2026-10-01T00:00:00Z', [finding]),
          'quay.io/example/sidecar:2.14.3': imageReport('2026-10-15T00:00:00Z'),
        }),
      );
      expect(fixes[0]).toEqual({
        target: { kind: 'chart', chart: 'example', version: '14.3.1', major: true },
        day: NOW,
      });
    });

    it('tries an earlier chart on the major when its newest still has the finding', async () => {
      const finding = inChart();
      const base = world(finding, {
        'quay.io/example/sidecar:2.14.1': imageReport('2026-10-01T00:00:00Z'),
        'quay.io/example/sidecar:2.14.2': imageReport('2026-10-10T00:00:00Z', [finding]),
      });
      const { fixes } = await judge({
        ...base,
        charts: { example: [...base.charts.example, { version: '13.8.0', created: '2026-10-12T00:00:00Z' }] },
        renders: { ...base.renders, 'example@13.8.0': render('2.14.2') },
      });
      expect(fixes[0]?.target).toEqual({ kind: 'chart', chart: 'example', version: '13.7.0', major: false });
    });

    it('is no chart whose image is no better than the pin’s, and none at all where none is better', async () => {
      const finding = inChart();
      const high = (advisory: string): TrivyReport => ({
        ...imageReport('2026-10-10T00:00:00Z'),
        Results: [
          { Type: 'debian', Vulnerabilities: [{ PkgName: 'libother', VulnerabilityID: advisory, Severity: 'HIGH' }] },
        ],
      });
      // The major's newest has as many Highs as the pin: the next major's, which is better, is the fix.
      const base = world(finding, {
        'quay.io/example/sidecar:2.14.1': high('CVE-2099-29010'),
        'quay.io/example/sidecar:2.14.3': imageReport('2026-10-15T00:00:00Z'),
      });
      const next = await judge(base);
      expect(next.fixes[0]?.target).toEqual({ kind: 'chart', chart: 'example', version: '14.3.1', major: true });
      // None better on any major: no fix, said by the chart's name.
      const none = await judge({
        ...base,
        images: { ...base.images, 'quay.io/example/sidecar:2.14.3': high('CVE-2099-29011') },
      });
      expect(none.fixes[0]).toBeUndefined();
      expect(none.lines.join('\n')).toContain(
        'No release read for the chart example 13.2.7, for quay.io/example/sidecar is better than the pin',
      );
    });

    it('keeps the last run’s chart only while the chart’s repository lists that version', async () => {
      const finding = inChart();
      const base = world(finding, { 'quay.io/example/sidecar:2.14.1': imageReport('2026-10-01T00:00:00Z') });
      const first = await judge(base);
      expect(first.fixes[0]?.target).toMatchObject({ kind: 'chart', version: '13.7.0' });
      // The image has the finding again: the fix stands while its version is listed, and not once it is gone.
      const again = {
        ...base,
        alerts: [],
        state: first.kept(),
        images: { 'quay.io/example/sidecar:2.14.1': imageReport('2026-10-01T00:00:00Z', [finding]) },
        renders: { 'example@13.7.0': render('2.14.1') },
      };
      expect((await judge(again, NOW + DAY)).fixes[0]).toEqual(first.fixes[0]);
      const pulled = await judge(
        { ...again, charts: { example: base.charts.example.filter((each) => each.version !== '13.7.0') } },
        NOW + DAY,
      );
      expect(pulled.fixes[0]).toBeUndefined();
      expect(pulled.lines.join('\n')).toContain('the chart example 13.7.0 is no longer listed by its registry');
    });

    it('is a value’s pin when a values file pins the image: the image moves, on its line', async () => {
      // Its alert stays at the chart's pin, where it always was; the move writes the values file's line.
      const finding = inChart();
      const pinned: ReadTarget = { ...target, pin: { file: 'deploy/base/values/example.yaml', line: 32 } };
      const { fixes, judged, asked } = await judge({
        ...world(finding, { 'quay.io/example/sidecar:2.14.3': imageReport('2026-10-15T00:00:00Z') }),
        targets: [pinned],
        tags: { 'quay.io/example/sidecar': ['2.11.2', '2.14.3'] },
      });
      expect(fixes[0]?.target).toEqual({ kind: 'image', tag: '2.14.3', digest: `sha256:${'d'.repeat(64)}` });
      expect(asked.some((each) => each.startsWith('render'))).toBe(false);
      expect(judged[0]).toMatchObject({
        name: 'example: quay.io/example/sidecar',
        pin: { file: 'deploy/base/values/example.yaml', line: 32 },
        from: '2.11.2',
      });
    });
  });

  it('dates a package a tool brings into an image of ours from the tool’s release that lacks it', async () => {
    const OURS = `ghcr.io/the-roganator/cv-software-factory/factory-runner@sha256:${'1'.repeat(64)}`;
    const ours: ReadTarget = {
      key: 'ours runner',
      kind: 'ours',
      file: 'deploy/overlays/local/runner-image/kustomization.yaml',
      label: OURS,
      image: OURS,
    };
    const finding = os({
      item: ours.key,
      file: ours.file,
      label: OURS,
      type: 'node-pkg',
      package: 'example-bundled',
      path: 'opt/pnpm/dist/node_modules/example-bundled/index.js',
    });
    const lock = '[[tools.pnpm]]\nversion = "12.16.1"\nbackend = "aqua:pnpm/pnpm"\n';
    const { fixes, judged } = await judge({
      findings: [finding],
      targets: [ours],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      files: { 'mise.lock': lock, 'apps/factory-runner/Dockerfile': 'FROM node:24.22.1-trixie-slim AS base\n' },
      toolReleases: {
        pnpm: [
          { version: '12.17.0', published: '2026-11-02T00:00:00Z' },
          { version: '13.0.0', published: '2026-11-05T00:00:00Z' },
        ],
      },
      toolReports: { 'pnpm@12.17.0': imageReport('1970-01-01T00:00:00Z') },
    });
    expect(fixes[0]).toEqual({
      target: { kind: 'tool', tool: 'pnpm', version: '12.17.0' },
      day: at('2026-11-02T00:00:00Z'),
    });
    expect(judged[0]).toMatchObject({ name: 'pnpm', pin: { file: 'mise.lock', line: 2 }, from: '12.16.1' });
  });

  it('tries an earlier tool release in the range when the newest still has the finding', async () => {
    const OURS = `ghcr.io/the-roganator/cv-software-factory/factory-runner@sha256:${'1'.repeat(64)}`;
    const ours: ReadTarget = {
      key: 'ours runner',
      kind: 'ours',
      file: 'deploy/overlays/local/runner-image/kustomization.yaml',
      label: OURS,
      image: OURS,
    };
    const finding = os({
      item: ours.key,
      file: ours.file,
      label: OURS,
      type: 'node-pkg',
      package: 'example-bundled',
      path: 'opt/pnpm/dist/index.js',
    });
    const { fixes } = await judge({
      findings: [finding],
      targets: [ours],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      files: {
        'mise.lock': '[[tools.pnpm]]\nversion = "12.16.1"\nbackend = "aqua:pnpm/pnpm"\n',
        'mise.toml': '[tools]\npnpm = "12"\n',
        'apps/factory-runner/Dockerfile': 'FROM node:24.22.1-trixie-slim AS base\n',
      },
      toolReleases: {
        pnpm: [
          { version: '12.17.0', published: '2026-11-02T00:00:00Z' },
          { version: '12.18.0', published: '2026-11-06T00:00:00Z' },
        ],
      },
      toolReports: {
        'pnpm@12.17.0': imageReport('1970-01-01T00:00:00Z'),
        'pnpm@12.18.0': imageReport('1970-01-01T00:00:00Z', [finding]),
      },
    });
    expect(fixes[0]?.target).toEqual({ kind: 'tool', tool: 'pnpm', version: '12.17.0' });
  });

  it('dates a tool’s release from the newest upload of its downloads, as the pin step does (S2-L3)', () => {
    const release = { published_at: '2026-10-01T00:00:00Z', assets: [{ updated_at: '2026-10-01T00:05:00Z' }] };
    expect(releasedAt(release)).toBe('2026-10-01T00:05:00Z');
    expect(releasedAt({ ...release, assets: [...release.assets, { updated_at: '2026-11-09T00:00:00Z' }] })).toBe(
      '2026-11-09T00:00:00Z',
    );
    expect(releasedAt({ published_at: '2026-10-01T00:00:00Z' })).toBe('2026-10-01T00:00:00Z');
    expect(releasedAt({ published_at: null, assets: release.assets })).toBeUndefined();
  });

  it('waits a tool’s release its days, a High’s three, and takes the newest that old', async () => {
    const OURS = `ghcr.io/the-roganator/cv-software-factory/factory-runner@sha256:${'1'.repeat(64)}`;
    const ours: ReadTarget = {
      key: 'ours runner',
      kind: 'ours',
      file: 'deploy/overlays/local/runner-image/kustomization.yaml',
      label: OURS,
      image: OURS,
    };
    const finding = os({
      item: ours.key,
      file: ours.file,
      label: OURS,
      type: 'node-pkg',
      package: 'example-bundled',
      path: 'opt/pnpm/dist/index.js',
    });
    const world = (releases: { version: string; published: string }[]) => ({
      findings: [finding],
      targets: [ours],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      files: {
        'mise.lock': '[[tools.pnpm]]\nversion = "12.16.1"\nbackend = "aqua:pnpm/pnpm"\n',
        'mise.toml': '[settings]\nminimum_release_age = "3d"\n\n[tools]\npnpm = "12"\n',
        'apps/factory-runner/Dockerfile': 'FROM node:24.22.1-trixie-slim AS base\n',
      },
      toolReleases: { pnpm: releases },
      toolReports: {
        'pnpm@12.17.0': imageReport('1970-01-01T00:00:00Z'),
        'pnpm@12.18.0': imageReport('1970-01-01T00:00:00Z'),
      },
      policy,
    });
    const young = { version: '12.18.0', published: '2026-11-09T00:00:00Z' };
    // The newest is a day old: the one before it, three days old since the 5th, is the fix.
    const both = await judge(world([{ version: '12.17.0', published: '2026-11-02T00:00:00Z' }, young]));
    expect(both.fixes[0]).toEqual({
      target: { kind: 'tool', tool: 'pnpm', version: '12.17.0' },
      day: at('2026-11-05T00:00:00Z'),
    });
    // The young one alone is no fix yet, and is once its three days are up.
    const alone = await judge(world([young]));
    expect(alone.fixes[0]).toBeUndefined();
    expect(alone.rows[0]?.installable).toBe(at('2026-11-12T00:00:00Z'));
    const later = await judge(world([young]), at('2026-11-12T06:00:00Z'));
    expect(later.fixes[0]).toEqual({
      target: { kind: 'tool', tool: 'pnpm', version: '12.18.0' },
      day: at('2026-11-12T00:00:00Z'),
    });
  });

  it('reports a tag that is not a version, made more than 180 days ago, as a line no longer built, with no deadline', async () => {
    const BASE = 'mcr.example.test/devcontainers/base:ubuntu-24.04';
    const image: ReadTarget = {
      key: '.devcontainer/Dockerfile base',
      kind: 'dockerfile',
      file: '.devcontainer/Dockerfile',
      label: BASE,
      image: BASE,
    };
    const finding = os({ item: image.key, file: image.file, label: BASE, listed: BASE });
    const made = new Date(NOW - (UNBUILT_DAYS + 30) * DAY).toISOString();
    const {
      fixes,
      rows,
      verdict: judgedVerdict,
    } = await judge({
      findings: [finding],
      targets: [image],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      images: { [BASE]: imageReport(made, [finding]) },
    });
    expect(fixes[0]).toEqual({ target: { kind: 'unbuilt', built: at(made) }, day: NOW });
    expect(rows[0]?.bucket).toBe('none');
    expect(judgedVerdict.passes).toBe(true);
  });

  it('names, in the run’s last lines, the moves that hold each reason it fails on', async () => {
    const finding = npm({ severity: 'CRITICAL' });
    const handoff: Handoff = {
      repository: REPOSITORY,
      started: new Date(NOW - 600_000).toISOString(),
      cache: '/nowhere',
      findings: [finding],
      excepted: [],
      targets: [LOCKFILE, IMAGE],
    };
    const { sources } = sourcesOf({
      findings: [finding],
      alerts: [alertOf(finding, '2026-11-08T05:00:00Z')],
      published: { 'example-a@1.0.1': '2026-11-01T00:00:00Z' },
    });
    const { rows, judged } = await assess(handoff, sources, NOW, undefined, UNWAITED);
    const list = moves(judged, { repository: REPOSITORY, app: false, now: NOW });
    const { lines, passes } = verdict(rows, false, list);
    expect(passes).toBe(false);
    expect(lines.at(-1)).toBe('Due within a day: 1, held by a package in `pnpm-lock.yaml`.');
  });

  it('ends each uploaded result’s message with its fix, and keys the excepted alerts by the message they will carry', () => {
    const plain = npm();
    const fixed = {
      ...plain,
      fix: { target: { kind: 'version', versions: ['1.0.1'] } as Target, day: at('2026-11-01T00:00:00Z') },
    };
    const file = sarif([plain]);
    const { file: written, excepted } = rewrite(file, { [alertKey(plain)]: 'why, until when' }, [fixed]);
    const result = written.runs[0]?.results[0];
    expect(result?.message.text).toBe(messageOf(fixed));
    expect(result?.message.text.endsWith('Fixed by version 1.0.1, first seen 2026-11-01T00:00:00Z.')).toBe(true);
    expect(excepted).toEqual({ [alertKey(fixed)]: 'why, until when' });
    // A result in a move names its place in moves.json and the run, after its fix.
    const moved = { ...fixed, move: { index: 2, run: '42' } };
    const again = rewrite(sarif([plain]), {}, [moved]).file.runs[0]?.results[0]?.message.text ?? '';
    expect(again.endsWith('Fixed by version 1.0.1, first seen 2026-11-01T00:00:00Z. Move 2 of run 42.')).toBe(true);
  });

  it('finds a tool’s release from mise.lock: its repository, and its download at another version', () => {
    const lock = [
      '[[tools.pnpm]]',
      'version = "12.16.1"',
      'backend = "aqua:pnpm/pnpm"',
      '',
      '[tools.pnpm."platforms.linux-x64"]',
      'url = "https://github.com/pnpm/pnpm/releases/download/v12.16.1/pnpm-linux-x64.tar.gz"',
      '',
      '[[tools.yq]]',
      'version = "4.47.1"',
    ].join('\n');
    expect(aquaRepository(lock, 'pnpm')).toBe('pnpm/pnpm');
    expect(toolUrl(lock, 'pnpm', '12.17.0')).toBe(
      'https://github.com/pnpm/pnpm/releases/download/v12.17.0/pnpm-linux-x64.tar.gz',
    );
    expect(toolUrl(lock, 'pnpm', '12.17.0/../x')).toBeUndefined();
    expect([...miseTools(lock)]).toEqual([
      ['pnpm', '12.16.1'],
      ['yq', '4.47.1'],
    ]);
    expect(toolOf('opt/pnpm/dist/node_modules/x/index.js', ['pnpm'])).toBe('pnpm');
    expect(toolOf('usr/lib/node_modules/x/index.js', ['pnpm'])).toBeUndefined();
  });
});

describe('what fixes it, kept and checked', () => {
  const tags = { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] };

  it('keeps the fix its alert states when this run finds none, so the deadline it started stands', async () => {
    const finding = os();
    const said = {
      ...finding,
      fix: {
        target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: `sha256:${'c'.repeat(64)}` } as Target,
        day: at('2026-11-03T00:00:00Z'),
      },
    };
    const { fixes, rows } = await judge({
      findings: [finding],
      alerts: [alertOf(said, '2026-10-01T00:00:00Z')],
      tags,
      // The newest has the finding again.
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-08T00:00:00Z', [finding]) },
    });
    expect(fixes[0]).toEqual(said.fix);
    expect(rows[0]?.due).toBe(at('2026-11-10T00:00:00Z'));
  });

  it('names no fix the grammar cannot write', async () => {
    const finding = os();
    const { fixes } = await judge({
      findings: [finding],
      alerts: [alertOf(finding, '2026-10-01T00:00:00Z')],
      tags: { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] },
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
      digests: { 'node:24.23.0-trixie-slim': 'not a digest' },
    });
    expect(fixes[0]).toBeUndefined();
  });

  it('moves Node’s own finding in an image with the image, at its pin', async () => {
    const node: Finding = { ...os(), type: 'node', package: 'node', installed: '24.22.1', fixed: '^24.22.2' };
    const { judged } = await judge({
      findings: [node, os()],
      alerts: [alertOf(node, '2026-10-01T00:00:00Z'), alertOf(os(), '2026-10-01T00:00:00Z')],
      releases: [{ version: 'v24.22.2', date: '2026-11-03' }],
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-11-01T00:00:00Z') },
    });
    const list = moves(judged, { repository: REPOSITORY, app: false, now: NOW });
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ name: 'node', to: { kind: 'image', tag: '24.23.0-trixie-slim' } });
    expect(list[0]?.clears.HIGH).toBe(2);
  });

  it('takes a tool’s release within mise.toml’s range for it', () => {
    const toml = [
      '[settings]',
      'lockfile = true',
      '',
      '[tools]',
      'node = "24.22.2"',
      'kubectl = "1.37"',
      'pnpm = "12"',
    ].join('\n');
    expect(miseRange(toml, 'kubectl')).toBe('1.37');
    expect(miseRange(toml, 'pnpm')).toBe('12');
    expect(miseRange(toml, 'yq')).toBeUndefined();
  });
});

describe('the images scanned, in moves.json', () => {
  const INDEX = `sha256:${'1'.repeat(64)}`;
  const AMD = `sha256:${'2'.repeat(64)}`;
  const ARM = `sha256:${'3'.repeat(64)}`;
  const PINNED = `sha256:${'4'.repeat(64)}`;

  it('lists every image target the scan read, with its digests and pin, and nothing else', async () => {
    const chartImage: ReadTarget = {
      key: 'chart grafana quay.io/kiwigrid/k8s-sidecar',
      kind: 'chart',
      file: 'deploy/base/telemetry/grafana.yaml',
      line: 14,
      name: 'grafana',
      label: `quay.io/kiwigrid/k8s-sidecar:2.14.3@${PINNED}`,
      image: `quay.io/kiwigrid/k8s-sidecar:2.14.3@${PINNED}`,
      pin: { file: 'deploy/base/telemetry/values/grafana.yaml', line: 32 },
    };
    const k3s: ReadTarget = {
      key: 'k3s rancher/mirrored-coredns-coredns',
      kind: 'k3s-release',
      file: 'deploy/k3d/cluster.yaml',
      line: 3,
      name: 'k3s v1.37.2+k3s1',
      label: 'docker.io/rancher/mirrored-coredns-coredns:1.14.7',
      image: 'docker.io/rancher/mirrored-coredns-coredns:1.14.7',
    };
    const image = { ...IMAGE, line: 2, name: NODE_IMAGE };
    const asked: string[] = [];
    const scanned = await scannedImages([LOCKFILE, image, chartImage, k3s, { ...image, key: 'again' }], {
      async manifests(reference) {
        asked.push(reference);
        return { digest: INDEX, platforms: [AMD, ARM] };
      },
    });
    expect(scanned.map((each) => each.image).sort()).toEqual(
      [image.image, image.image, chartImage.image, k3s.image].sort() as string[],
    );
    // Each reference read once, however many items run it.
    expect(asked.sort()).toEqual([chartImage.image, k3s.image, image.image].sort() as string[]);
    expect(scanned.find((each) => each.kind === 'chart')).toEqual({
      kind: 'chart',
      item: 'grafana',
      image: chartImage.image,
      digests: [INDEX, PINNED, AMD, ARM],
      pin: { file: 'deploy/base/telemetry/values/grafana.yaml', line: 32 },
    });
    expect(scanned.find((each) => each.kind === 'k3s-release')).toMatchObject({
      item: 'k3s v1.37.2+k3s1',
      digests: [INDEX, AMD, ARM],
      pin: { file: 'deploy/k3d/cluster.yaml', line: 3 },
    });
  });

  it('reads an index’s digest and every platform manifest it lists, and a single manifest’s digest alone', () => {
    const index = Buffer.from(
      JSON.stringify({ schemaVersion: 2, manifests: [{ digest: ARM }, { digest: AMD }, { digest: 'nonsense' }] }),
    );
    expect(manifestDigests(index).platforms).toEqual([AMD, ARM]);
    expect(manifestDigests(index).digest).toMatch(/^sha256:[0-9a-f]{64}$/);
    expect(manifestDigests(Buffer.from(JSON.stringify({ schemaVersion: 2, layers: [] }))).platforms).toEqual([]);
    expect(() => manifestDigests(Buffer.from('not json'))).toThrow();
    // A reference pinned by tag and digest is read by its digest alone.
    expect(byDigest(`quay.io/example/exporter:v0.20.1@${PINNED}`)).toBe(`quay.io/example/exporter@${PINNED}`);
    expect(byDigest(`localhost:5000/example:1@${PINNED}`)).toBe(`localhost:5000/example@${PINNED}`);
    expect(byDigest('docker.io/rancher/mirrored-coredns-coredns:1.14.7')).toBe(
      'docker.io/rancher/mirrored-coredns-coredns:1.14.7',
    );
  });
});

describe('the day’s counts, in moves.json’s totals', () => {
  it('holds each to the number the log prints', async () => {
    const tags = { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] };
    const fresh = os({ severity: 'CRITICAL' });
    // A package's fix, dated by npm: one the scan first sees today cannot be overdue.
    const overdue = npm({ advisory: 'CVE-2099-20010', severity: 'MEDIUM' });
    const noFix = os({ advisory: 'CVE-2099-20011', fixed: undefined, severity: 'HIGH' });
    const waiting = os({ advisory: 'CVE-2099-20012', fixed: undefined, severity: 'CRITICAL' });
    const excepted = os({ advisory: 'CVE-2099-20013' });
    const { rows, judged } = await judge({
      findings: [fresh, overdue, noFix, waiting, excepted],
      excepted: [excepted],
      alerts: [
        alertOf(overdue, '2026-08-01T00:00:00Z'),
        alertOf(noFix, '2026-10-01T00:00:00Z'),
        alertOf(excepted, '2026-10-01T00:00:00Z'),
      ],
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-07-01T00:00:00Z') },
      published: { 'example-a@1.0.1': '2026-07-01T00:00:00Z' },
    });
    const list = moves(judged, { repository: REPOSITORY, app: false, now: NOW });
    const { lines, counts, bySeverity } = verdict(rows, false, list);
    const number = (pattern: RegExp) => Number(lines.join('\n').match(pattern)?.[1]);
    expect(counts).toEqual({
      noFix: number(/no fix (\d+);/),
      excepted: number(/open results, (\d+) excepted/),
      overdue: number(/overdue (\d+),/),
      dueWithinDay: number(/due within a day (\d+),/),
      newHighWithFix: number(/(\d+) with a fix to install/),
      newHighWithoutFix: number(/(\d+) with none yet/),
    });
    expect(counts).toEqual({
      noFix: 2,
      excepted: 1,
      overdue: 1,
      dueWithinDay: 0,
      newHighWithFix: 1,
      newHighWithoutFix: 1,
    });
    expect(movesFile(list, { repository: REPOSITORY, now: NOW }, undefined, [], counts).totals).toMatchObject(counts);
    // Every open result by severity, fix or none, as the log's line of deadlines gives it; the excepted one is not open.
    const severity = (name: string) => number(new RegExp(`By severity: .*\\b${name} (\\d+)`));
    expect(bySeverity).toEqual({
      CRITICAL: severity('critical'),
      HIGH: severity('high'),
      MEDIUM: severity('medium'),
      LOW: severity('low'),
      UNKNOWN: severity('unknown'),
    });
    expect(bySeverity).toEqual({ CRITICAL: 2, HIGH: 1, MEDIUM: 1, LOW: 0, UNKNOWN: 0 });
    const file = movesFile(list, { repository: REPOSITORY, now: NOW }, undefined, [], counts, bySeverity);
    expect(file.totals.open).toEqual(bySeverity);
    expect(Object.values(bySeverity).reduce((a, b) => a + b, 0)).toBe(file.totals.fixed + counts.noFix);
  });

  it('counts what was found beside what of it is excepted, has no fix, has one, and is due now', async () => {
    const tags = { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] };
    const fresh = os({ advisory: 'CVE-2099-20021', severity: 'CRITICAL' });
    const overdue = npm({ advisory: 'CVE-2099-20022', severity: 'MEDIUM' });
    const noFix = os({ advisory: 'CVE-2099-20023', fixed: undefined, severity: 'CRITICAL' });
    const excepted = os({ advisory: 'CVE-2099-20024', severity: 'CRITICAL' });
    const { rows } = await judge({
      findings: [fresh, overdue, noFix, excepted],
      excepted: [excepted],
      alerts: [alertOf(overdue, '2026-08-01T00:00:00Z'), alertOf(excepted, '2026-10-01T00:00:00Z')],
      tags,
      images: { 'node:24.23.0-trixie-slim': imageReport('2026-07-01T00:00:00Z') },
      published: { 'example-a@1.0.1': '2026-07-01T00:00:00Z' },
    });
    const table = findingsTable(rows);
    expect(table[0]).toBe('| Severity | Found | Excepted | No fix | Fix to install | Due now |');
    // The new critical has two days, so has a fix and is not due now; the medium is past its deadline.
    expect(table.slice(2)).toEqual([
      '| critical | 3 | 1 | 1 | 1 | 0 |',
      '| high | 0 | 0 | 0 | 0 | 0 |',
      '| medium | 1 | 0 | 0 | 1 | 1 |',
      '| low | 0 | 0 | 0 | 0 | 0 |',
      '| unknown | 0 | 0 | 0 | 0 | 0 |',
      '| all | 4 | 1 | 1 | 2 | 1 |',
    ]);
    // The same counts as the verdict's, which the log prints.
    const { counts } = verdict(rows);
    expect(counts).toMatchObject({ excepted: 1, noFix: 1, overdue: 1, dueWithinDay: 0 });
  });

  it('writes no open count by severity when it is not given one', () => {
    expect(movesFile([], { repository: REPOSITORY, now: NOW }).totals).not.toHaveProperty('open');
  });
});

describe('a renamed item’s clock, read from the alerts', () => {
  const published = { 'example-a@1.0.1': '2025-01-01T00:00:00Z' };
  const target = (file: string): ReadTarget => ({ key: `lockfile ${file}`, kind: 'lockfile', file, label: file });
  const lockfile = (file: string, over: Partial<Finding> = {}) =>
    npm({ item: `lockfile ${file}`, label: file, file, ...over });
  const old = lockfile('apps/old/pnpm-lock.yaml');
  const moved = lockfile('apps/new/pnpm-lock.yaml');
  // The upload of the 10th, at 04:25, closed the old item's alert and made the new item's.
  const RENAME = '2026-11-10T04:25:00Z';
  const renamed = [
    alertOf(old, '2026-10-01T00:00:00Z', { state: 'fixed', fixed_at: RENAME, updated_at: RENAME }),
    alertOf(moved, RENAME),
  ];
  const world = { findings: [moved], targets: [target('apps/new/pnpm-lock.yaml')], published };

  it('is the old item’s on the day of the rename, before the upload and after it', async () => {
    const before = await judge({ ...world, alerts: [alertOf(old, '2026-10-01T00:00:00Z')] });
    expect(before.rows[0]).toMatchObject({ seen: at('2026-10-01T00:00:00Z'), firstSeenToday: false });
    const after = await judge({ ...world, alerts: renamed });
    expect(after.rows[0]).toMatchObject({ seen: at('2026-10-01T00:00:00Z'), firstSeenToday: false });
  });

  it('is the old item’s on every day after, as it is from the state', async () => {
    for (const days of [1, 2, 30]) {
      const later = await judge({ ...world, alerts: renamed }, NOW + days * DAY);
      expect(later.rows[0]).toMatchObject({ seen: at('2026-10-01T00:00:00Z'), firstSeenToday: false });
      expect(later.rows[0]?.due).toBe(at('2026-10-08T00:00:00Z'));
    }
  });

  it('is carried across a re-pin of the new item, and back across one of the old', async () => {
    const REPIN = '2026-11-12T08:00:00Z';
    const alerts = [
      alertOf(old, '2026-09-01T00:00:00Z', { state: 'fixed', fixed_at: '2026-10-01T00:00:30Z' }),
      alertOf(old, '2026-10-01T00:00:00Z', { state: 'fixed', fixed_at: RENAME }),
      alertOf(moved, RENAME, { state: 'fixed', fixed_at: REPIN }),
      alertOf(moved, REPIN),
    ];
    const { rows } = await judge({ ...world, alerts }, NOW + 3 * DAY);
    expect(rows[0]?.seen).toBe(at('2026-09-01T00:00:00Z'));
  });

  it('starts afresh for a finding really fixed in the old item that returns in the new', async () => {
    const alerts = [
      alertOf(old, '2026-09-01T00:00:00Z', { state: 'fixed', fixed_at: '2026-09-10T04:30:00Z' }),
      alertOf(moved, '2026-11-08T04:30:00Z'),
    ];
    const { rows } = await judge({ ...world, alerts }, NOW + DAY);
    expect(rows[0]).toMatchObject({ seen: at('2026-11-08T04:30:00Z'), firstSeenToday: false });
  });

  it('is its own in an item that was on the list before the old one left it: no rename', async () => {
    const other = lockfile('apps/other/pnpm-lock.yaml');
    const others = lockfile('apps/other/pnpm-lock.yaml', { package: 'example-z', advisory: 'CVE-2099-20009' });
    const { rows } = await judge(
      {
        findings: [other, others],
        targets: [target('apps/other/pnpm-lock.yaml')],
        published,
        alerts: [
          alertOf(old, '2026-10-01T00:00:00Z', { state: 'fixed', fixed_at: RENAME, updated_at: RENAME }),
          alertOf(others, '2026-09-01T00:00:00Z'),
          alertOf(other, RENAME),
        ],
      },
      NOW + DAY,
    );
    expect(rows[0]?.seen).toBe(at(RENAME));
  });
});

describe('an image the registry did not serve', () => {
  const REDIS = 'ecr-public.aws.com/docker/library/redis:8.6.4-alpine';
  const NEWER = 'ecr-public.aws.com/docker/library/redis:8.6.5-alpine';
  // A reference with no digest, as a chart renders one: the label carries the digest that was read.
  const LABEL = `${REDIS} (sha256:${'e'.repeat(64)})`;
  const redis: ReadTarget = {
    key: 'deploy/base/redis.yaml ecr-public.aws.com/docker/library/redis',
    kind: 'third-party',
    file: 'deploy/base/redis.yaml',
    label: REDIS,
    image: REDIS,
    name: REDIS,
    line: 21,
  };
  const WHY = 'could not be read: TOOMANYREQUESTS';
  const inRedis = (over: Partial<Finding> = {}) =>
    os({ item: redis.key, listed: REDIS, label: LABEL, file: redis.file, line: 21, ...over });
  const fixable = inRedis({
    package: 'libssl3',
    advisory: 'CVE-2099-20040',
    severity: 'MEDIUM',
    publisher: 'HIGH',
    score: 7.5,
    title: 'libssl3: a read past the end',
    description: 'Every word of the advisory.',
    url: 'https://example.test/CVE-2099-20040',
  });
  const unfixed = inRedis({ package: 'busybox', advisory: 'CVE-2099-20041', fixed: undefined, path: 'bin/busybox' });
  const first = npm({ description: 'The lockfile’s own.' });
  const last = os({ description: 'The other image’s own.' });
  // The list's order: the lockfile, the image not read, then another image.
  const targets = [LOCKFILE, redis, IMAGE];
  const sources = {
    published: { 'example-a@1.0.1': '2025-01-01T00:00:00Z' },
    tags: {
      'ecr-public.aws.com/docker/library/redis': ['8.6.4-alpine', '8.6.5-alpine'],
      node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'],
    },
    images: {
      [NEWER]: imageReport('2026-11-03T00:00:00Z', [unfixed]),
      'node:24.23.0-trixie-slim': imageReport('2026-11-05T00:00:00Z'),
    },
  };
  /** The handoff's findings as the scan writes them where every image was read: without their descriptions. */
  const short = (findings: Finding[]) => findings.map(({ description: _, ...finding }) => finding);
  const read = { ...sources, findings: short([first, fixable, unfixed, last]), targets };
  const unread = { ...sources, findings: [first, last], targets: [LOCKFILE, { ...redis, unread: WHY }, IMAGE] };
  const context = (now: number) => ({ repository: REPOSITORY, app: false, now });
  /** What a run uploads and keeps, as deadlines.ts's `main` makes it: the SARIF, each alert's key, the moves, the state. */
  const kept = (day: Awaited<ReturnType<typeof judge>>, now: number, written?: Finding[]) => {
    const list = moves(day.judged, context(now));
    const tagged = day.judged.map((each) => {
      const at = list.findIndex((move) => move.results.includes(fingerprint(each.finding)));
      return { ...each.finding, move: at < 0 ? undefined : { index: at + 1, run: '1' } };
    });
    // The scan's own file with each message ended; or, with an image not read, the file made of every finding.
    const file = rewrite(sarif(written ?? tagged, '0.70.0'), Object.fromEntries(day.excepted), tagged);
    return {
      file: file.file,
      excepted: file.excepted,
      keys: tagged.map(alertKey),
      moves: JSON.stringify(movesFile(list, context(now), '1'), null, 2),
      state: JSON.stringify(stateOf(REPOSITORY, '1', day.rows, tagged)),
    };
  };

  it('carries its findings from the last run’s state: the same results, alerts, moves and state as a run that read it', async () => {
    const yesterday = await judge({ ...read, alerts: [] });
    const state = JSON.parse(kept(yesterday, NOW).state) as State;
    const now = NOW + DAY;
    const whole = kept(await judge({ ...read, state }, now), now, [first, fixable, unfixed, last]);
    const day = await judge({ ...unread, state }, now);
    const carried = kept(day, now);
    // In the list's order, between the lockfile's and the other image's.
    expect(day.judged.map((each) => each.finding.item)).toEqual([LOCKFILE.key, redis.key, redis.key, IMAGE.key]);
    expect(day.unread).toEqual([{ name: REDIS, why: WHY, carried: 2 }]);
    expect(day.lines).toContain(
      `Image not read: ${REDIS}: its 2 findings are carried from the state run 1 kept, as that run judged them.`,
    );
    // Every result, byte for byte: its message with its fix, its day and its move, its line, its level, its fingerprints.
    expect(carried.file.runs.map((run) => JSON.stringify(run.results))).toEqual(
      whole.file.runs.map((run) => JSON.stringify(run.results)),
    );
    expect(carried.file.runs[0]?.results.map((result) => result.message.text)).toContain(
      `libssl3 1.0-1 in ${LABEL}: CVE-2099-20040 (medium), fixed in 1.0-2. Fixed by image 8.6.5-alpine@sha256:${'d'.repeat(64)}, first seen 2026-11-10T04:30:00Z. Move 1 of run 1.`,
    );
    expect(carried.keys).toEqual(whole.keys);
    expect(carried.moves).toBe(whole.moves);
    expect(carried.state).toBe(whole.state);
    // The rules too, but the long text of an advisory only the carried image has, which the state does not keep.
    const rules = (file: typeof whole.file) =>
      file.runs.flatMap((run) => run.tool.driver.rules.map(({ fullDescription: _, ...rule }) => rule));
    expect(rules(carried.file)).toEqual(rules(whole.file));
    const long = (file: typeof whole.file) =>
      Object.fromEntries(file.runs.flatMap((run) => run.tool.driver.rules.map((r) => [r.id, r.fullDescription.text])));
    expect(long(carried.file)).toEqual({
      ...long(whole.file),
      'CVE-2099-20040': 'libssl3: a read past the end',
    });
    // And the day after, read again, it is judged from the carried state as from any other.
    const after = kept(await judge({ ...read, state: JSON.parse(carried.state) as State }, now + DAY), now + DAY);
    expect(after.keys.map((key) => key.replace(/ Move \d+ of run \d+\./, ''))).toEqual(
      whole.keys.map((key) => key.replace(/ Move \d+ of run \d+\./, '')),
    );
  });

  it('holds a carried finding’s exception, by the key its alert is dismissed with', async () => {
    const yesterday = await judge({ ...read, alerts: [] });
    const state = yesterday.kept();
    const entry = {
      repository: REPOSITORY,
      item: REDIS,
      advisory: unfixed.advisory,
      package: unfixed.package,
      reason: 'busybox’s applet is never run.',
      expires: '2026-12-31',
    };
    const day = await judge({ ...unread, state, policy: { ...policy, EXCEPTIONS: [entry] } }, NOW + DAY);
    expect(day.rows.map((row) => row.excepted)).toEqual([false, false, true, false]);
    expect([...day.excepted]).toEqual([[alertKey(short([unfixed])[0] as Finding), policy.dismissal(entry)]]);
    // An entry for another item excepts nothing carried.
    const other = await judge(
      { ...unread, state, policy: { ...policy, EXCEPTIONS: [{ ...entry, item: NODE_IMAGE }] } },
      NOW + DAY,
    );
    expect(other.rows.some((row) => row.excepted)).toBe(false);
  });

  it('has nothing to carry for an image the last run found nothing in: no finding is made, and it is named', async () => {
    const yesterday = await judge({ ...sources, findings: short([first, last]), targets, alerts: [] });
    const day = await judge({ ...unread, state: yesterday.kept() }, NOW + DAY);
    expect(day.judged.map((each) => each.finding.item)).toEqual([LOCKFILE.key, IMAGE.key]);
    expect(day.unread).toEqual([{ name: REDIS, why: WHY, carried: 0 }]);
    expect(day.lines).toContain(
      `Image not read: ${REDIS}: the state run 1 kept has no finding of it, so there is none to carry and no alert of it to close.`,
    );
  });

  it('with no state to read, is not read and named when it has no alert an upload could close', async () => {
    // Alerts of other items, and one of its own closed as fixed before: nothing of the image's is open.
    const alerts = [
      alertOf(first, '2026-10-01T00:00:00Z'),
      alertOf(last, '2026-10-01T00:00:00Z'),
      alertOf(fixable, '2026-09-01T00:00:00Z', { state: 'fixed', fixed_at: '2026-09-10T04:30:00Z' }),
    ];
    const day = await judge({ ...unread, alerts }, NOW + DAY);
    expect(day.judged.map((each) => each.finding.item)).toEqual([LOCKFILE.key, IMAGE.key]);
    expect(day.rows.map((row) => row.seen)).toEqual([at('2026-10-01T00:00:00Z'), at('2026-10-01T00:00:00Z')]);
    expect(day.unread).toEqual([{ name: REDIS, why: WHY, carried: 0 }]);
    expect(day.lines).toContain(
      `Image not read: ${REDIS}: there is no state, and it has no alert, so there is none to carry and none to close.`,
    );
  });

  it('fails, with nothing judged, where carrying would not be exact', async () => {
    const yesterday = await judge({ ...read, alerts: [] });
    const state = yesterday.kept();
    // No state to read, and an alert of the image's, open or dismissed: an alert holds its message, and not
    // everything a result is made of.
    const none = judge({ ...unread, alerts: [alertOf(fixable, '2026-11-01T00:00:00Z')] }, NOW + DAY);
    await expect(none).rejects.toThrow(NotCarried);
    await expect(none).rejects.toThrow(
      `Image not read: ${REDIS}. It has alerts, and this run has no state to carry the last run's findings from`,
    );
    await expect(
      judge({ ...unread, alerts: [alertOf(unfixed, '2026-11-01T00:00:00Z', { state: 'dismissed' })] }, NOW + DAY),
    ).rejects.toThrow(NotCarried);
    // A state written before the scan kept what carries a finding.
    const before: State = {
      ...state,
      findings: state.findings.map(
        ({ item: _i, listed: _l, label: _b, publisher: _p, score: _s, path: _a, title: _t, url: _u, ...each }) => each,
      ),
    };
    await expect(judge({ ...unread, state: before }, NOW + DAY)).rejects.toThrow(
      /The state run 1 kept holds its findings without what carries them/,
    );
    // The pin moved since the last run: what that run found in one image is not what is in the next.
    const moved = { ...redis, label: NEWER, image: NEWER, name: NEWER, unread: WHY };
    await expect(judge({ ...unread, targets: [LOCKFILE, moved, IMAGE], state }, NOW + DAY)).rejects.toThrow(
      /holds findings of its item at another pin, which are not this image's to carry/,
    );
    // Nothing of a finding is in what it says.
    await expect(none).rejects.not.toThrow(/libssl3|busybox|CVE-/);
  });

  it('fails the run at its end, after the upload, naming the image, whatever the deadlines say', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'verdict-'));
    const log = vi.spyOn(console, 'log').mockImplementation(() => {});
    const ends = async (saved: object) => {
      log.mockClear();
      writeFileSync(join(dir, 'verdict.json'), JSON.stringify(saved));
      return { code: await deadlines(['--verdict', dir]), lines: log.mock.calls.map(([line]) => String(line)) };
    };
    try {
      const passing =
        'Nothing new at high or critical has a fix to install, and nothing is due within a day or past its deadline.';
      expect((await ends({ passes: true, lines: [passing] })).code).toBe(0);
      expect((await ends({ passes: true, lines: [passing], unread: [] })).code).toBe(0);
      const carried = await ends({ passes: true, lines: [passing], unread: [{ name: REDIS, why: WHY, carried: 2 }] });
      expect(carried.code).toBe(1);
      expect(carried.lines).toEqual([
        passing,
        `::error::Image not read: ${REDIS}: ${WHY}. Its 2 findings are the last run's.`,
      ]);
      const none = await ends({ passes: true, lines: [passing], unread: [{ name: REDIS, why: WHY, carried: 0 }] });
      expect(none.code).toBe(1);
      expect(none.lines.at(-1)).toBe(
        `::error::Image not read: ${REDIS}: ${WHY}. It has no finding to carry, so no alert of it closes.`,
      );
      const failing = 'The run fails: 0 new high or critical with a fix, 0 due within a day, 1 past their deadline.';
      const both = await ends({ passes: false, lines: [failing], unread: [{ name: REDIS, why: WHY, carried: 1 }] });
      expect(both.code).toBe(1);
      expect(both.lines).toEqual([
        failing,
        `::error::${failing}`,
        `::error::Image not read: ${REDIS}: ${WHY}. Its 1 finding is the last run's.`,
      ]);
      expect((await ends({ passes: false, lines: [failing] })).code).toBe(1);
    } finally {
      log.mockRestore();
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('is not among the images scanned in moves.json, nor is one whose digests the registry does not give, which fails the run at its end', async () => {
    const missed: { source: string; why: string }[] = [];
    const node = { ...IMAGE, line: 2, name: NODE_IMAGE };
    const scanned = await scannedImages(
      [LOCKFILE, { ...redis, unread: WHY }, node, { ...redis, key: 'other', image: NEWER, label: NEWER }],
      {
        async manifests(reference) {
          if (reference === NEWER) throw new Error('TOOMANYREQUESTS');
          return { digest: `sha256:${'f'.repeat(64)}`, platforms: [] };
        },
      },
      (image, why) => missed.push({ source: `The digests of ${image}`, why }),
    );
    expect(scanned.map((each) => each.image)).toEqual([NODE_IMAGE]);
    expect(missed).toEqual([{ source: `The digests of ${NEWER}`, why: 'TOOMANYREQUESTS' }]);
    expect(ending({ passes: true, lines: [], missed })).toEqual({
      lines: [
        `::error::Source not read: The digests of ${NEWER} (TOOMANYREQUESTS): the image is left out of those scanned in moves.json.`,
      ],
      code: 1,
    });
  });

  describe('that is new to the list the day a place of its repository leaves it', () => {
    // The pin moved from deploy/base/redis.yaml to deploy/base/cache.yaml, and the registry does not serve it that day.
    const moved: ReadTarget = {
      ...redis,
      key: 'deploy/base/cache.yaml ecr-public.aws.com/docker/library/redis',
      file: 'deploy/base/cache.yaml',
      unread: WHY,
    };
    const day = { ...sources, findings: [first, last], targets: [LOCKFILE, moved, IMAGE] };
    const inCache = (finding: Finding) => ({ ...finding, item: moved.key, file: moved.file });

    it('fails with nothing uploaded, so the old place’s alerts stay open and the state keeps its days', async () => {
      const yesterday = await judge({ ...read, alerts: [alertOf(fixable, '2026-10-01T00:00:00Z')] });
      const state = yesterday.kept();
      const refused = judge({ ...day, state }, NOW + DAY);
      await expect(refused).rejects.toThrow(NotCarried);
      await expect(refused).rejects.toThrow(
        `Image not read: ${REDIS}. It is new to the list, and the state run 1 kept holds findings of ecr-public.aws.com/docker/library/redis at a place no longer on it, whose days its findings could not be given`,
      );
      // The day after, read, with the state that run left untouched: the rename rule gives the finding its day.
      const { unread: _, ...pulled } = moved;
      const next = await judge(
        {
          ...sources,
          findings: short([first, inCache(fixable), inCache(unfixed), last]),
          targets: [LOCKFILE, pulled, IMAGE],
          state,
        },
        NOW + 2 * DAY,
      );
      expect(next.rows[1]).toMatchObject({ seen: at('2026-10-01T00:00:00Z'), firstSeenToday: false });
    });

    it('fails the same with no state to read, by the old place’s alerts', async () => {
      const alerts = [alertOf(first, '2026-10-01T00:00:00Z'), alertOf(fixable, '2026-10-01T00:00:00Z')];
      await expect(judge({ ...day, alerts }, NOW + DAY)).rejects.toThrow(
        `Image not read: ${REDIS}. It is new to the list, and ecr-public.aws.com/docker/library/redis has alerts at a place no longer on it, whose days its findings could not be given`,
      );
    });

    it('goes on, not read, where the place that left is another repository’s, or is still on the list', async () => {
      // Another image left the list: no rename could give its days to redis.
      const gone = os({ item: 'Dockerfile example/old', label: 'example/old:1', file: 'Dockerfile' });
      const other = await judge({ ...day, alerts: [alertOf(gone, '2026-10-01T00:00:00Z')] }, NOW + DAY);
      expect(other.unread).toEqual([{ name: REDIS, why: WHY, carried: 0 }]);
      const before = await judge({ ...sources, findings: short([first, gone, last]), targets, alerts: [] });
      const kept = await judge({ ...day, state: before.kept() }, NOW + DAY);
      expect(kept.unread).toEqual([{ name: REDIS, why: WHY, carried: 0 }]);
      // Redis in both files, the old one read today: its findings are its own, and the new item inherits none.
      const both = await judge(
        {
          ...sources,
          findings: [first, fixable, unfixed, last],
          targets: [LOCKFILE, redis, moved, IMAGE],
          state: (await judge({ ...read, alerts: [] })).kept(),
        },
        NOW + DAY,
      );
      expect(both.unread).toEqual([{ name: REDIS, why: WHY, carried: 0 }]);
    });
  });
});

describe('a day’s moves.json', () => {
  const chart = {
    repo: 'https://charts.example.test',
    chart: 'example',
    version: '13.2.7',
    release: 'example',
    values: [],
  };
  const SIDECAR = 'quay.io/example/sidecar:2.11.2';
  const inChart: ReadTarget = {
    key: 'chart example quay.io/example/sidecar',
    kind: 'chart',
    file: 'deploy/base/example.yaml',
    label: SIDECAR,
    image: SIDECAR,
    chart,
    name: 'example',
    line: 14,
  };
  const COREDNS = 'docker.io/rancher/mirrored-coredns-coredns:1.14.5';
  const inK3s: ReadTarget = {
    key: 'k3s rancher/mirrored-coredns-coredns',
    kind: 'k3s-release',
    file: 'deploy/k3d/cluster.yaml',
    label: COREDNS,
    image: COREDNS,
    list: 'https://github.com/k3s-io/k3s/releases/download/v1.37.2%2Bk3s1/k3s-images.txt',
    name: 'k3s v1.37.2+k3s1',
    line: 3,
  };
  const sidecar = os({ item: inChart.key, file: inChart.file, line: 14, label: SIDECAR, listed: 'example' });
  const coredns = (advisory: string) =>
    os({ item: inK3s.key, file: inK3s.file, line: 3, label: COREDNS, listed: inK3s.name, advisory });
  const render = (tag: string) => `spec:\n  containers:\n    - image: quay.io/example/sidecar:${tag}\n`;
  const k3s = (tag: string, published: string) => ({
    published,
    images: [`docker.io/rancher/mirrored-coredns-coredns:${tag}`],
  });
  /** One day with a move of each kind: a package in two versions, an image, a chart to a later major, k3s. */
  const day = (over: Partial<World> = {}) =>
    judge({
      findings: [
        npm({ installed: '1.0.0, 2.0.0', fixed: '1.0.1, 2.0.3' }),
        os(),
        sidecar,
        coredns('CVE-2099-20050'),
        coredns('CVE-2099-20051'),
      ],
      targets: [LOCKFILE, IMAGE, inChart, inK3s],
      alerts: [],
      published: { 'example-a@1.0.1': '2025-01-01T00:00:00Z', 'example-a@2.0.3': '2025-02-01T00:00:00Z' },
      tags: {
        node: ['24.22.1-trixie-slim', '24.100.0-trixie-slim', '24.23.0-trixie-slim', '24.23.0-alpine3.24'],
        'rancher/k3s': ['v1.37.2-k3s1', 'v1.37.2-k3s10', 'v1.37.2-k3s2', 'v1.38.0-k3s1'],
      },
      images: {
        'node:24.100.0-trixie-slim': imageReport('2026-11-01T00:00:00Z'),
        'quay.io/example/sidecar:2.14.1': imageReport('2026-10-01T00:00:00Z', [sidecar]),
        'quay.io/example/sidecar:2.14.3': imageReport('2026-10-15T00:00:00Z'),
        'docker.io/rancher/mirrored-coredns-coredns:1.14.6': imageReport('2026-10-01T00:00:00Z', [
          coredns('CVE-2099-20051'),
        ]),
        'docker.io/rancher/mirrored-coredns-coredns:1.14.7': imageReport('2026-10-02T00:00:00Z'),
      },
      charts: {
        example: [
          { version: '13.7.0', created: '2026-10-05T00:00:00Z' },
          { version: '14.3.1', created: '2026-10-20T00:00:00Z' },
        ],
      },
      renders: { 'example@13.7.0': render('2.14.1'), 'example@14.3.1': render('2.14.3') },
      k3s: {
        'v1.37.2+k3s2': k3s('1.14.6', '2026-10-10T00:00:00Z'),
        'v1.37.2+k3s10': k3s('1.14.7', '2026-10-12T00:00:00Z'),
      },
      kubeVersion: '1.37.2',
      ...over,
    });
  const context = { repository: REPOSITORY, app: false, now: NOW };

  it('is the recorded file, byte for byte (fixtures/moves.json)', async () => {
    const { judged, rows } = await day();
    const list = moves(judged, context);
    const { counts, bySeverity } = verdict(rows, false, list);
    const file = movesFile(list, context, '19234567890', [], counts, bySeverity);
    expect(`${JSON.stringify(file, null, 2)}\n`).toBe(
      readFileSync(new URL('./fixtures/moves.json', import.meta.url), 'utf-8'),
    );
  });

  it('says what waits beside the moves: nothing on the recorded day, and each fix whose content is first seen that day', async () => {
    const recorded = readFileSync(new URL('./fixtures/moves.json', import.meta.url), 'utf-8');
    const written = async (over: Partial<World> = {}) => {
      const { judged, rows, held } = await day(over);
      const list = moves(judged, context);
      const { counts, bySeverity } = verdict(rows, false, list);
      return movesFile(list, context, '19234567890', [], counts, bySeverity, undefined, waiting(judged, held));
    };
    // With nothing waiting the list is there and empty, and the rest of the file is the recorded one.
    const { waiting: none, ...rest } = await written();
    expect(none).toEqual([]);
    expect(`${JSON.stringify(rest, null, 2)}\n`).toBe(recorded);
    // The state names each waiting result's place in that list, and none for a result that does not wait.
    const first = await day({ policy });
    const places = first.judged.map((_, index) => (first.held[index] ? 7 : undefined));
    const findings = first.judged.map((each) => each.finding);
    const state = stateOf(REPOSITORY, '1', first.rows, findings, [], [], places);
    expect(state.findings.map((each) => each.waiting)).toEqual([undefined, 7, 7, undefined, undefined]);
    const key = Buffer.alloc(32, 7);
    expect(open(seal(state, key), key, REPOSITORY, '1').findings.map((each) => each.waiting)).toEqual(
      state.findings.map((each) => each.waiting),
    );
    // Under the policy's day for content, with no state: the image's fix and the chart's wait, and are no moves.
    const file = await written({ policy });
    expect(file.moves.map((move) => move.name)).toEqual(['k3s', 'a package in `pnpm-lock.yaml`']);
    const high = { CRITICAL: 0, HIGH: 1, MEDIUM: 0, LOW: 0, UNKNOWN: 0 };
    expect(file.waiting).toEqual([
      {
        name: 'example',
        pins: [{ file: 'deploy/base/example.yaml', line: 14 }],
        from: '13.2.7',
        lockfile: false,
        why: 'content',
        to: 'chart example 14.3.1 (a major)',
        // A major that clears no Critical: fourteen days.
        until: '2026-11-24T02:30:00Z',
        clears: high,
      },
      {
        name: 'node',
        pins: [{ file: '.devcontainer/Dockerfile', line: 2 }],
        from: '24.22.1-trixie-slim',
        lockfile: false,
        why: 'content',
        to: `image 24.100.0-trixie-slim@sha256:${'d'.repeat(64)}`,
        // A High: three.
        until: '2026-11-13T02:30:00Z',
        clears: high,
      },
    ]);
    // The state the scan seals bears that list out, as the GitHub worker reads the two (scanning.ts's `joined`): each
    // result's place, and for each pin the target a result of it waits for and that target's day.
    const order = waiting(first.judged, first.held);
    const at = new Map(order.flatMap((each, index) => each.results.map((result) => [result, index + 1] as const)));
    const tags = new Map(
      moves(first.judged, context).flatMap((move, index) =>
        move.results.map((result) => [result, { index: index + 1, run: '19234567890' }] as const),
      ),
    );
    const sealed = stateOf(
      REPOSITORY,
      '19234567890',
      first.rows,
      first.judged.map((each) => ({ ...each.finding, move: tags.get(fingerprint(each.finding)) })),
      [],
      first.waits,
      first.judged.map((each) => at.get(fingerprint(each.finding))),
    );
    const run = { id: 19234567890 } as ScanRun;
    const again = () => JSON.parse(JSON.stringify(file)) as typeof file;
    expect(joined(REPOSITORY, run, again(), sealed).waiting?.map((each) => each.findings.length)).toEqual([1, 1]);
    // And no other target, and no other day.
    const [chart, image] = file.waiting ?? [];
    const moved = { ...again(), waiting: [{ ...chart, to: 'chart example 14.3.2 (a major)' }, image] } as typeof file;
    expect(() => joined(REPOSITORY, run, moved, sealed)).toThrow(/place 1 waits for a target, or until a day/);
    const later = { ...again(), waiting: [chart, { ...image, until: '2026-11-12T02:30:00Z' }] } as typeof file;
    expect(() => joined(REPOSITORY, run, later, sealed)).toThrow(/place 2 waits for a target, or until a day/);
  });

  it('writes each move’s days, those the scan held its target for, which a reader takes as written', async () => {
    const run = { id: 19234567890 } as ScanRun;
    /** A day's moves, its file, and the file's days as a reader gives them with the state the scan seals. */
    const written = async (over: Partial<World> = {}) => {
      const { judged, rows } = await day(over);
      const list = moves(judged, context);
      const { counts, bySeverity } = verdict(rows, false, list);
      const file = movesFile(list, context, '19234567890', [], counts, bySeverity);
      const tags = new Map(
        list.flatMap((move, index) =>
          move.results.map((result) => [result, { index: index + 1, run: '19234567890' }] as const),
        ),
      );
      const sealed = stateOf(
        REPOSITORY,
        '19234567890',
        rows,
        judged.map((each) => ({ ...each.finding, move: tags.get(fingerprint(each.finding)) })),
      );
      const read = (given: typeof file) => joined(REPOSITORY, run, given, sealed).moves.map((move) => move.days);
      return { list, file, read };
    };
    // The recorded day is judged by a table with no waits: the scan held nothing, and each move says so, read as written.
    const unwaited = await written();
    expect(unwaited.list.map((move) => [move.name, move.days])).toEqual([
      ['k3s', 0],
      ['example', 0],
      ['example-a', 0],
      ['node', 0],
    ]);
    expect(unwaited.read(unwaited.file)).toEqual([0, 0, 0, 0]);
    // By the policy's table, a release and a package that have waited are held a High's three days; the image and
    // the chart, whose content the scan first sees today, are no move yet.
    const held = await written({ policy });
    expect(held.list.map((move) => [move.name, move.days])).toEqual([
      ['k3s', 3],
      ['example-a', 3],
    ]);
    expect(held.file.moves.map((move) => move.days)).toEqual([3, 3]);
    expect(held.read(held.file)).toEqual([3, 3]);
    // A file from before the scan wrote them: here the reader's rule over the state's findings gives the same days.
    const dayless = { ...held.file, moves: held.file.moves.map(({ days: _, ...move }) => move) };
    expect(held.read(dayless)).toEqual([3, 3]);
    // The days follow the table the scan judged by, and a reader works none out where they are written.
    const other = await written({ policy: { ...policy, WAITS: { ...policy.WAITS, high: 2 } } });
    expect(other.read(other.file)).toEqual([2, 2]);
  });

  it('marks a chart’s later major a major whether or not its pinned version is written with a v', async () => {
    const pinned = { ...inChart, chart: { ...chart, version: 'v13.2.7' } };
    const { fixes } = await day({ targets: [LOCKFILE, IMAGE, pinned, inK3s] });
    expect(fixes[2]?.target).toEqual({ kind: 'chart', chart: 'example', version: '14.3.1', major: true });
  });
});

describe('the waits, on the table as it is', () => {
  const MINUTE = 60_000;
  const SLACK = policy.WAITS.slackHours * 3_600_000;
  const RELEASED = '2026-11-01T00:00:00Z';
  const LANES = [
    ['CRITICAL', policy.WAITS.critical],
    ['HIGH', policy.WAITS.high],
    ['MEDIUM', policy.WAITS.other],
    ['LOW', policy.WAITS.other],
  ] as const;
  type Rated = Pick<Finding, 'severity' | 'publisher'>;
  const known = (...findings: Finding[]) => findings.map((each) => alertOf(each, '2026-10-01T00:00:00Z'));
  const DIGEST = `sha256:${'d'.repeat(64)}`;

  /** A release with a day of its own: no fix a minute before its days are up, and the fix from that day on. */
  const dated = async (world: World, target: Target, days: number, label: string) => {
    const ends = at(RELEASED) + days * DAY;
    const before = await judge({ ...world, policy }, ends - MINUTE);
    expect(before.fixes[0], label).toBeUndefined();
    expect(before.rows[0], label).toMatchObject({ installable: ends, bucket: 'none' });
    const after = await judge({ ...world, policy }, ends);
    expect(after.fixes[0], label).toEqual({ target, day: ends });
  };
  /** Content the scan dates by its own first sight, today: the same, its days counted from then, less the slack. */
  const sighted = async (world: World, target: Target, days: number, label: string) => {
    const ends = NOW + days * DAY - SLACK;
    const first = await judge({ ...world, policy });
    expect(first.fixes[0], label).toBeUndefined();
    expect(first.rows[0], label).toMatchObject({ installable: ends, bucket: 'none' });
    const { alerts: _, ...rest } = world;
    const before = await judge({ ...rest, state: first.kept(), policy }, ends - MINUTE);
    expect(before.fixes[0], label).toBeUndefined();
    const after = await judge({ ...rest, state: first.kept(), policy }, ends);
    expect(after.fixes[0], label).toEqual({ target, day: ends });
  };

  // One world for each kind of pin, its one finding rated as given, its fix released on the 1st.
  const packageWorld = (rated: Rated, over: Partial<Finding> = {}): World => {
    const finding = npm({ ...rated, ...over });
    const fixed = finding.fixed ?? '';
    return { findings: [finding], alerts: known(finding), published: { [`example-a@${fixed}`]: RELEASED } };
  };
  const nodeWorld = (rated: Rated): World => {
    const finding: Finding = { ...os(rated), type: 'node', package: 'node', installed: '24.22.0', fixed: '^24.22.1' };
    return {
      findings: [finding],
      alerts: known(finding),
      files: { 'mise.toml': '[settings]\nminimum_release_age = "3d"\n\n[tools]\nnode = "24.22.0"\n' },
      releases: [{ version: 'v24.22.1', date: RELEASED.slice(0, 10) }],
    };
  };
  const OURS = `ghcr.io/the-roganator/cv-software-factory/factory-runner@sha256:${'1'.repeat(64)}`;
  const ours: ReadTarget = {
    key: 'ours runner',
    kind: 'ours',
    file: 'deploy/overlays/local/runner-image/kustomization.yaml',
    label: OURS,
    image: OURS,
  };
  const toolWorld = (rated: Rated, releases: { version: string; published: string }[]): World => {
    const finding = os({
      ...rated,
      item: ours.key,
      file: ours.file,
      label: OURS,
      type: 'node-pkg',
      package: 'example-bundled',
      path: 'opt/pnpm/dist/index.js',
    });
    return {
      findings: [finding],
      targets: [ours],
      alerts: known(finding),
      files: {
        'mise.lock': '[[tools.pnpm]]\nversion = "12.16.1"\nbackend = "aqua:pnpm/pnpm"\n',
        'mise.toml': '[settings]\nminimum_release_age = "3d"\n\n[tools]\npnpm = "12"\n',
        'apps/factory-runner/Dockerfile': 'FROM node:24.22.1-trixie-slim AS base\n',
      },
      toolReleases: { pnpm: releases },
      toolReports: Object.fromEntries(
        releases.map((each) => [`pnpm@${each.version}`, imageReport('1970-01-01T00:00:00Z')]),
      ),
    };
  };
  const K3S = 'rancher/k3s:v1.37.1-k3s1';
  const k3sTarget: ReadTarget = {
    key: 'k3s rancher/k3s',
    kind: 'k3s',
    name: K3S,
    file: 'deploy/k3d/cluster.yaml',
    line: 9,
    label: K3S,
    image: K3S,
  };
  /** k3s's node image, with a release of its line published each day given, none with the finding. */
  const k3sWorld = (rated: Rated, published: Record<string, string>): World => {
    const finding = os({
      ...rated,
      item: k3sTarget.key,
      file: k3sTarget.file,
      line: 9,
      label: K3S,
      listed: K3S,
      type: 'gobinary',
      package: 'stdlib',
    });
    const tag = (release: string) => release.replace('+', '-');
    return {
      findings: [finding],
      targets: [k3sTarget],
      alerts: known(finding),
      tags: { 'rancher/k3s': ['v1.37.1-k3s1', ...Object.keys(published).map(tag)] },
      k3s: Object.fromEntries(
        Object.entries(published).map(([release, day]) => [release, { published: day, images: [] }]),
      ),
      images: Object.fromEntries(
        Object.entries(published).map(([release, day]) => [`rancher/k3s:${tag(release)}`, imageReport(day)]),
      ),
    };
  };
  const SHIPPED = 'rancher/mirrored-metrics-server:v0.8.9';
  const shippedTarget: ReadTarget = {
    key: 'k3s rancher/mirrored-metrics-server',
    kind: 'k3s-release',
    file: 'deploy/k3d/cluster.yaml',
    label: SHIPPED,
    image: SHIPPED,
    list: 'https://github.com/k3s-io/k3s/releases/download/v1.37.1%2Bk3s1/k3s-images.txt',
  };
  const shippedWorld = (rated: Rated): World => {
    const finding = os({
      ...rated,
      item: shippedTarget.key,
      file: shippedTarget.file,
      label: SHIPPED,
      listed: 'k3s v1.37.1+k3s1',
      type: 'gobinary',
      package: 'example.org/x',
    });
    return {
      findings: [finding],
      targets: [shippedTarget],
      alerts: known(finding),
      tags: { 'rancher/k3s': ['v1.37.1-k3s1', 'v1.37.2-k3s1'] },
      k3s: { 'v1.37.2+k3s1': { published: RELEASED, images: ['rancher/mirrored-metrics-server:v0.9.0'] } },
      images: { 'rancher/mirrored-metrics-server:v0.9.0': imageReport('2026-10-30T00:00:00Z') },
    };
  };
  const imageWorld = (...findings: Finding[]): World => ({
    findings,
    alerts: known(...findings),
    tags: { node: ['24.22.1-trixie-slim', '24.23.0-trixie-slim'] },
    // Its publisher says it was made long ago: its days count from the scan's first sight.
    images: { 'node:24.23.0-trixie-slim': imageReport('2026-09-01T00:00:00Z') },
  });
  const IMAGE_FIX: Target = { kind: 'image', tag: '24.23.0-trixie-slim', digest: DIGEST };
  const SIDECAR = 'quay.io/example/sidecar:2.11.2';
  const chartTarget: ReadTarget = {
    key: 'chart example quay.io/example/sidecar',
    kind: 'chart',
    file: 'deploy/base/example.yaml',
    label: SIDECAR,
    image: SIDECAR,
    chart: { repo: 'https://charts.example.test', chart: 'example', version: '13.2.7', release: 'example', values: [] },
  };
  /** A chart whose one later version, long published, runs an image without the finding. */
  const chartWorld = (rated: Rated, version: string): World => {
    const finding = os({
      ...rated,
      item: chartTarget.key,
      file: chartTarget.file,
      line: 14,
      label: SIDECAR,
      listed: 'example',
    });
    return {
      findings: [finding],
      targets: [chartTarget],
      alerts: known(finding),
      charts: {
        example: [
          { version: '13.2.7', created: '2026-09-01T00:00:00Z' },
          { version, created: '2026-09-20T00:00:00Z' },
        ],
      },
      renders: { [`example@${version}`]: 'spec:\n  containers:\n    - image: quay.io/example/sidecar:2.14.3\n' },
      images: { 'quay.io/example/sidecar:2.14.3': imageReport('2026-09-15T00:00:00Z') },
      kubeVersion: '1.37.2',
    };
  };

  for (const [severity, days] of LANES) {
    const rated = { severity };
    it(`holds a fix that clears a ${severity.toLowerCase()} ${days} ${days === 1 ? 'day' : 'days'}, for every kind of pin`, async () => {
      await dated(packageWorld(rated), { kind: 'version', versions: ['1.0.1'] }, days, 'a package');
      await dated(
        toolWorld(rated, [{ version: '12.17.0', published: RELEASED }]),
        { kind: 'tool', tool: 'pnpm', version: '12.17.0' },
        days,
        'a tool',
      );
      const k3s: Target = { kind: 'k3s', release: 'v1.37.2+k3s1' };
      await dated(k3sWorld(rated, { 'v1.37.2+k3s1': RELEASED }), k3s, days, 'k3s');
      await dated(shippedWorld(rated), k3s, days, 'an image k3s ships');
      await sighted(imageWorld(os(rated)), IMAGE_FIX, days, 'an image');
      const chart: Target = { kind: 'chart', chart: 'example', version: '13.7.0', major: false };
      await sighted(chartWorld(rated, '13.7.0'), chart, days, 'a chart');
      // Node's own advisory, by the rating Node gives it.
      await dated(nodeWorld(rated), { kind: 'version', versions: ['24.22.1'] }, days, 'Node');
    });
  }

  it('holds a fix across a major fourteen days, and a Critical’s one', async () => {
    const across = { installed: '1.0.0', fixed: '2.0.0' };
    const version: Target = { kind: 'version', versions: ['2.0.0'] };
    const chart: Target = { kind: 'chart', chart: 'example', version: '14.3.1', major: true };
    for (const severity of ['HIGH', 'MEDIUM'] as const) {
      await dated(packageWorld({ severity }, across), version, policy.WAITS.major, `a package, ${severity}`);
      await sighted(chartWorld({ severity }, '14.3.1'), chart, policy.WAITS.major, `a chart, ${severity}`);
    }
    await dated(packageWorld({ severity: 'CRITICAL' }, across), version, policy.WAITS.critical, 'a package');
    await sighted(chartWorld({ severity: 'CRITICAL' }, '14.3.1'), chart, policy.WAITS.critical, 'a chart');
    expect(policy.WAITS).toMatchObject({ critical: 1, high: 3, other: 7, major: 14 });
  });

  it('counts a major as the move names it, so the wait and the move’s `major` are one rule: Node’s fix on an image whose tag is no version', async () => {
    // moves.ts's `isMajor` reads what the pin holds: a tag that names no version has no major to stay on, so the move
    // is named a major, and waits a major's days.
    const DISTROLESS = `gcr.io/distroless/nodejs24-debian13:nonroot@sha256:${'e'.repeat(64)}`;
    const target: ReadTarget = {
      ...IMAGE,
      key: 'Dockerfile distroless',
      file: 'Dockerfile',
      label: DISTROLESS,
      image: DISTROLESS,
    };
    const world = nodeWorld({ severity: 'HIGH' });
    const [node] = world.findings;
    const finding = {
      ...(node as Finding),
      item: target.key,
      file: target.file,
      label: DISTROLESS,
      listed: DISTROLESS,
    };
    const moved = { ...world, findings: [finding], targets: [target], alerts: known(finding) };
    const fix: Target = { kind: 'version', versions: ['24.22.1'] };
    await dated(moved, fix, policy.WAITS.major, 'a tag that is no version');
    const ends = at(RELEASED) + policy.WAITS.major * DAY;
    const { judged } = await judge({ ...moved, policy }, ends);
    expect(moves(judged, { repository: REPOSITORY, app: false, now: ends })[0]).toMatchObject({ major: true });
    // A Critical's fix waits its one day, a major or not.
    const critical = { ...finding, severity: 'CRITICAL' as const };
    await dated({ ...moved, findings: [critical], alerts: known(critical) }, fix, policy.WAITS.critical, 'a Critical');
    // On a tag of Node's own major it is no major: a High's three days.
    await dated(nodeWorld({ severity: 'HIGH' }), fix, policy.WAITS.high, 'a tag of the same major');
  });

  it('picks a finding’s lane by the rating the scan reports for it, which the state keeps, and its deadline by the higher of that and the publisher’s', async () => {
    // The two are the advisory source's one rating in every report Trivy gives; where a finding has both, the lane
    // is the reported one's, which is the field the pin step and the review gate read from the state.
    const rated: Rated = { severity: 'HIGH', publisher: 'CRITICAL' };
    await dated(packageWorld(rated), { kind: 'version', versions: ['1.0.1'] }, policy.WAITS.high, 'a package');
    const ends = at(RELEASED) + policy.WAITS.high * DAY;
    const run = await judge({ ...packageWorld(rated), policy }, ends);
    expect(run.rows[0]).toMatchObject({ severity: 'CRITICAL', due: ends + DAYS.CRITICAL * DAY });
    expect(run.kept().findings[0]).toMatchObject({ severity: 'HIGH', publisher: 'CRITICAL' });
    expect(policy.waitDays([run.kept().findings[0]?.severity ?? ''], false)).toBe(policy.WAITS.high);
  });

  it('gives an image’s release the days of the worst finding it clears, an excepted one counting for nothing', async () => {
    const medium = os({ severity: 'MEDIUM' });
    const critical = os({ severity: 'CRITICAL', advisory: 'CVE-2099-20090' });
    await sighted(imageWorld(medium, critical), IMAGE_FIX, policy.WAITS.critical, 'with a Critical');
    await sighted({ ...imageWorld(medium, critical), excepted: [critical] }, IMAGE_FIX, policy.WAITS.other, 'excepted');
  });

  describe('for a package, whose findings each have a first fixed version', () => {
    const SECOND = '2026-11-03T00:00:00Z';
    const world = (older: Finding['severity'], newer: Finding['severity']): World => {
      const findings = [
        npm({ severity: older, fixed: '1.0.1' }),
        npm({ severity: newer, fixed: '1.0.2', advisory: 'CVE-2099-20091' }),
      ];
      return {
        findings,
        alerts: known(...findings),
        published: { 'example-a@1.0.1': RELEASED, 'example-a@1.0.2': SECOND },
        policy,
      };
    };
    const day = (from: string, days: number) => at(from) + days * DAY;

    it('lets a Medium an older version fixes ride a Critical’s newer one, either side of that one’s day', async () => {
      const ends = day(SECOND, policy.WAITS.critical);
      const before = await judge(world('MEDIUM', 'CRITICAL'), ends - MINUTE);
      expect(before.fixes).toEqual([undefined, undefined]);
      const after = await judge(world('MEDIUM', 'CRITICAL'), ends);
      expect(after.fixes).toEqual([
        { target: { kind: 'version', versions: ['1.0.1'] }, day: ends },
        { target: { kind: 'version', versions: ['1.0.2'] }, day: ends },
      ]);
    });

    it('does not shorten the wait of a Medium only a newer version fixes: that version waits its seven days', async () => {
      const first = day(RELEASED, policy.WAITS.critical);
      const second = day(SECOND, policy.WAITS.other);
      const early = await judge(world('CRITICAL', 'MEDIUM'), second - MINUTE);
      expect(early.fixes).toEqual([{ target: { kind: 'version', versions: ['1.0.1'] }, day: first }, undefined]);
      expect(early.rows[1]?.installable).toBe(second);
      const late = await judge(world('CRITICAL', 'MEDIUM'), second);
      expect(late.fixes[1]).toEqual({ target: { kind: 'version', versions: ['1.0.2'] }, day: second });
      // The move says what its target was held for: a day while it is the Critical's own fix, and seven once it is
      // the newer version, which clears the Critical too and was never on its lane.
      const listed = (judged: Judged[], now: number) =>
        moves(judged, { repository: REPOSITORY, app: false, now }).map((move) => [
          move.to && targetText(move.to),
          move.clears.CRITICAL,
          move.days,
        ]);
      expect(listed(early.judged, second - MINUTE)).toEqual([['version 1.0.1', 1, policy.WAITS.critical]]);
      expect(listed(late.judged, second)).toEqual([['version 1.0.2', 1, policy.WAITS.other]]);
      // Where the newer version is the Critical's own fix, it was held a day, and the move says a day.
      const ends = day(SECOND, policy.WAITS.critical);
      const urgent = await judge(world('MEDIUM', 'CRITICAL'), ends);
      expect(listed(urgent.judged, ends)).toEqual([['version 1.0.2', 1, policy.WAITS.critical]]);
    });
  });

  describe('a tool or k3s that releases faster than a fix’s days', () => {
    /** A release every day of the fortnight to the 10th, newest first: none is ever seven days old and the newest. */
    const daily = (name: (minor: number) => string) =>
      Array.from({ length: 14 }, (_, back) => ({
        version: name(30 - back),
        published: new Date(at('2026-11-10T00:00:00Z') - back * DAY).toISOString(),
      }));

    it('takes the newest release of a tool that has waited, and where none has, the oldest, whose day can only come', async () => {
      const rated: Rated = { severity: 'MEDIUM' };
      const releases = daily((minor) => `12.${minor}.0`);
      // The newest seven days old was released on the 3rd: 12.23.0.
      const { fixes } = await judge({ ...toolWorld(rated, releases), policy });
      expect(fixes[0]).toEqual({
        target: { kind: 'tool', tool: 'pnpm', version: '12.23.0' },
        day: at('2026-11-10T00:00:00Z'),
      });
      // With every release inside its days, it waits for the oldest, and is not put off by each day's newer one.
      const young = releases.slice(0, 5);
      const waits = await judge({ ...toolWorld(rated, young), policy });
      expect(waits.fixes[0]).toBeUndefined();
      expect(waits.rows[0]?.installable).toBe(at('2026-11-13T00:00:00Z'));
      const next = { version: '12.31.0', published: '2026-11-11T00:00:00Z' };
      const tomorrow = await judge({ ...toolWorld(rated, [next, ...young]), policy }, NOW + DAY);
      expect(tomorrow.rows[0]?.installable).toBe(at('2026-11-13T00:00:00Z'));
      const due = await judge({ ...toolWorld(rated, [next, ...young]), policy }, at('2026-11-13T00:00:00Z'));
      expect(due.fixes[0]?.target).toEqual({ kind: 'tool', tool: 'pnpm', version: '12.26.0' });
    });

    it('finds a Critical’s fix a day old behind a run of younger releases that still have the finding', async () => {
      // Four releases three days old, each with the finding, and one two days old without it: read by the longest
      // wait alone, the four oldest of the week would be all that is tried.
      const rated: Rated = { severity: 'CRITICAL' };
      const three = '2026-11-07T00:00:00Z';
      const releases = [
        { version: '12.18.0', published: '2026-11-08T00:00:00Z' },
        ...['12.17.3', '12.17.2', '12.17.1', '12.17.0'].map((version) => ({ version, published: three })),
      ];
      const world = toolWorld(rated, releases);
      const [finding] = world.findings;
      const still = imageReport('1970-01-01T00:00:00Z', [finding as Finding]);
      const toolReports = Object.fromEntries(
        releases.map((each) => [
          `pnpm@${each.version}`,
          each.version === '12.18.0' ? imageReport('1970-01-01T00:00:00Z') : still,
        ]),
      );
      const { fixes } = await judge({ ...world, toolReports, policy });
      expect(fixes[0]).toEqual({
        target: { kind: 'tool', tool: 'pnpm', version: '12.18.0' },
        day: at('2026-11-09T00:00:00Z'),
      });
    });

    it('does the same for k3s’s fix', async () => {
      const rated: Rated = { severity: 'MEDIUM' };
      const releases = daily((build) => `v1.37.1+k3s${build}`);
      const world = (of: typeof releases) =>
        k3sWorld(rated, Object.fromEntries(of.map((each) => [each.version, each.published])));
      const { fixes } = await judge({ ...world(releases), policy });
      expect(fixes[0]).toEqual({ target: { kind: 'k3s', release: 'v1.37.1+k3s23' }, day: at('2026-11-10T00:00:00Z') });
      const waits = await judge({ ...world(releases.slice(0, 5)), policy });
      expect(waits.fixes[0]).toBeUndefined();
      expect(waits.rows[0]?.installable).toBe(at('2026-11-13T00:00:00Z'));
    });
  });

  describe('an image’s stand-in, an older digest of the tag the state saw', () => {
    const NEWEST = 'node:24.23.0-trixie-slim';
    const digest = (letter: string) => `sha256:${letter.repeat(64)}`;
    const serving = (letter: string, findings: Finding[], state?: State): World => {
      const { alerts, ...world } = imageWorld(...findings);
      return {
        ...world,
        ...(state ? { state } : { alerts: alerts ?? [] }),
        digests: { [NEWEST]: digest(letter) },
        policy,
      };
    };
    const high = os({ severity: 'HIGH' });
    const critical = os({ severity: 'CRITICAL', advisory: 'CVE-2099-20092' });

    it('is held to the pin’s days: a digest seen under a Critical’s one day waits a High’s three once the pin’s worst is a High', async () => {
      // Day 0: a Critical and a High, and digest c first seen. Day 1: the Critical is gone from the pin, and the tag
      // is pushed again.
      const day0 = await judge(serving('c', [high, critical]));
      const day1 = await judge(serving('d', [high], day0.kept()), NOW + DAY);
      expect(day1.fixes).toEqual([undefined]);
      const ends = NOW + policy.WAITS.high * DAY - SLACK;
      expect((await judge(serving('d', [high], day0.kept()), ends - MINUTE)).fixes).toEqual([undefined]);
      const due = await judge(serving('d', [high], day0.kept()), ends);
      expect(due.fixes[0]).toEqual({
        target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('c') },
        day: ends,
      });
    });

    it('is never shortened: a digest seen under a High’s three days keeps them when a Critical arrives, and today’s own content waits the one', async () => {
      const day0 = await judge(serving('c', [high]));
      // Day 1: a Critical arrives on the pin, and the tag is pushed again: neither digest has waited.
      const day1 = await judge(serving('d', [high, critical], day0.kept()), NOW + DAY);
      expect(day1.fixes).toEqual([undefined, undefined]);
      // Day 2: today's own, digest d, has waited a Critical's day; digest c is still inside the days it was given.
      const day2 = await judge(serving('d', [high, critical], day1.kept()), NOW + 2 * DAY);
      const fix = {
        target: { kind: 'image', tag: '24.23.0-trixie-slim', digest: digest('d') },
        day: NOW + DAY + policy.WAITS.critical * DAY - SLACK,
      };
      expect(day2.fixes).toEqual([fix, fix]);
    });
  });

  describe('a new High or Critical whose fix is inside its wait when it is first seen', () => {
    const TODAY = '2026-11-10T04:25:00Z';
    const finding = npm({ severity: 'HIGH' });
    /** Day 1, the finding first seen with its fix a day old; then each day after, from the state of the day before. */
    const days = async (published: string, count: number, seen = TODAY) => {
      const world: World = { findings: [finding], published: { 'example-a@1.0.1': published }, policy };
      const runs = [await judge({ ...world, alerts: [alertOf(finding, seen)] })];
      for (let day = 1; day < count; day++)
        runs.push(await judge({ ...world, state: runs.at(-1)?.kept() as State }, NOW + day * DAY));
      return runs;
    };

    it('fails the run as new on the first run that finds the fix installable, and on no other', async () => {
      // Published on the 9th at 04:00: three days are up on the 12th, before that day's run.
      const runs = await days('2026-11-09T04:00:00Z', 4);
      expect(runs.map((run) => run.verdict.fresh)).toEqual([0, 0, 1, 0]);
      expect(runs.map((run) => run.verdict.waiting)).toEqual([1, 0, 0, 0]);
      expect(runs.map((run) => run.verdict.passes)).toEqual([true, true, false, true]);
      // Its move is new that day too, and the lines count a fix inside its wait apart from none.
      const third = runs[2] as (typeof runs)[number];
      expect(third.judged[0]?.firstSeenToday).toBe(true);
      const [move] = moves(third.judged, { repository: REPOSITORY, app: false, now: NOW + 2 * DAY });
      expect(move?.newToday).toBe(1);
      expect(runs[0]?.verdict.lines[1]).toContain('no fix 1; 1 of those with no fix have one inside its wait.');
    });

    it('fails nothing as new for one known before its fix was released: its deadline alone', async () => {
      const runs = await days('2026-11-09T04:00:00Z', 4, '2026-11-01T00:00:00Z');
      expect(runs.map((run) => run.verdict.fresh)).toEqual([0, 0, 0, 0]);
      expect(runs[2]?.rows[0]).toMatchObject({ bucket: 'week', firstSeenToday: false });
    });

    it('is not new on day 2 where its fix was out of its wait when it was first seen, and day 1 had none because its source did not answer', async () => {
      // npm did not answer on day 1, so the finding, new that day, had no fix; its fix is a year old.
      const first = await judge({ findings: [finding], alerts: [alertOf(finding, TODAY)], policy });
      expect(first.rows[0]).toMatchObject({ firstSeenToday: true, bucket: 'none' });
      const second = await judge(
        { findings: [finding], published: { 'example-a@1.0.1': '2025-11-01T00:00:00Z' }, state: first.kept(), policy },
        NOW + DAY,
      );
      expect(second.fixes[0]?.day).toBe(at('2025-11-04T00:00:00Z'));
      expect(second.verdict.fresh).toBe(0);
      expect(second.judged[0]?.firstSeenToday).toBe(false);
    });

    it('counts, for a finding that rides another’s move, the wait of the release it rides: new either side of that release’s day', async () => {
      // A High a version of the 1st fixes, which a Critical's version of the 9th reaches: it is installable with that
      // one, a day on, and the wait it was first seen inside is that one's.
      const rides = npm({ severity: 'HIGH', fixed: '1.0.1' });
      const critical = npm({ severity: 'CRITICAL', fixed: '1.0.2', advisory: 'CVE-2099-20093' });
      const world = (first: string): World => ({
        findings: [rides, critical],
        published: { 'example-a@1.0.1': first, 'example-a@1.0.2': '2026-11-09T12:00:00Z' },
        policy,
      });
      const seen = (when: string) => [alertOf(rides, when), alertOf(critical, '2026-10-01T00:00:00Z')];
      // First seen on the 10th, inside the wait of the release it rides (the 9th at 12:00 to the 10th at 12:00).
      const published = '2026-11-09T08:00:00Z';
      const inside = await judge({ ...world(published), alerts: seen(TODAY) });
      expect(inside.fixes).toEqual([undefined, undefined]);
      const out = await judge({ ...world(published), state: inside.kept() }, NOW + DAY);
      expect(out.fixes[0]?.day).toBe(at('2026-11-10T12:00:00Z'));
      expect(out.rows[0]?.fixNew).toBe(true);
      expect(out.verdict.fresh).toBe(1);
      // First seen on the 9th at 09:00, before that release was published: known before the wait it rides began, though
      // inside the three days of its own version, which never governed its day.
      const before = await judge({ ...world(published), alerts: seen('2026-11-09T09:00:00Z') });
      const later = await judge({ ...world(published), state: before.kept() }, NOW + DAY);
      expect(later.fixes[0]?.day).toBe(at('2026-11-10T12:00:00Z'));
      expect(later.rows[0]?.fixNew).toBeUndefined();
      expect(later.verdict.fresh).toBe(0);
    });
  });

  describe('a fix inside its days', () => {
    it('is named in `waiting` by its pin, as content is, for a tool’s, k3s’s and Node’s, and never a package’s', async () => {
      const rated: Rated = { severity: 'HIGH' };
      const young = '2026-11-09T00:00:00Z';
      const until = '2026-11-12T00:00:00Z';
      const named = async (world: World) => {
        const { judged, held, waits } = await judge({ ...world, policy });
        return { waiting: waiting(judged, held).map(publicWaiting), waits };
      };
      const tool = await named(toolWorld(rated, [{ version: '12.17.0', published: young }]));
      expect(tool.waiting).toEqual([
        expect.objectContaining({ name: 'pnpm', from: '12.16.1', why: 'content', to: 'tool pnpm 12.17.0', until }),
      ]);
      expect(tool.waits[0]).toEqual([{ from: '12.16.1', target: 'tool pnpm 12.17.0', seen: young, day: until }]);
      const k3s = await named(k3sWorld(rated, { 'v1.37.2+k3s1': young }));
      expect(k3s.waiting).toEqual([
        expect.objectContaining({ name: 'k3s', why: 'content', to: 'k3s v1.37.2+k3s1', until }),
      ]);
      const node = await named({
        ...nodeWorld(rated),
        releases: [{ version: 'v24.22.1', date: young.slice(0, 10) }],
      });
      expect(node.waiting).toEqual([expect.objectContaining({ why: 'content', to: 'version 24.22.1', until })]);
      const pkg = await named({ ...packageWorld(rated), published: { 'example-a@1.0.1': young } });
      expect(pkg.waiting).toEqual([]);
      expect(pkg.waits).toEqual([undefined]);
    });

    it('is named in `waiting` to the end of its days, its last two hours too: the slack is a first sight’s alone', async () => {
      // A tool's release published three days less an hour ago: its registry's day, so it waits all three.
      const young = new Date(NOW - 3 * DAY + 3_600_000).toISOString().replace('.000Z', 'Z');
      const until = new Date(NOW + 3_600_000).toISOString().replace('.000Z', 'Z');
      const { judged, held } = await judge({
        ...toolWorld({ severity: 'HIGH' }, [{ version: '12.17.0', published: young }]),
        policy,
      });
      expect(waiting(judged, held).map(publicWaiting)).toEqual([
        expect.objectContaining({ name: 'pnpm', why: 'content', to: 'tool pnpm 12.17.0', until }),
      ]);
    });

    it('writes a file and a state their strict readers take: `readMovesFile`, `open` and `joined`', async () => {
      const world = toolWorld({ severity: 'HIGH' }, [{ version: '12.17.0', published: '2026-11-09T00:00:00Z' }]);
      const { judged, rows, held, waits } = await judge({ ...world, policy });
      const context = { repository: REPOSITORY, app: false, now: NOW };
      const list = moves(judged, context);
      const waitingList = waiting(judged, held);
      const { counts, bySeverity } = verdict(rows, false, list);
      const file = movesFile(list, context, '19234567890', [], counts, bySeverity, undefined, waitingList);
      const read = readMovesFile(JSON.parse(JSON.stringify(file)));
      if (!('file' in read)) throw new Error(`moves.json is refused at ${read.wrong.join(', ')}`);
      expect(read.file.waiting?.map((each) => each.to)).toEqual(['tool pnpm 12.17.0']);
      const places = judged.map((_, index) => (held[index] ? 1 : undefined));
      const state = stateOf(
        REPOSITORY,
        '19234567890',
        rows,
        judged.map((each) => each.finding),
        [],
        waits,
        places,
      );
      const key = Buffer.alloc(32, 7);
      const opened = open(seal(state, key), key, REPOSITORY, '19234567890');
      const run = { id: 19234567890 } as ScanRun;
      expect(joined(REPOSITORY, run, read.file, opened).waiting?.map((each) => each.findings.length)).toEqual([1]);
    });
  });
});
