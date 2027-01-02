/**
 * The fake Docker, as the workflows' steps run it: `docker login` (GHCR's, with the job's token on stdin), and
 * `docker run` of the two images the scan runs, Trivy (trivy.ts) and Syft (syft.ts), with the options the real code
 * gives them; and `pull`, `create`, `cp` and `rm`, by which scripts/locked-tools.sh takes Trivy's binary out of its
 * image. A container's paths are the host's through its mounts (`-v host:container[:ro]`), so the fake tools read
 * and write the job's own files, and a read-only mount stays read-only.
 *
 * As a real `docker run` pulls its image before it runs anything, the image must be one the world's registry serves:
 * one it does not fails as Docker fails, code 125, and nothing runs. A runner keeps what it pulled for the rest of the
 * job, so an image is pulled once a job (by `RUNNER_TEMP`, which is the job's own) and a registry's fault after that
 * does not reach it. Any other image is refused: the simulation's Docker runs Trivy and Syft alone.
 */
import { createHash } from 'node:crypto';
import { existsSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join, posix, resolve } from 'node:path';
import { parseReference } from '../oci.ts';
import type { World } from '../world.ts';
import { worldFetch } from './fetch.ts';
import { standIn } from './locked.ts';
import { ociClient } from './oci-client.ts';
import { failed, succeeded, type ToolCall, type ToolResult } from './protocol.ts';
import { syft } from './syft.ts';
import { trivy } from './trivy.ts';

/** A folder of the host, mounted in the container. */
export interface Mount {
  host: string;
  container: string;
  readOnly: boolean;
}

/** What a fake tool in a container sees: its mounts, its working directory and its environment. */
export interface Container {
  mounts: Mount[];
  workdir: string;
  env: Record<string, string>;
  /** A path of the container as an absolute one, from the working directory. */
  resolve(path: string): string;
  /** Where a path of the container is on the host, through the deepest mount that holds it; none, nothing does. */
  host(path: string): { path: string; readOnly: boolean } | undefined;
}

export function container(mounts: Mount[], workdir = '/', env: Record<string, string> = {}): Container {
  return {
    mounts,
    workdir,
    env,
    resolve: (path) => posix.resolve(workdir, path),
    host(path) {
      const absolute = posix.resolve(workdir, path);
      const holding = mounts
        .filter(
          (mount) => absolute === mount.container || absolute.startsWith(`${mount.container.replace(/\/$/, '')}/`),
        )
        .sort((a, b) => b.container.length - a.container.length)[0];
      if (!holding) return undefined;
      return { path: join(holding.host, posix.relative(holding.container, absolute)), readOnly: holding.readOnly };
    },
  };
}

/** `docker run`'s options as the real code passes them: each that takes a value, and each that does not. */
const VALUED = new Set([
  '-e',
  '--env',
  '-v',
  '--volume',
  '--user',
  '-u',
  '--tmpfs',
  '--network',
  '--cap-drop',
  '--security-opt',
  '--platform',
  '-w',
  '--workdir',
  '--name',
  '--entrypoint',
]);
const FLAGS = new Set(['--rm', '--read-only', '-i', '--interactive', '-t', '--tty', '--init']);

interface Run {
  image: string;
  args: string[];
  mounts: Mount[];
  env: Record<string, string>;
  workdir: string;
}

function parseRun(args: readonly string[], cwd: string, callerEnv: Record<string, string>): Run | string {
  const mounts: Mount[] = [];
  const env: Record<string, string> = {};
  let workdir = '/';
  for (let i = 0; i < args.length; i++) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('-')) return { image: arg, args: args.slice(i + 1), mounts, env, workdir };
    const [name = '', inline] = arg.startsWith('--') ? arg.split(/=(.*)/s) : [arg];
    if (FLAGS.has(name)) continue;
    if (!VALUED.has(name)) return `unknown flag: ${arg}`;
    const value = inline ?? args[++i];
    if (value === undefined) return `flag needs an argument: ${arg}`;
    if (name === '-e' || name === '--env') {
      const at = value.indexOf('=');
      if (at > 0) env[value.slice(0, at)] = value.slice(at + 1);
      else if (callerEnv[value] !== undefined) env[value] = callerEnv[value] ?? '';
    } else if (name === '-v' || name === '--volume') {
      const [host = '', inside = '', options = ''] = value.split(':');
      // A named volume is Docker's own, empty to the fake tools: nothing of the job's is in it.
      if (!isAbsolute(host) && !host.startsWith('.')) continue;
      mounts.push({
        host: isAbsolute(host) ? host : join(cwd, host),
        container: posix.normalize(inside),
        readOnly: options.split(',').includes('ro'),
      });
    } else if (name === '-w' || name === '--workdir') workdir = value;
  }
  return 'docker run requires at least 1 argument';
}

/** What a job has pulled, by the world: a runner pulls an image once a job. */
const pulled = new WeakMap<World, Set<string>>();

