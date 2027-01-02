import { chmodSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, describe, expect, it, vi } from 'vitest';
import { trivyOf } from '../../src/vulnerabilities/run-trivy.ts';
import { databases, realTools } from '../../src/vulnerabilities/scan.ts';

/** How the scan starts Trivy (run-trivy.ts), with programs of the test's own in place of Docker and of Trivy. */
const made: string[] = [];
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});
const temp = () => {
  const dir = mkdtempSync(join(tmpdir(), 'run-trivy-'));
  made.push(dir);
  return dir;
};

describe('Trivy with no Docker', () => {
  /** A program of the test's own in a folder, which writes down how it was started, then runs the script given. */
  function program(dir: string, name: string, script: string) {
    const path = join(dir, name);
    writeFileSync(
      path,
      `#!/bin/sh\nenv > '${path}.env'\npwd -P > '${path}.cwd'\nprintf '%s\\n' "$@" > '${path}.args'\n${script}\n`,
    );
    chmodSync(path, 0o755);
    const lines = (what: string) => readFileSync(`${path}.${what}`, 'utf-8').trim().split('\n');
    return {
      path,
      args: () => lines('args'),
      cwd: () => lines('cwd')[0] ?? '',
      env: () => Object.fromEntries(lines('env').map((line) => line.split(/=(.*)/s).slice(0, 2))),
    };
  }
  const REPORT = '{"SchemaVersion":2}';
  const BINARY = `while [ $# -gt 0 ]; do [ "$1" = --output ] && echo '${REPORT}' > "$2"; shift; done`;
  const DOCKER = `for a in "$@"; do case "$a" in *:/out) out="\${a%:/out}";; /out/*) echo '${REPORT}' > "$out\${a#/out}";; esac; done`;

  it('is given the arguments the image is, with each folder where it is, and a reference as it is', async () => {
    const dir = temp();
    const [cache, src] = [join(dir, 'cache'), temp()];
    const trivy = program(dir, 'trivy', BINARY);
    const docker = program(dir, 'docker', DOCKER);
    vi.stubEnv('PATH', `${dir}${delimiter}${process.env.PATH ?? ''}`);
    try {
      for (const args of [
        ['fs', '--scanners', 'vuln', '/src'],
        ['sbom', '--list-all-pkgs', '/src/sbom.spdx.json'],
        ['image', '--image-src', 'remote', '--', 'docker.io/x/y:1'],
      ]) {
        const given = args[0] === 'image' ? undefined : src;
        expect(await realTools({ binary: trivy.path }, cache, dir).trivy(args, given)).toEqual(JSON.parse(REPORT));
        expect(await realTools('the-image', cache, dir).trivy(args, given)).toEqual(JSON.parse(REPORT));
        const inImage = docker.args().slice(docker.args().indexOf('the-image') + 1);
        // The binary's as the image would name them: its report is in a folder of the run's own.
        const named = trivy.args().map((arg) =>
          arg
            .replace(cache, '/cache')
            .replace(src, '/src')
            .replace(/^.*\/target-\w+\//, '/out/'),
        );
        expect(named).toEqual(inImage);
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('starts in an empty folder that is its home, with the registries’ login and nothing else of the run’s', async () => {
    const dir = temp();
    const trivy = program(dir, 'trivy', BINARY);
    vi.stubEnv('DOCKER_CONFIG', join(dir, 'login'));
    vi.stubEnv('GH_TOKEN', 'the-job-token');
    vi.stubEnv('TRIVY_SEVERITY', 'LOW');
    try {
      await realTools({ binary: trivy.path }, join(dir, 'cache'), dir).trivy(['image', '--', 'x/y:1']);
      const env = trivy.env();
      // The shell that stands in for Trivy adds a few of its own.
      const names = Object.keys(env).filter((name) => !['PWD', 'OLDPWD', 'SHLVL', '_'].includes(name));
      expect(names.sort()).toEqual(['DOCKER_CONFIG', 'HOME', 'PATH']);
      expect(env.DOCKER_CONFIG).toBe(join(dir, 'login'));
      expect(env.HOME).toMatch(/\/target-\w+$/);
      expect(trivy.cwd().endsWith(env.HOME ?? 'none')).toBe(true);
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it('pulls the databases into the cache itself', async () => {
    const dir = temp();
    const cache = join(dir, 'cache');
    const built = `{"UpdatedAt":"${new Date().toISOString()}"}`;
    const trivy = program(dir, 'trivy', `mkdir -p '${cache}/db'\necho '${built}' > '${cache}/db/metadata.json'`);
    const given = { binary: trivy.path };
    expect(await databases(realTools(given, cache, dir), given, cache)).toBeLessThan(60_000);
    expect(trivy.args()).toEqual([
      'image',
      '--cache-dir',
      cache,
      '--quiet',
      '--download-java-db-only',
      '--java-db-repository',
      'ghcr.io/aquasecurity/trivy-java-db:1',
    ]);
  });

  it('is the binary --trivy names, by its path or on PATH, or else the image pinned', () => {
    expect(trivyOf(undefined, 'the-image')).toBe('the-image');
    expect(trivyOf('trivy', 'the-image')).toEqual({ binary: 'trivy' });
    expect(trivyOf('bin/trivy', 'the-image')).toEqual({ binary: join(process.cwd(), 'bin/trivy') });
  });
});
