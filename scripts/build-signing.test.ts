import { spawnSync } from 'node:child_process';
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';

/**
 * The `retry` function that each call to Sigstore and GHCR runs through: in build.yml's sbom and sign jobs, check.yml's
 * two checks of a deploy's pins, and scripts/image-index.sh, which build.yml's push jobs run. The sbom and sign jobs
 * check out nothing, so the function lives in each step, and is read from there. It runs here in
 * bash as the steps call it, with errexit on, with a stand-in for cosign that fails a given number of times and a
 * `sleep` that notes how long it would wait.
 */
interface Step {
  name?: string;
  run?: string;
}
const steps = (file: string, job: string) =>
  (parse(readFileSync(`.github/workflows/${file}`, 'utf-8')) as { jobs: Record<string, { steps: Step[] }> }).jobs[job]
    ?.steps ?? [];
const sign = steps('build.yml', 'sign').find((s) => s.run?.includes('cosign sign'))?.run ?? '';
const sbom = steps('build.yml', 'sbom').find((s) => s.run?.includes(' scan '))?.run ?? '';
const verify =
  steps('check.yml', 'image').find((s) => s.name === 'Check the images it moves to were signed by build.yml on main')
    ?.run ?? '';
const scanners =
  steps('check.yml', 'image').find((s) => s.name?.startsWith('Check the scanners it moves to were signed'))?.run ?? '';
const pins =
  steps('check.yml', 'image').find((s) => s.name === 'Check the pinned images were built from main')?.run ?? '';
const INDEX = 'scripts/image-index.sh';
const index = readFileSync(INDEX, 'utf-8');
const retry = (script: string) => /^retry\(\) \{\n[\s\S]*?\n\}$/m.exec(script)?.[0] ?? '';

function run(failures: number) {
  const bash = `set -euo pipefail
${retry(sign)}
sleep() { echo "slept $1"; }
calls=0
cosign() { calls=$((calls + 1)); echo "cosign $* ($calls)"; [ "$calls" -gt ${failures} ]; }
retry cosign sign --yes ref
echo ok`;
  const result = spawnSync('bash', ['-c', bash], { encoding: 'utf-8' });
  return {
    out: result.stdout.trim().split('\n'),
    err: result.stderr.trim().split('\n').filter(Boolean),
    gaveUp: result.status !== 0,
  };
}

