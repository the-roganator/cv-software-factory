import { readdirSync, readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';
import { waitDays } from '../policy/vulnerabilities.ts';

/**
 * mise.toml names the releases each tool may move within, and mise.lock the one each is at, with its download and
 * checksum for every platform the toolchain runs on. CI installs with `--locked`, which fails when the lock has no entry
 * for a request, but only for the tools and the platform it installs: this holds the rest to the lock too, so a Mac or
 * the dev container never resolves a version of its own.
 */
const read = (file: string) => readFileSync(file, 'utf-8').replace(/\r\n?/g, '\n');

/** Each tool in mise.toml's [tools], with its request. */
function requests(toml = read('mise.toml')): Map<string, string> {
  const tools = toml.slice(toml.indexOf('\n[tools]\n')).split(/\n\[(?!tools\])/)[0] ?? '';
  return new Map([...tools.matchAll(/^([\w-]+) = "([^"]+)"$/gm)].map(([, tool = '', request = '']) => [tool, request]));
}

/** The platforms mise.toml's settings lock. */
function platforms(toml = read('mise.toml')): string[] {
  const list = /^lockfile_platforms = \[([^\]]*)\]$/m.exec(toml)?.[1] ?? '';
  return [...list.matchAll(/"([^"]+)"/g)].map(([, platform = '']) => platform);
}

interface Locked {
  version: string;
  specifiers: string[];
  /** Each platform locked, with whether it has a download and its checksum. */
  platforms: Map<string, { url: boolean; checksum: boolean }>;
}

/** Each tool in mise.lock. */
function locked(lock = read('mise.lock')): Map<string, Locked> {
  const tools = new Map<string, Locked>();
  for (const [, tool = '', body = ''] of lock.matchAll(/^\[\[tools\.([\w-]+)\]\]\n([\s\S]*?)(?=^\[\[|(?![\s\S]))/gm)) {
    const specifiers = /^specifiers = \[([^\]]*)\]$/m.exec(body)?.[1] ?? '';
    tools.set(tool, {
      version: /^version = "([^"]+)"$/m.exec(body)?.[1] ?? '',
      specifiers: [...specifiers.matchAll(/"([^"]+)"/g)].map(([, specifier = '']) => specifier),
      platforms: new Map(
        [...body.matchAll(/^\[tools\.[\w-]+\."platforms\.([\w-]+)"\]\n((?:[a-z_]+ = .*\n?)*)/gm)].map(
          ([, platform = '', fields = '']) => [
            platform,
            { url: /^url = "https:\/\//m.test(fields), checksum: /^checksum = "sha256:[0-9a-f]{64}"$/m.test(fields) },
          ],
        ),
      ),
    });
  }
  return tools;
}

/** Whether a version is in a request's range: the request itself, or a release that begins with it. */
const within = (version: string, request: string) => version === request || version.startsWith(`${request}.`);

/** The tools whose lock entry is missing, or was made for another request, or holds a version outside it. */
const stale = (wanted: Map<string, string>, lock: Map<string, Locked>) =>
  [...wanted]
    .filter(([tool, request]) => {
      const entry = lock.get(tool);
      return !entry || entry.specifiers.join() !== request || !within(entry.version, request);
    })
    .map(([tool]) => tool);

describe('the toolchain', () => {
  const wanted = requests();
  const lock = locked();

  it('is read from mise.toml and mise.lock', () => {
    expect([...wanted.keys()]).toEqual(expect.arrayContaining(['node', 'pnpm', 'kubectl', 'gh']));
    expect(platforms().sort()).toEqual(['linux-arm64', 'linux-x64', 'macos-arm64', 'macos-x64']);
    expect(read('mise.toml')).toMatch(/^lockfile = true$/m);
  });

  it('has each tool locked at one version, in its range, for its request', () => {
    expect([...lock.keys()].sort()).toEqual([...wanted.keys()].sort());
    expect(stale(wanted, lock)).toEqual([]);
  });

  it('has a download and its checksum for each platform', () => {
    for (const [tool, entry] of lock) {
      expect({ tool, platforms: Object.fromEntries(entry.platforms) }).toEqual({
        tool,
        platforms: Object.fromEntries(platforms().map((platform) => [platform, { url: true, checksum: true }])),
      });
    }
  });

  it("locks the pnpm package.json's packageManager names, which is the one pnpm runs", () => {
    const manager = /"packageManager": "pnpm@([^+"]+)/.exec(read('package.json'))?.[1];
    expect(manager).toMatch(/^\d+\.\d+\.\d+$/);
    expect(lock.get('pnpm')?.version).toBe(manager);
  });

  it('takes a release by hand only once it is as old as every release waits', () => {
    // `mise upgrade`'s own age, which `make upgrade-toolchain` reads. The pin step holds the scan's move of Node or a
    // tool to the same seven days (apps/runner/src/pins.ts), and pnpm's own setting says them too.
    expect(/^minimum_release_age = "(\d+)d"$/m.exec(read('mise.toml'))?.[1]).toBe(String(waitDays));
    expect(/^minimumReleaseAge: (\d+)$/m.exec(read('pnpm-workspace.yaml'))?.[1]).toBe(String(waitDays * 24 * 60));
  });

  it('keeps Node exact, for the images to agree with (scripts/image-pins.test.ts)', () => {
    expect(wanted.get('node')).toMatch(/^\d+\.\d+\.\d+$/);
  });

  it("holds kubectl to the minor release of the local cluster's Kubernetes", () => {
    // The scan moves k3s within its minor alone; a new minor is `make upgrade-cluster`'s, with kubectl beside it. The
    // other tools held to a server (scripts/upgrade-toolchain.ts's HELD) follow charts and images the scan moves on
    // its own, so `make upgrade-toolchain` moves them, and no check here holds up the scan's pull request.
    const k3s = /^image: rancher\/k3s:v(\d+\.\d+)\.\d+-k3s\d+$/m.exec(read('deploy/k3d/cluster.yaml'))?.[1];
    expect(k3s).toMatch(/^\d+\.\d+$/);
    expect(wanted.get('kubectl')).toBe(k3s);
  });

  it('is stale when a request moves and the lock does not', () => {
    const moved = requests(read('mise.toml').replace(/^helm = "\d+"$/m, 'helm = "99"'));
    expect(stale(moved, lock)).toEqual(['helm']);
    expect(within('4.3.0', '4')).toBe(true);
    expect(within('4.30.0', '4.3')).toBe(false);
  });
});

