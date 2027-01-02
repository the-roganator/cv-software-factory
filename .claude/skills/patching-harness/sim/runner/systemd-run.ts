/**
 * The runner's `systemd-run`, as scripts/sandbox.sh starts a tool with it: the command run as the Mac's user, in an
 * empty folder that stands for its private `/tmp` and goes with it, with the variables `--setenv` gives and no others
 * but the simulation's own (`fences`). What it leaves running is killed as it ends, or at its limit, and its exit is
 * the command's, as `--wait`'s is.
 *
 * The Mac has no namespaces, so nothing keeps the command from a file once it runs. What can be held is held before:
 * each path of the job's that its command line or a variable names was shown it by `--read` or `--write`, its
 * executable is one the job installed, and the user it runs as was made. A property not listed here is refused.
 */
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { basename, delimiter, dirname, isAbsolute, join, sep } from 'node:path';

/** Where the two scripts put the job's tools on GitHub's runner, which here is a folder of the job's. */
export const MACHINE_TOOLS = '/opt/factory-tools';

const FLAGS = new Set(['--quiet', '--collect', '--service-type=exec', '--expand-environment=no']);
/** Without these systemd-run starts the command and leaves it: no output, and no exit of the command's. */
const NEEDED = ['--pipe', '--wait'];

/** The properties sandbox.sh sets. Those this file does not read are systemd's to hold, and only a real runner shows them. */
const PROPERTIES = new Set([
  'NoNewPrivileges',
  'CapabilityBoundingSet',
  'RestrictSUIDSGID',
  'ProtectSystem',
  'ProtectHome',
  'PrivateTmp',
  'PrivateDevices',
  'ProtectProc',
  'ProtectKernelTunables',
  'ProtectKernelModules',
  'ProtectControlGroups',
  'RestrictNamespaces',
  'LockPersonality',
  'PrivateIPC',
  'TemporaryFileSystem',
  'ReadOnlyPaths',
  'InaccessiblePaths',
  'KillMode',
  'TimeoutStopSec',
  'UMask',
  'RuntimeMaxSec',
  'WorkingDirectory',
  'BindReadOnlyPaths',
  'BindPaths',
  'DynamicUser',
  'User',
  'Group',
]);

type Environment = Readonly<Record<string, string | undefined>>;

/** A command line of systemd-run's, read. */
export interface Unit {
  properties: Map<string, string[]>;
  /** What `--setenv` gives the command, a name alone taken from the caller's environment as systemd-run takes it. */
  variables: Map<string, string>;
  command: string[];
}

/** What is wrong with a call, as the command's own failure to start. */
export class Refused extends Error {}

export function readUnit(argv: readonly string[], env: Environment): Unit {
  const properties = new Map<string, string[]>();
  const variables = new Map<string, string>();
  const end = argv.indexOf('--');
  if (end < 0) throw new Refused('no -- before the command');
  const options = argv.slice(0, end);
  for (const option of options) {
    if (FLAGS.has(option) || NEEDED.includes(option)) continue;
    const [, kind, name = '', value] = /^--(property|setenv)=([^=]+)(?:=([\s\S]*))?$/.exec(option) ?? [];
    if (kind === 'property') {
      if (!PROPERTIES.has(name) || value === undefined)
        throw new Refused(`Unknown assignment: ${name} (a new property is added to systemd-run.ts, and the README)`);
      properties.set(name, [...(properties.get(name) ?? []), value]);
    } else if (kind === 'setenv') {
      const given = value ?? env[name];
      if (given !== undefined) variables.set(name, given);
    } else throw new Refused(`the simulation's systemd-run takes no ${option}`);
  }
  for (const needed of NEEDED) if (!options.includes(needed)) throw new Refused(`it is run without ${needed}`);
  const command = argv.slice(end + 1);
  if (!command[0] || !isAbsolute(command[0])) throw new Refused('the command is not named by its whole path');
  return { properties, variables, command };
}

/** A path as the file system has it, its links followed as far as it is there. */
function canonical(path: string): string {
  try {
    return realpathSync(path);
  } catch {
    const parent = dirname(path);
    return parent === path ? path : join(canonical(parent), basename(path));
  }
}
const within = (path: string, folder: string) => path === folder || path.startsWith(`${folder}${sep}`);

/** What the simulation gives the command of its own, over whatever the caller set, as `processEnvironment` does a step. */
function fences(env: Environment, tmp: string, gitConfig: string): Record<string, string> {
  const own: Record<string, string> = {};
  for (const [name, value] of Object.entries(env))
    if (name.startsWith('SIM_') && !name.startsWith('SIM_SHIM_') && value !== undefined) own[name] = value;
  const preload = env.SIM_PRELOAD ?? '';
  const proxy = env.SIM_PROXY ?? '';
  for (const name of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy'])
    own[name] = proxy;
  return {
    ...own,
    NODE_OPTIONS: `--import ${/[\s"\\]/.test(preload) ? `"${preload.replace(/(["\\])/g, '\\$1')}"` : preload}`,
    NODE_USE_ENV_PROXY: '1',
    NO_PROXY: '127.0.0.1,localhost',
    no_proxy: '127.0.0.1,localhost',
    GIT_ALLOW_PROTOCOL: 'file',
    GIT_CONFIG_NOSYSTEM: '1',
    // In a file, as sandbox.sh's own settings take `GIT_CONFIG_COUNT`.
    GIT_CONFIG_GLOBAL: gitConfig,
    GIT_TERMINAL_PROMPT: '0',
    TMPDIR: tmp,
  };
}