/** Pulls an image as `docker run` does before it runs: a failure in Docker's own words, or nothing. */
async function pull(world: World, image: string, job: string): Promise<ToolResult | undefined> {
  const kept = pulled.get(world) ?? new Set<string>();
  pulled.set(world, kept);
  const key = `${job}\0${image}`;
  if (kept.has(key)) return undefined;
  try {
    await ociClient(worldFetch(world)).manifest(image);
  } catch (error) {
    const message = (error as Error).message;
    const said = /MANIFEST_UNKNOWN|NAME_UNKNOWN|manifest unknown/i.test(message) ? 'manifest unknown' : message;
    return failed(125, `Unable to find image '${image}' locally\ndocker: Error response from daemon: ${said}`);
  }
  kept.add(key);
  return undefined;
}

/** Which of the two the image is: Trivy's or Syft's, by its repository. */
function toolOf(image: string): 'trivy' | 'syft' | undefined {
  const ref = parseReference(image);
  if (ref.host !== 'ghcr.io') return undefined;
  if (ref.repository === 'aquasecurity/trivy') return 'trivy';
  if (ref.repository === 'anchore/syft') return 'syft';
  return undefined;
}

/** `docker login`: the password read from stdin, as the workflows give GHCR's token, and nothing kept. */
function login(call: ToolCall): ToolResult {
  const args = call.args.slice(1);
  if (args.includes('--password-stdin')) {
    const password = Buffer.from(call.stdin ?? '', 'base64')
      .toString('utf-8')
      .trim();
    if (!password) return failed(1, 'Error: Cannot perform an interactive login from a non TTY device');
  } else if (!args.some((arg) => arg === '-p' || arg === '--password' || arg.startsWith('--password=')))
    return failed(1, 'Error: Cannot perform an interactive login from a non TTY device');
  // Nothing is written to the Docker configuration: the world's registries ask no credentials, and a configuration
  // written here would be the machine's, outside the job.
  return succeeded('Login Succeeded\n');
}

/** The containers made and not run, by the world: each one's image, by its id. */
const created = new WeakMap<World, Map<string, string>>();
let made = 0;

/** Where Trivy's image has its binary, the one file the simulation's docker copies out of a container. */
const TRIVY_BINARY = '/usr/local/bin/trivy';

/** `docker pull`, `create`, `cp` and `rm`, as scripts/locked-tools.sh calls them; undefined for any other command. */
async function copying(world: World, call: ToolCall): Promise<ToolResult | undefined> {
  const [command, ...rest] = call.args;
  const args = rest.filter((arg) => arg !== '--quiet');
  const containers = created.get(world) ?? new Map<string, string>();
  created.set(world, containers);
  const job = call.env.RUNNER_TEMP ?? '';
  const refused = () =>
    failed(
      1,
      `docker: the simulation's docker does not run \`${call.args.join(' ')}\`, only what locked-tools.sh does`,
    );
  switch (command) {
    case 'pull': {
      const [image = ''] = args;
      if (args.length !== 1 || toolOf(image) !== 'trivy') return refused();
      return (await pull(world, image, job)) ?? succeeded(`${image}\n`);
    }
    case 'create': {
      const [pulling, never, image = ''] = args;
      if (args.length !== 3 || pulling !== '--pull' || never !== 'never' || toolOf(image) !== 'trivy') return refused();
      if (!pulled.get(world)?.has(`${job}\0${image}`))
        return failed(1, `Error response from daemon: No such image: ${image}`);
      const id = createHash('sha256').update(`container ${++made}`).digest('hex');
      containers.set(id, image);
      return succeeded(`${id}\n`);
    }
    case 'cp': {
      const [from = '', to = ''] = args;
      const [id = '', path = ''] = from.split(':');
      const image = containers.get(id);
      if (args.length !== 2 || !to) return refused();
      if (!image) return failed(1, `Error response from daemon: No such container: ${id}`);
      if (path !== TRIVY_BINARY)
        return failed(1, `Error response from daemon: Could not find the file ${path} in container ${id}`);
      const file = resolve(call.cwd, to);
      if (!existsSync(dirname(file)))
        return failed(1, `invalid output path: directory "${dirname(file)}" does not exist`);
      writeFileSync(file, standIn(world, call, { name: 'trivy', from: image }), { mode: 0o755 });
      return succeeded();
    }
    case 'rm': {
      const [id = ''] = args;
      if (args.length !== 1) return refused();
      return containers.delete(id) ? succeeded(`${id}\n`) : failed(1, `Error: No such container: ${id}`);
    }
    default:
      return undefined;
  }
}

export async function docker(world: World, call: ToolCall): Promise<ToolResult> {
  const [command, ...rest] = call.args;
  if (command === 'login') return login(call);
  const copied = await copying(world, call);
  if (copied) return copied;
  if (command !== 'run') return failed(1, `docker: the simulation's docker does not run \`${call.args.join(' ')}\``);
  const run = parseRun(rest, call.cwd, call.env);
  if (typeof run === 'string') return failed(125, `docker: ${run}`);
  const tool = toolOf(run.image);
  if (!tool) return failed(125, `docker: the simulation's docker runs only Trivy and Syft, not ${run.image}`);
  const pulling = await pull(world, run.image, call.env.RUNNER_TEMP ?? '');
  if (pulling) return pulling;
  const inside = container(run.mounts, run.workdir, run.env);
  return tool === 'trivy' ? trivy(world, run.args, inside) : syft(world, run.args, inside);
}
