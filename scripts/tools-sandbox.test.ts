// biome-ignore-all lint/suspicious/noTemplateCurlyInString: bash's own `${…}`, in the fakes' scripts
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import {
  chmodSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  readdirSync,
  readFileSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, describe, expect, it } from 'vitest';

/**
 * scripts/sandbox.sh and scripts/locked-tools.sh, by what they ask of the system: `sudo`, `systemd-run`, `id`, `curl`
 * and `docker` are fakes on PATH that note how they were called, so this runs on a Mac too. What systemd makes of the
 * properties is seen only on Linux, in the jobs that use them.
 */
const made: string[] = [];
const folder = () => {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), 'tools-sandbox-')));
  made.push(dir);
  return dir;
};
afterAll(() => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Notes a fake's call, its name and its arguments, then goes on as `then` says. */
const fake = (bin: string, name: string, then = '') => {
  const note = `{ printf '%s\\037' ${name} "$@"; printf '\\036'; } >> "$CALLS"`;
  writeFileSync(join(bin, name), `#!/bin/bash\n${note}\n${then}\n`);
  chmodSync(join(bin, name), 0o755);
};
const callsIn = (file: string) =>
  existsSync(file)
    ? readFileSync(file, 'utf-8')
        .split('\x1e')
        .filter(Boolean)
        .map((call) => call.split('\x1f').slice(0, -1))
    : [];

describe('scripts/sandbox.sh', () => {
  const SCRIPT = join(process.cwd(), 'scripts/sandbox.sh');

  /** Runs it with fakes: `during` is what the sandboxed command does, in bash. */
  function sandbox(
    args: string[],
    { during = '', env = {}, user = true }: { during?: string; env?: Record<string, string>; user?: boolean } = {},
  ) {
    const bin = folder();
    const calls = join(bin, 'calls');
    fake(bin, 'sudo', '[ "$1" = -n ] && shift\ncase "$1" in --preserve-env=*) shift ;; esac\nexec "$@"');
    fake(bin, 'systemd-run', during);
    fake(bin, 'chown');
    fake(bin, 'useradd');
    fake(bin, 'id', `case "$1" in -u) echo 1001 ;; -g) echo 127 ;; *) exit ${user ? 0 : 1} ;; esac`);
    const result = spawnSync('bash', [SCRIPT, ...args], {
      encoding: 'utf-8',
      env: { PATH: `${bin}:${process.env.PATH}`, CALLS: calls, ...env },
    });
    const all = callsIn(calls);
    const [, ...run] = all.find(([name]) => name === 'systemd-run') ?? [];
    const end = run.indexOf('--');
    return {
      status: result.status,
      stdout: result.stdout,
      calls: all,
      ran: run.length > 0,
      options: run.slice(0, end),
      command: run.slice(end + 1),
      properties: run.filter((arg) => arg.startsWith('--property=')).map((arg) => arg.slice('--property='.length)),
      preserved: all.filter(([name]) => name === 'sudo').flatMap((call) => call.filter((a) => /^--preserve/.test(a))),
    };
  }

  it('runs the command with no capability, no way up, and none of the runner’s home, processes or sockets', () => {
    const { status, properties, options, command } = sandbox(['--', '/bin/echo', '$HOME', '%h', 'two words']);
    expect(status).toBe(0);
    expect(properties).toEqual([
      'NoNewPrivileges=yes',
      'CapabilityBoundingSet=',
      'RestrictSUIDSGID=yes',
      'ProtectSystem=strict',
      // The rest undoes that for /run, where a folder anyone may write would outlast the run.
      'ReadOnlyPaths=/run',
      'ProtectHome=tmpfs',
      'PrivateTmp=yes',
      'PrivateDevices=yes',
      'ProtectProc=invisible',
      'ProtectKernelTunables=yes',
      'ProtectKernelModules=yes',
      'ProtectControlGroups=yes',
      'RestrictNamespaces=yes',
      'LockPersonality=yes',
      // Nothing one run leaves in shared memory is there for the next.
      'PrivateIPC=yes',
      'TemporaryFileSystem=/dev/shm',
      'KillMode=control-group',
      // What ignores the first signal is killed soon after it.
      'TimeoutStopSec=5',
      'UMask=0022',
      'RuntimeMaxSec=600',
      'WorkingDirectory=/tmp',
      'InaccessiblePaths=-/run/docker.sock',
      'InaccessiblePaths=-/run/containerd',
      'InaccessiblePaths=-/run/podman',
      'InaccessiblePaths=-/run/dbus',
      'InaccessiblePaths=-/run/systemd/private',
      'InaccessiblePaths=-/run/snapd.socket',
      'DynamicUser=yes',
    ]);
    // The command as given: systemd expands nothing in it.
    expect(command).toEqual(['/bin/echo', '$HOME', '%h', 'two words']);
    expect(options.filter((option) => !option.startsWith('--property='))).toEqual([
      '--quiet',
      '--pipe',
      '--wait',
      '--collect',
      '--service-type=exec',
      '--expand-environment=no',
      '--setenv=HOME=/tmp',
      '--setenv=PATH=/opt/factory-tools/bin:/usr/local/bin:/usr/bin:/bin',
      '--setenv=GIT_CONFIG_COUNT=1',
      '--setenv=GIT_CONFIG_KEY_0=safe.directory',
      '--setenv=GIT_CONFIG_VALUE_0=*',
    ]);
  });

  it('finds a tool named alone on the sandbox’s own PATH, never the caller’s or root’s', () => {
    expect(sandbox(['--', 'env']).command).toEqual(['/usr/bin/env']);
    const missing = sandbox(['--', 'no-such-tool-of-ours']);
    expect(missing.status).toBe(2);
    expect(missing.ran).toBe(false);
  });

  it('passes the variables it names by name, so no value is on a command line, and no other', () => {
    const env = { TOKEN: 'a-token-value', KEY: 'the-key-value', EMPTY: '' };
    const names = ['--env', 'TOKEN', '--env', 'EMPTY', '--env', 'UNSET'];
    const { calls, options, preserved } = sandbox([...names, '--', '/bin/echo'], { env });
    expect(options).toEqual(expect.arrayContaining(['--setenv=TOKEN', '--setenv=EMPTY']));
    expect(preserved).toEqual(['--preserve-env=TOKEN,EMPTY']);
    expect(options).not.toContain('--setenv=KEY');
    expect(options).not.toContain('--setenv=UNSET');
    expect(JSON.stringify(calls)).not.toMatch(/a-token-value|the-key-value/);
    expect(sandbox(['--', '/bin/echo'], { env }).preserved).toEqual([]);
  });

  it('shows it the paths it reads, read-only, with a limit of its own', () => {
    const dir = folder();
    const file = join(dir, 'state.json');
    writeFileSync(file, '{}');
    const { properties, calls } = sandbox(['--read', dir, '--read', file, '--timeout', '42', '--', '/bin/echo']);
    expect(properties).toEqual(
      expect.arrayContaining([`BindReadOnlyPaths=${dir}`, `BindReadOnlyPaths=${file}`, 'RuntimeMaxSec=42']),
    );
    expect(properties.filter((each) => each.startsWith('BindPaths='))).toEqual([]);
    expect(calls.filter(([name]) => name === 'chown' || name === 'useradd')).toEqual([]);
  });

  it('gives a folder it writes to the second user, and back without a link or a special file in it', () => {
    const dir = folder();
    const secret = join(folder(), 'secret');
    writeFileSync(secret, 'kept');
    mkdirSync(join(dir, 'inner'));
    const during = [
      `echo made > "${dir}/inner/result"`,
      `ln -s "${secret}" "${dir}/inner/link"`,
      `ln -s / "${dir}/root"`,
      `mkfifo "${dir}/pipe"`,
    ].join('\n');
    const { status, properties, calls } = sandbox(['--write', dir, '--', '/bin/echo'], { during });
    expect(status).toBe(0);
    expect(properties).toEqual(
      expect.arrayContaining([`BindPaths=${dir}`, 'User=factory-tools', 'Group=factory-tools']),
    );
    expect(properties).not.toContain('DynamicUser=yes');
    expect(readdirSync(dir)).toEqual(['inner']);
    expect(readdirSync(join(dir, 'inner'))).toEqual(['result']);
    expect(lstatSync(join(dir, 'inner/result')).isFile()).toBe(true);
    expect(readFileSync(secret, 'utf-8')).toBe('kept');
    // Given before the command runs, and back after it.
    const order = calls.filter(([name]) => name === 'chown' || name === 'systemd-run').map((call) => call.slice(0, 3));
    expect(order).toEqual([
      ['chown', '-R', 'factory-tools:factory-tools'],
      ['systemd-run', '--quiet', '--pipe'],
      ['chown', '-R', '1001:127'],
    ]);
  });

  it('makes the second user once, with no home and no shell', () => {
    const dir = folder();
    const added = (user: boolean) =>
      sandbox(['--write', dir, '--', '/bin/echo'], { user }).calls.filter(([name]) => name === 'useradd');
    expect(added(true)).toEqual([]);
    expect(added(false)).toEqual([
      ['useradd', '--system', '--no-create-home', '--shell', '/usr/sbin/nologin', 'factory-tools'],
    ]);
  });

  it('ends as the command did, with its output, and takes a folder back whatever that was', () => {
    const dir = folder();
    const during = `ln -s / "${dir}/root"\necho said\nexit 7`;
    const failed = sandbox(['--write', dir, '--', '/bin/echo'], { during });
    expect(failed.status).toBe(7);
    expect(failed.stdout).toBe('said\n');
    expect(readdirSync(dir)).toEqual([]);
    expect(failed.calls.at(-1)?.slice(0, 3)).toEqual(['chown', '-R', '1001:127']);
    expect(sandbox(['--', '/bin/echo'], { during: 'exit 3' }).status).toBe(3);
  });

  it('lets an annotation through to a step’s log with --log, and no other command of GitHub’s', () => {
    const during = [
      "printf '::set-output name=sarif::true\\n  ::add-path::/x\\n\\302\\240::add-path::/y\\nplain\\r::add-mask::x\\na ##[set-env name=A]b\\n'",
      "printf '::warning::kept\\n::error file=a,line=1::kept\\n' >&2",
      'exit 4',
    ].join('\n');
    const logged = sandbox(['--log', '--', '/bin/echo'], { during });
    expect(logged.status).toBe(4);
    expect(logged.stdout.split('\n')).toEqual([
      ': :set-output name=sarif: :true',
      '  : :add-path: :/x',
      '\u00a0: :add-path: :/y',
      'plain : :add-mask: :x',
      'a # #[set-env name=A]b',
      '::warning::kept',
      '::error file=a,line=1::kept',
      '',
    ]);
  });

  it('refuses, before it asks root for anything, what it cannot hold to what was asked', () => {
    const dir = folder();
    const misread = ['a b', 'a:b', 'a%b', 'a"b', "a'b"];
    for (const name of misread) mkdirSync(join(dir, name));
    writeFileSync(join(dir, 'file'), '');
    const refused: string[][] = [
      ...misread.map((name) => ['--read', join(dir, name), '--', '/bin/echo']),
      ['--write', join(dir, 'a:b'), '--', '/bin/echo'],
      ['--read', join(dir, 'missing'), '--', '/bin/echo'],
      ['--write', join(dir, 'file'), '--', '/bin/echo'],
      ['--env', 'A=b', '--', '/bin/echo'],
      ['--env', 'a[$(id)]', '--', '/bin/echo'],
      ['--timeout', 'infinity', '--', '/bin/echo'],
      ['--timeout', '0', '--', '/bin/echo'],
      ['--property', 'User=root', '--', '/bin/echo'],
      ['--'],
      [],
    ];
    for (const args of refused) {
      const { status, calls } = sandbox(args);
      expect(status, args.join(' ')).not.toBe(0);
      expect(calls, args.join(' ')).toEqual([]);
    }
  });
});

describe('scripts/locked-tools.sh', () => {
  const sha256 = (bytes: Buffer) => createHash('sha256').update(bytes).digest('hex');
  const TOOLS = 'tools=/opt/factory-tools';
  const DIGEST = `sha256:${'d'.repeat(64)}`;
  const MISE = 'mise-v2026.12.0-linux-x64';

  /**
   * A copy of the script in a repository of its own, whose lock, Dockerfile and pin name downloads the fakes serve. A
   * tool that ran would say so in `ran`.
   */
  function repository({ trivy = `ghcr.io/aquasecurity/trivy:0.77.0@${DIGEST}` } = {}) {
    const root = folder();
    const bin = join(root, 'fakes');
    const served = join(root, 'served');
    const tools = join(root, 'tools');
    for (const dir of ['fakes', 'served', 'scripts', '.devcontainer', 'deploy/images/trivy'])
      mkdirSync(join(root, dir), { recursive: true });
    const script = readFileSync('scripts/locked-tools.sh', 'utf-8');
    expect(script.split(`\n${TOOLS}\n`)).toHaveLength(2);
    writeFileSync(join(root, 'scripts/locked-tools.sh'), script.replace(TOOLS, `tools=${tools}`));

    const executable = `#!/bin/bash\necho "$0" >> "${join(root, 'ran')}"\n`;
    writeFileSync(join(served, 'yq_linux_amd64'), executable);
    writeFileSync(join(served, MISE), executable);
    // node's archive, with a folder above its bin and another file of its name deeper in.
    const from = join(root, 'node-v1');
    for (const dir of ['bin', 'lib/deep/er']) {
      mkdirSync(join(from, dir), { recursive: true });
      writeFileSync(join(from, dir, 'node'), executable);
      chmodSync(join(from, dir, 'node'), 0o755);
    }
    execFileSync('tar', ['-czf', join(served, 'node-v1.tar.gz'), '-C', root, 'node-v1']);

    const sum = (file: string) => sha256(readFileSync(join(served, file)));
    const entry = (tool: string, platform: string, file: string) =>
      [
        `[tools.${tool}."platforms.${platform}"]`,
        `checksum = "sha256:${sum(file)}"`,
        `url = "https://example.test/${file}"`,
        '',
      ].join('\n');
    const lock = [
      entry('node', 'linux-x64', 'node-v1.tar.gz'),
      entry('yq', 'linux-x64', 'yq_linux_amd64'),
      entry('crane', 'linux-arm64', 'yq_linux_amd64'),
    ];
    writeFileSync(join(root, 'mise.lock'), lock.join('\n'));
    const args = [
      'ARG MISE_VERSION=2026.12.0',
      `ARG MISE_SHA256_AMD64=${sum(MISE)}`,
      `ARG MISE_SHA256_ARM64=${'0'.repeat(64)}`,
    ];
    writeFileSync(join(root, '.devcontainer/Dockerfile'), `${args.join('\n')}\n`);
    writeFileSync(join(root, 'deploy/images/trivy/Dockerfile'), `# Trivy\nFROM ${trivy}\n`);

    fake(bin, 'sudo', '[ "$1" = -n ] && shift\nexec "$@"');
    fake(bin, 'uname', 'echo "${MACHINE:-x86_64}"');
    fake(bin, 'sleep');
    const serve = ['while [ $# -gt 1 ]; do', '  [ "$1" = --output ] && out="$2"', '  shift', 'done'];
    fake(bin, 'curl', [...serve, 'exec cp "$SERVED/${1##*/}" "$out"'].join('\n'));
    const docker = [
      'case "$1" in',
      '  pull) [ -z "${PULLS_FAIL:-}" ] ;;',
      '  create) echo the-container ;;',
      '  cp) exec cp "$SERVED/yq_linux_amd64" "${@: -1}" ;;',
      'esac',
    ];
    fake(bin, 'docker', docker.join('\n'));
    // A Mac's own checksum tool, by the name Linux gives it.
    if (process.platform === 'darwin') fake(bin, 'sha256sum', 'exec shasum -a 256 "$@"');

    const install = (names: readonly string[], env: Record<string, string> = {}) => {
      const calls = join(root, 'calls');
      const path = join(root, 'github-path');
      rmSync(calls, { force: true });
      writeFileSync(path, '');
      const result = spawnSync('bash', [join(root, 'scripts/locked-tools.sh'), ...names], {
        encoding: 'utf-8',
        env: { PATH: `${bin}:${process.env.PATH}`, CALLS: calls, SERVED: served, GITHUB_PATH: path, ...env },
      });
      return {
        status: result.status,
        said: `${result.stdout}${result.stderr}`,
        calls: callsIn(calls),
        path: readFileSync(path, 'utf-8'),
        installed: existsSync(join(tools, 'bin')) ? readdirSync(join(tools, 'bin')).sort() : [],
        ran: existsSync(join(root, 'ran')),
      };
    };
    return { served, tools, install };
  }

  it('puts each tool on PATH from the download the lock names, over https, and runs none of them', () => {
    const { tools, install } = repository();
    const { status, said, calls, path, installed, ran } = install(['node', 'yq', 'mise']);
    expect(status, said).toBe(0);
    expect(installed).toEqual(['mise', 'node', 'yq']);
    expect(path).toBe(`${join(tools, 'bin')}\n`);
    expect(ran).toBe(false);
    // The archive's executable nearest its root.
    expect(realpathSync(join(tools, 'bin/node'))).toBe(join(tools, 'node/node-v1/bin/node'));
    const fetched = calls.filter(([name]) => name === 'curl');
    expect(fetched.map((call) => call.at(-1))).toEqual([
      'https://example.test/node-v1.tar.gz',
      'https://example.test/yq_linux_amd64',
      `https://github.com/jdx/mise/releases/download/v2026.12.0/${MISE}`,
    ]);
    for (const call of fetched) expect(call.join(' ')).toContain('--proto =https --proto-redir =https');
  });

  it('refuses a download that is not the one locked, and installs nothing', () => {
    for (const [name, file] of [
      ['yq', 'yq_linux_amd64'],
      ['node', 'node-v1.tar.gz'],
      ['mise', MISE],
    ] as const) {
      const { served, install } = repository();
      writeFileSync(join(served, file), 'another');
      const { status, path, installed } = install([name]);
      expect(status, name).not.toBe(0);
      expect(installed, name).toEqual([]);
      expect(path, name).toBe('');
    }
  });

  it('refuses a tool with no download locked for the platform, and a platform with none, asking for nothing', () => {
    const { install } = repository();
    const refused: [string, Record<string, string>][] = [
      ['helm', {}],
      ['crane', {}],
      ['yq', { MACHINE: 'riscv64' }],
    ];
    for (const [tool, env] of refused) {
      const { status, calls, path } = install([tool], env);
      expect(status, tool).not.toBe(0);
      expect(
        calls.filter(([name]) => name === 'curl'),
        tool,
      ).toEqual([]);
      expect(path, tool).toBe('');
    }
  });

  it('copies Trivy out of the image its pin names by digest, which Docker never runs', () => {
    const { status, said, calls, installed } = repository().install(['trivy']);
    expect(status, said).toBe(0);
    expect(installed).toEqual(['trivy']);
    const docker = calls.filter(([name]) => name === 'docker').map(([, ...args]) => args);
    expect(docker.map(([command]) => command)).toEqual(['pull', 'create', 'cp', 'rm']);
    expect(docker[0]?.at(-1)).toBe(`ghcr.io/aquasecurity/trivy:0.77.0@${DIGEST}`);
    expect(docker[1]?.at(-1)).toBe(docker[0]?.at(-1));
  });

  it('refuses a Trivy not pinned by digest, or of another image, and gives up on one it cannot pull', () => {
    for (const trivy of ['ghcr.io/aquasecurity/trivy:0.77.0', `docker.io/aquasec/trivy:0.77.0@${DIGEST}`]) {
      const { status, calls } = repository({ trivy }).install(['trivy']);
      expect(status, trivy).not.toBe(0);
      expect(
        calls.filter(([name]) => name === 'docker'),
        trivy,
      ).toEqual([]);
    }
    const { status, calls, installed } = repository().install(['trivy'], { PULLS_FAIL: '1' });
    expect(status).not.toBe(0);
    expect(calls.filter(([name]) => name === 'sleep').map(([, wait]) => wait)).toEqual(['15', '45', '90']);
    expect(installed).toEqual([]);
  });

  it('installs again over what is there, a link of the tool’s name included', () => {
    const { tools, install } = repository();
    mkdirSync(join(tools, 'bin'), { recursive: true });
    symlinkSync('/nowhere', join(tools, 'bin/yq'));
    const { status, said } = install(['yq']);
    expect(status, said).toBe(0);
    expect(realpathSync(join(tools, 'bin/yq'))).toBe(join(tools, 'yq/yq'));
  });
});