/** What runs for a unit: its command line, its environment and its limit, or a `Refused` where GitHub's would fail. */
export function planOf(unit: Unit, env: Environment, tmp: string, gitConfig: string) {
  const { SIM_JOB: jobFolder, SIM_FACTORY_TOOLS: tools } = env;
  if (!jobFolder || !tools || !env.SIM_PRELOAD || !env.SIM_PROXY || !env.SIM_GIT_ROOT)
    throw new Refused('it is run outside a simulated job');
  const { properties, variables, command } = unit;
  const user = properties.get('User')?.[0];
  if (user && !existsSync(join(jobFolder, 'users', user))) throw new Refused(`no user ${user}: nothing made it`);

  const real = (text: string) => (within(text, MACHINE_TOOLS) ? `${tools}${text.slice(MACHINE_TOOLS.length)}` : text);
  const job = canonical(jobFolder);
  const shown = [
    canonical(tools),
    ...['BindReadOnlyPaths', 'BindPaths'].flatMap((name) => properties.get(name) ?? []).map(canonical),
  ];
  const see = (text: string) => {
    // A path alone, or an option's value.
    const path = real(/^--?[\w-]+=(\/.*)$/s.exec(text)?.[1] ?? text);
    if (!isAbsolute(path)) return;
    const at = canonical(path);
    if (within(at, job) && !shown.some((folder) => within(at, folder)))
      throw new Refused(`the sandbox is not shown ${path}: name it with --read or --write`);
  };
  const [executable = '', ...args] = command.map((word) => {
    see(word);
    return real(word);
  });
  if (!existsSync(executable)) throw new Refused(`Failed to find executable ${executable}`);
  if (existsSync(join(dirname(executable), '.sim-shims')) || within(executable, '/usr/local'))
    throw new Refused(`${executable} is not one scripts/locked-tools.sh put in ${MACHINE_TOOLS}`);

  const given: Record<string, string> = {};
  for (const [name, value] of variables) {
    if (name === 'PATH') {
      // Without the folder where the Mac has tools of its own, as Docker's: on GitHub's it holds the runner image's.
      const folders = value.split(delimiter).map(real);
      given.PATH = folders.filter((folder) => folder !== '/usr/local/bin').join(delimiter);
      continue;
    }
    see(value);
    given[name] = value === '/tmp' ? tmp : real(value);
  }
  const limit = Number(properties.get('RuntimeMaxSec')?.[0]);
  if (!(limit > 0)) throw new Refused('it has no limit (RuntimeMaxSec)');
  const stop = Number(properties.get('TimeoutStopSec')?.[0] ?? 90);
  return {
    executable,
    args,
    env: { ...given, ...fences(env, tmp, gitConfig) },
    limitMs: limit * 1000,
    stopMs: stop * 1000,
  };
}

/** Runs the command to its end, and gives its exit as `systemd-run --wait` does: 255 for a signal, 1 at its limit. */
function runUnit(plan: ReturnType<typeof planOf>, cwd: string): Promise<number> {
  return new Promise((resolve, reject) => {
    process.umask(0o022);
    // In a group of its own, for what it leaves running to be killed with it.
    const child = spawn(plan.executable, plan.args, { cwd, env: plan.env, stdio: 'inherit', detached: true });
    const kill = (signal: NodeJS.Signals) => {
      try {
        if (child.pid !== undefined) process.kill(-child.pid, signal);
      } catch {
        // Nothing of it is left.
      }
    };
    let late = false;
    let killing: NodeJS.Timeout | undefined;
    const limit = setTimeout(() => {
      late = true;
      kill('SIGTERM');
      killing = setTimeout(() => kill('SIGKILL'), plan.stopMs);
    }, plan.limitMs);
    // A step that is cancelled stops its own group, which the command is not in.
    for (const signal of ['SIGTERM', 'SIGINT', 'SIGHUP'] as const)
      process.on(signal, () => {
        kill('SIGKILL');
      });
    child.on('error', reject);
    child.on('exit', (code, signal) => {
      clearTimeout(limit);
      clearTimeout(killing);
      kill('SIGKILL');
      resolve(late ? 1 : signal ? 255 : (code ?? 1));
    });
  });
}

async function main(argv: string[]): Promise<number> {
  let folder: string | undefined;
  try {
    const unit = readUnit(argv, process.env);
    folder = mkdtempSync(join(process.env.SIM_JOB ?? '', 'sandbox-'));
    const tmp = join(folder, 'tmp');
    mkdirSync(tmp);
    const gitConfig = join(folder, 'gitconfig');
    const plan = planOf(unit, process.env, tmp, gitConfig);
    const gitRoot = (process.env.SIM_GIT_ROOT ?? '').replace(/\/+$/, '');
    writeFileSync(gitConfig, `[url ${JSON.stringify(`file://${gitRoot}/`)}]\n\tinsteadOf = https://github.com/\n`);
    return await runUnit(plan, tmp);
  } catch (error) {
    process.stderr.write(`systemd-run: ${error instanceof Error ? error.message : String(error)}\n`);
    return 1;
  } finally {
    if (folder) rmSync(folder, { recursive: true, force: true });
  }
}

if (import.meta.main) process.exit(await main(process.argv.slice(2)));