/** Every line of a script that runs cosign, Syft or docker, whatever its subcommand. */
const calls = (script: string) =>
  script
    .split('\n')
    .map((line) => line.trim())
    .filter(
      (line) => !line.startsWith('#') && !line.startsWith('echo') && /(?:^|[\s"(])(?:cosign|syft|docker)\s/.test(line),
    );

describe('trying Sigstore and GHCR again (build.yml, check.yml)', () => {
  it('is found, whole, and the same in every copy', () => {
    expect(retry(sign)).toContain('sleep $((15 << (try - 1)))');
    for (const copy of [sbom, verify, scanners, pins, index]) expect(retry(copy)).toBe(retry(sign));
  });

  it('calls cosign once when it works', () => {
    expect(run(0)).toEqual({ out: ['cosign sign --yes ref (1)', 'ok'], err: [], gaveUp: false });
  });

  it('tries again, waiting longer each time, while a call fails', () => {
    expect(run(3)).toEqual({
      out: [
        'cosign sign --yes ref (1)',
        'slept 15',
        'cosign sign --yes ref (2)',
        'slept 30',
        'cosign sign --yes ref (3)',
        'slept 60',
        'cosign sign --yes ref (4)',
        'ok',
      ],
      // On stderr, so a note is seen where the call's own output is sent nowhere, as check.yml sends it.
      err: [
        '::warning::cosign sign failed (try 1 of 4); trying again in 15s',
        '::warning::cosign sign failed (try 2 of 4); trying again in 30s',
        '::warning::cosign sign failed (try 3 of 4); trying again in 60s',
      ],
      gaveUp: false,
    });
  });

  it('fails the step after four tries, without waiting again', () => {
    const { out, err, gaveUp } = run(4);
    expect(out.filter((line) => line.startsWith('cosign '))).toHaveLength(4);
    expect(out.at(-1)).toBe('cosign sign --yes ref (4)');
    expect(err.at(-1)).toBe('::error::cosign sign failed four times');
    expect(gaveUp).toBe(true);
  });

  it('names a command called by its path by its last part', () => {
    const result = spawnSync('bash', ['-c', `${retry(sign)}\nsleep() { :; }\nretry /bin/false scan x || true`], {
      encoding: 'utf-8',
    });
    expect(result.stderr).toContain('::error::false scan failed four times');
  });

  it("makes the SBOMs through it, Syft's pull and both scans, in a job that runs no cosign", () => {
    expect(calls(sbom).map((call) => call.split(' ').slice(0, 3).join(' '))).toEqual([
      'retry docker pull',
      'docker run --rm',
      'retry syft scan',
    ]);
  });

  it('signs through it: both attestations and the signature, last, each cosign try with a time limit, and nothing else run', () => {
    expect(calls(sign).map((call) => call.split(' ').slice(0, 3).join(' '))).toEqual([
      'retry cosign attest',
      'retry cosign sign',
    ]);
    for (const call of calls(sign)) expect(call).toContain('--timeout 1m');
    // No step of the job runs a container or Syft: its other steps are actions, to fetch the SBOMs, install cosign and
    // log in to GHCR.
    const all = steps('build.yml', 'sign');
    expect(all.filter((s) => s.run !== undefined)).toHaveLength(1);
    expect(all.flatMap((s) => calls(s.run ?? ''))).toEqual(calls(sign));
  });

  it("checks a deploy pull request's signatures and SBOMs through it, each try with a time limit", () => {
    const checks = calls(verify);
    expect(
      checks.map((call) =>
        call
          .replace(/^if ! /, '')
          .split(' ')
          .slice(0, 3)
          .join(' '),
      ),
    ).toEqual(['retry cosign verify', 'retry cosign verify-attestation']);
    for (const call of checks) expect(call).toContain('--timeout 1m');
  });

  it('reads and writes GHCR through it, wherever an index is made or a pin read', () => {
    const imagetools = (script: string) =>
      script
        .split('\n')
        .map((line) => line.trim())
        .filter((line) => !line.startsWith('#') && /\bimagetools\b/.test(line));
    for (const line of [...imagetools(pins), ...imagetools(index)]) {
      expect(line).toMatch(/(?:^|\$\()retry docker buildx imagetools (create|inspect) /);
    }
    expect(imagetools(pins)).toHaveLength(1);
    expect(imagetools(index)).toHaveLength(2);
  });

  it("makes an image's index after GHCR fails once, and prints the digest alone", () => {
    const dir = mkdtempSync(join(tmpdir(), 'image-index-'));
    const bin = join(dir, 'bin');
    mkdirSync(join(dir, 'digests'));
    mkdirSync(bin);
    for (const arch of ['amd64', 'arm64'])
      writeFileSync(join(dir, 'digests', `console-${arch}`), `sha256:${'a'.repeat(64)}`);
    const digest = `sha256:${'b'.repeat(64)}`;
    // Each docker call fails the first time it is made, and works the second.
    writeFileSync(
      join(bin, 'docker'),
      `#!/usr/bin/env bash
mark="${dir}/tried-$3"
[ -e "$mark" ] || { touch "$mark"; echo "500 Internal Server Error" >&2; exit 1; }
[ "$3" = inspect ] && echo '{"digest":"${digest}"}'
exit 0
`,
    );
    writeFileSync(join(bin, 'sleep'), '#!/usr/bin/env bash\n');
    chmodSync(join(bin, 'docker'), 0o755);
    chmodSync(join(bin, 'sleep'), 0o755);
    writeFileSync(join(dir, 'output'), '');
    const result = spawnSync(join(process.cwd(), INDEX), ['console'], {
      cwd: dir,
      encoding: 'utf-8',
      env: {
        ...process.env,
        PATH: `${bin}:${process.env.PATH}`,
        GITHUB_REPOSITORY: 'owner/repo',
        GITHUB_SHA: 'c0ffee',
        GITHUB_OUTPUT: join(dir, 'output'),
      },
    });
    expect(result.status).toBe(0);
    expect(result.stdout).toBe(`ghcr.io/owner/repo/console@${digest}\n`);
    expect(result.stderr).toContain('::warning::docker buildx failed (try 1 of 4)');
    expect(readFileSync(join(dir, 'output'), 'utf-8')).toBe(`console=${digest}\n`);
    rmSync(dir, { recursive: true });
  });
});
