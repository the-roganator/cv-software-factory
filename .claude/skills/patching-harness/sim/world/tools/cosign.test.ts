import { chmodSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { pathToFileURL } from 'node:url';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import { realTools } from '../../../../../../apps/factory/src/vulnerabilities/scan.ts';
import { cosignVerify, unsigned } from '../../../../../../scripts/review-gate.ts';
import type { SandboxFailed } from '../../../../../../scripts/sandbox.ts';
import { FAULTS } from '../faults.ts';
import { World } from '../world.ts';
import { ACTIONS_ISSUER, cosign, signerOnMain } from './cosign.ts';

const clock = { now: () => Date.parse('2026-12-01T12:00:00Z') };
const REPO = 'the-roganator/cv-software-factory-scratch';
const SHA = 'a'.repeat(40);
const IMAGE = `ghcr.io/${REPO}/factory`;
const sbom = (arch: string) => ({ spdxVersion: 'SPDX-2.3', name: `factory-${arch}`, packages: [{ name: 'node' }] });

function world() {
  const w = World.empty(clock);
  const made = w.buildOurs(`${IMAGE}:${SHA}`, {
    contents: { results: [] },
    node: '24.22.3',
    revision: SHA,
    sboms: [sbom('amd64'), sbom('arm64')],
    signer: signerOnMain(REPO, SHA),
  });
  const unsignedImage = w.buildOurs(`${IMAGE}:unsigned`, {
    contents: { results: [] },
    node: '24.22.1',
    revision: SHA,
    sboms: [],
  });
  return { w, made, unsignedImage };
}

describe('an image of ours', () => {
  it('is an image of its own, at a digest of its own, beside another built from the same commit', () => {
    const w = World.empty(clock);
    const build = (name: string) =>
      w.buildOurs(`ghcr.io/${REPO}/${name}:${SHA}`, {
        contents: { results: [] },
        node: '24.22.3',
        revision: SHA,
        sboms: [],
        labels: { 'org.opencontainers.image.title': name },
      }).digest;
    expect(build('factory')).not.toBe(build('factory-runner'));
  });
});

describe('cosign', () => {
  it('gives each SBOM attested by the signer, one DSSE envelope a line', async () => {
    const { w, made } = world();
    const answer = await cosign(w, [
      'verify-attestation',
      '--type',
      'spdxjson',
      '--certificate-identity',
      signerOnMain(REPO, SHA).identity,
      '--certificate-oidc-issuer',
      ACTIONS_ISSUER,
      `${IMAGE}@${made.digest}`,
    ]);
    expect(answer.code).toBe(0);
    expect(answer.stderr).toContain(`Verification for ${IMAGE}@${made.digest} --`);
    const lines = answer.stdout.toString().split('\n').filter(Boolean);
    expect(lines).toHaveLength(2);
    const statement = JSON.parse(Buffer.from(JSON.parse(lines[0] ?? '').payload, 'base64').toString()) as Record<
      string,
      unknown
    >;
    expect(statement).toMatchObject({
      _type: 'https://in-toto.io/Statement/v0.1',
      predicateType: 'https://spdx.dev/Document',
      subject: [{ name: IMAGE, digest: { sha256: made.digest.slice(7) } }],
      predicate: sbom('amd64'),
    });
  });

  it('finds no attestation of another signer, nor of an image not signed', async () => {
    const { w, made, unsignedImage } = world();
    const args = (identity: string, image: string) => [
      'verify-attestation',
      '--type=spdxjson',
      `--certificate-identity=${identity}`,
      `--certificate-oidc-issuer=${ACTIONS_ISSUER}`,
      image,
    ];
    const other = await cosign(
      w,
      args('https://github.com/someone/else/.github/workflows/x.yml@refs/heads/main', `${IMAGE}@${made.digest}`),
    );
    expect(other.code).toBe(1);
    expect(other.stderr).toMatch(/^Error: no matching attestations: /);
    expect(other.stderr).toContain('main.go:74: error during command execution: no matching attestations');
    const none = await cosign(w, args(signerOnMain(REPO, SHA).identity, `${IMAGE}@${unsignedImage.digest}`));
    expect(none.code).toBe(1);
  });

  it('verifies a signature on every claim asked of it', async () => {
    const { w, made } = world();
    const verify = (sha: string, reference = `${IMAGE}@${made.digest}`) =>
      cosign(w, [
        'verify',
        '--certificate-identity',
        signerOnMain(REPO, SHA).identity,
        '--certificate-oidc-issuer',
        ACTIONS_ISSUER,
        '--certificate-github-workflow-repository',
        REPO,
        '--certificate-github-workflow-ref',
        'refs/heads/main',
        '--certificate-github-workflow-sha',
        sha,
        reference,
      ]);
    const good = await verify(SHA);
    expect(good.code).toBe(0);
    expect(JSON.parse(good.stdout.toString())).toMatchObject([
      { critical: { image: { 'docker-manifest-digest': made.digest } }, optional: { githubWorkflowSha: SHA } },
    ]);
    const byTag = await verify(SHA, `${IMAGE}:${SHA}`);
    expect(byTag.code).toBe(0);
    expect(byTag.stderr).toContain('uses a tag, not a digest');
    const other = await verify('b'.repeat(40));
    expect(other.code).toBe(1);
    expect(other.stderr).toMatch(/^Error: no matching signatures: /);
    expect(unsigned(other.stderr)).toBe(true);
  });

  it('fails with the registry’s error where the registry fails, which is not “unsigned”', async () => {
    const { w, made } = world();
    for (const fault of [FAULTS.tooMany('ghcr.io'), FAULTS.serverError('ghcr.io'), FAULTS.none('ghcr.io')]) {
      w.clearFaults();
      w.fault(fault);
      const answer = await cosign(w, [
        'verify',
        '--certificate-identity',
        signerOnMain(REPO, SHA).identity,
        '--certificate-oidc-issuer',
        ACTIONS_ISSUER,
        `${IMAGE}@${made.digest}`,
      ]);
      expect(answer.code).toBe(1);
      expect(answer.stderr).toMatch(/^Error: (GET|Get) /);
      expect(unsigned(answer.stderr)).toBe(false);
    }
  });

  it('says what it does not do', async () => {
    const { w } = world();
    expect((await cosign(w, ['sign', 'x'])).stderr).toContain('does not do');
    expect((await cosign(w, ['verify', '--key', 'k', 'x'])).stderr).toContain('takes no --key');
  });
});

describe('cosign, run by the real code', () => {
  let dir: string;
  let path: string | undefined;

  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), 'sim-cosign-'));
    const { w } = world();
    w.save(join(dir, 'world'));
    // A cosign on PATH that answers from the saved world, as the shim answers from the running one.
    const cli = join(dir, 'cli.mjs');
    writeFileSync(
      cli,
      [
        `import { World } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, '../world.ts')).href)};`,
        `import { cosign } from ${JSON.stringify(pathToFileURL(join(import.meta.dirname, 'cosign.ts')).href)};`,
        `const w = World.load(${JSON.stringify(join(dir, 'world'))}, { now: () => ${clock.now()} });`,
        'const answer = await cosign(w, process.argv.slice(2));',
        'process.stdout.write(answer.stdout);',
        'process.stderr.write(answer.stderr);',
        'process.exitCode = answer.code;',
      ].join('\n'),
    );
    const bin = join(dir, 'bin');
    mkdirSync(bin);
    writeFileSync(
      join(bin, 'cosign'),
      `#!/bin/sh\nunset NODE_OPTIONS\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(cli)} "$@"\n`,
    );
    chmodSync(join(bin, 'cosign'), 0o755);
    // By hand, where the gate starts cosign itself: a job's sandbox is ../../runner/sandbox.test.ts's.
    vi.stubEnv('GITHUB_ACTIONS', '');
    path = process.env.PATH;
    process.env.PATH = `${bin}:${path ?? ''}`;
  });

  afterAll(() => {
    process.env.PATH = path;
    vi.unstubAllEnvs();
    rmSync(dir, { recursive: true, force: true });
  });

  it('gives the scan the SBOMs it reads (scan.ts realTools().attestations)', async () => {
    const { made } = world();
    const predicates = await realTools('trivy', dir, dir).attestations(
      `${IMAGE}@${made.digest}`,
      signerOnMain(REPO, SHA).identity,
    );
    expect(predicates).toEqual([sbom('amd64'), sbom('arm64')]);
  });

  it('verifies for the review gate (review-gate.ts cosignVerify)', async () => {
    const { made } = world();
    await expect(cosignVerify(REPO, SHA, `${IMAGE}@${made.digest}`)).resolves.toBeUndefined();
    const refused = await cosignVerify(REPO, 'c'.repeat(40), `${IMAGE}@${made.digest}`).catch((e: unknown) => e);
    expect(unsigned((refused as SandboxFailed).said)).toBe(true);
  });
});