describe('every use of mise in CI', () => {
  const workflows = readdirSync('.github/workflows')
    .filter((file) => file.endsWith('.yml'))
    .map((file) => [file, read(`.github/workflows/${file}`)] as const);
  // Each step that uses the action, to the next step: its `version` is in that block, wherever it is written.
  const uses = workflows.flatMap(([file, text]) =>
    text
      .split(/\n(?= +- )/)
      .filter((step) => /^ +- uses: jdx\/mise-action@/.test(step))
      .map((step) => ({
        file,
        version: /^ +version: (\S+)$/m.exec(step)?.[1],
        tools: /^ +install_args: (.+)$/m.exec(step)?.[1],
        save: /^ +cache_save: (.+)$/m.exec(step)?.[1],
      })),
  );

  it('installs one release of mise, named', () => {
    expect(uses.length).toBeGreaterThan(0);
    expect(uses.length).toBe(workflows.reduce((n, [, text]) => n + text.split('jdx/mise-action@').length - 1, 0));
    const versions = new Set(uses.map(({ version }) => version));
    expect(versions.size).toBe(1);
    expect([...versions][0]).toMatch(/^\d{4}\.\d+\.\d+$/);
  });

  it('is the release the dev container installs, checked for each platform it is built for', () => {
    // .devcontainer/Dockerfile downloads mise itself, for the platform being built, against the release's checksums.
    // Its instructions with their continuations joined, so a step written over several lines reads as one.
    const dockerfile = read('.devcontainer/Dockerfile').replace(/\\\n/g, ' ');
    const arg = (name: string) => new RegExp(`^ARG ${name}=(\\S+)$`, 'm').exec(dockerfile)?.[1];
    const [version] = new Set(uses.map(({ version }) => version));
    expect(version).toMatch(/^\d{4}\.\d+\.\d+$/);
    expect(arg('MISE_VERSION')).toBe(version);
    // And the oldest mise.toml lets run, so a laptop's mise is never older than CI's.
    expect(/^min_version = "([^"]+)"$/m.exec(read('mise.toml'))?.[1]).toBe(version);
    expect(arg('MISE_SHA256_AMD64')).toMatch(/^[0-9a-f]{64}$/);
    expect(arg('MISE_SHA256_ARM64')).toMatch(/^[0-9a-f]{64}$/);
    expect(arg('MISE_SHA256_AMD64')).not.toBe(arg('MISE_SHA256_ARM64'));
    // The download is that version's, and the one thing that installs it: not the apt repository's newest release, nor
    // an install script.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a shell expansion, as the Dockerfile writes it.
    const release = 'https://github.com/jdx/mise/releases/download/v${MISE_VERSION}/mise-v${MISE_VERSION}-${platform}';
    expect(dockerfile).toContain(release);
    expect(dockerfile).toMatch(/sha256sum --check --strict/);
    expect(dockerfile).not.toMatch(/mise\.jdx\.dev|mise\.run|apt-get install[^\n]*\bmise\b/);
  });

  it("is cached on main for each set of tools any workflow installs, since a run reads only its own and main's", () => {
    const cache = read('.github/workflows/caches.yml');
    // Each set as the matrix's include gives it, beside the job it is named for.
    // The tools in the order mise-action keys them by, so `pnpm node` is the same set as `node pnpm`.
    const set = (tools = '') => tools.split(' ').filter(Boolean).sort().join(' ');
    const warmed = [...cache.matchAll(/^ +- job: \w+\n +tools: (.+)$/gm)].map(([, tools]) => set(tools));
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, as the workflow writes it.
    const matrix = '${{ matrix.tools }}';
    // app-gates.yml runs in the app's repository alone (it refuses anything but its pull requests and merge queue),
    // whose caches are its own: this repository's main cannot serve it.
    const warming = ({ file, tools }: { file: string; tools?: string | undefined }) =>
      file === 'caches.yml' && tools === matrix;
    const here = uses.filter((use) => !warming(use) && use.file !== 'app-gates.yml');
    expect(here.every(({ tools }) => tools)).toBe(true);
    const installed = new Set(here.map(({ tools }) => set(tools)));
    expect(installed.has('node')).toBe(true);
    expect(warmed.sort()).toEqual([...installed].sort());
    expect(uses.filter(warming)).toHaveLength(1);
  });

  it('saves its cache on main alone, where every other run can read it, or not at all', () => {
    // A copy saved on a pull request's branch or the merge queue's could be read by that branch alone. A job given an
    // environment's secrets saves none (scripts/workflows.test.ts): caches.yml saves its set of tools for it.
    // biome-ignore lint/suspicious/noTemplateCurlyInString: a GitHub Actions expression, as the workflow writes it.
    const onMain = "${{ github.ref == 'refs/heads/main' }}";
    // A workflow another repository calls saves none here and on main there, where no other job installs its tools.
    const called = `\${{ github.repository != job.workflow_repository && ${onMain.slice(4)}`;
    for (const { file, save } of uses) expect([onMain, 'false', called], file).toContain(save);
    expect(uses.filter(({ file, save }) => file === 'caches.yml' && save !== onMain)).toEqual([]);
  });

  it('checks out mise.lock beside mise.toml, so a sparse checkout installs from the lock too', () => {
    for (const [file, text] of workflows) {
      for (const [, indent] of text.matchAll(/^( +)mise\.toml$/gm)) {
        expect({ file, lock: text.includes(`\n${indent}mise.toml\n${indent}mise.lock\n`) }).toEqual({
          file,
          lock: true,
        });
      }
    }
  });
});
