/**
 * What every shim runs: the tool's call (its arguments, its folder, the part of its environment the fake tools read,
 * and the real binary of each tool it stands in front of) posted to the simulation's gateway for the world's internal
 * host, which answers with what the tool wrote, written here byte for byte with its exit code, or with a real binary
 * to run in this process's place, with the caller's stdio and environment.
 *
 *     SIM_SHIM_FROM=<the shims' folder> exec env -u NODE_OPTIONS node --no-warnings <tracked>/call.ts <tool> <args…>
 *
 * Each world's shims are a folder of its own outside the tracked tree (tools/shim-dir.ts), marked as shims, each
 * naming its folder and this script. It reaches the gateway and nothing else: the gateway's address must be
 * 127.0.0.1's, and without one it fails at once, saying so. The address and the run's token are `SIM_GATEWAY` and
 * `SIM_TOKEN` in the environment; a caller that runs a tool with an environment of its own (the pin step's pnpm and
 * mise, the scan's Helm, the gate's cosign) keeps only `PATH` and `HOME`, so they are also read from
 * `sim-gateway.json` (`{ "gateway", "token" }`) in the shims' folder, which the world writes there
 * (`World.setGateway`), or in any folder on `PATH`.
 *
 * It imports nothing of the world's, and nothing but Node's own modules: it runs in the caller's environment, with no
 * preload, and its shapes are tools/protocol.ts's, written again here.
 */

import { accessSync, constants, readFileSync, realpathSync, statSync } from 'node:fs';
import { request } from 'node:http';
import { delimiter, isAbsolute, join } from 'node:path';

const URL_HEADER = 'x-sim-url';
const TOKEN_HEADER = 'x-sim-token';
const CALL_URL = 'https://world.sim.invalid/call';
/** The tools whose real binary a fake may run instead of answering itself. */
const REAL = ['pnpm', 'helm', 'mise'];
/** The caller's environment the fake tools read: nothing else of it leaves this process. */
const ENV_NAMES = new Set([
  'PATH',
  'HOME',
  'PWD',
  'TMPDIR',
  'RUNNER_TEMP',
  'DOCKER_CONFIG',
  'CI',
  'GITHUB_JOB',
  'GITHUB_RUN_ID',
]);
const ENV_PREFIXES = ['SIM_', 'MISE_', 'HELM_', 'npm_config_', 'pnpm_config_'];

const [tool = '', ...args] = process.argv.slice(2);
const here = realpathSync(import.meta.dirname);
const from = process.env.SIM_SHIM_FROM;

/** Ends with a line of its own, as a tool that cannot run does. */
function fail(message: string, code = 1): never {
  process.stderr.write(`${tool}: ${message}\n`);
  process.exit(code);
}

const real = (path: string) => {
  try {
    return realpathSync(path);
  } catch {
    return path;
  }
};

function executable(path: string) {
  try {
    if (!statSync(path).isFile()) return false;
    accessSync(path, constants.X_OK);
    return true;
  } catch {
    return false;
  }
}

const pathDirs = () => (process.env.PATH ?? '').split(delimiter).filter(Boolean);

/** Whether a folder is one of the worlds' shims: this one, or any marked so, whichever world made it. */
const isShims = (dir: string) => {
  const resolved = real(dir);
  if (resolved === here || (from && resolved === real(from))) return true;
  try {
    return statSync(join(dir, '.sim-shims')).isFile();
  } catch {
    return false;
  }
};

/** A tool on `PATH` past the shims: no folder of shims, and nothing that is a shim however it is linked. */
function pastShims(name: string): string | undefined {
  for (const dir of pathDirs()) {
    if (isShims(dir)) continue;
    const candidate = join(dir, name);
    if (executable(candidate) && !real(candidate).startsWith(`${here}/`)) return candidate;
  }
  return undefined;
}

/** The gateway and the run's token: from the environment, or the runner's file beside the job's shims. */
function gateway(): { gateway: string; token: string } {
  const { SIM_GATEWAY, SIM_TOKEN } = process.env;
  if (SIM_GATEWAY && SIM_TOKEN) return { gateway: SIM_GATEWAY, token: SIM_TOKEN };
  for (const dir of [...(from ? [from] : []), ...pathDirs()]) {
    try {
      const found = JSON.parse(readFileSync(join(dir, 'sim-gateway.json'), 'utf-8')) as {
        gateway?: unknown;
        token?: unknown;
      };
      if (typeof found.gateway === 'string' && typeof found.token === 'string')
        return { gateway: found.gateway, token: found.token };
    } catch {
      // Not this folder's.
    }
  }
  return fail('the simulation gave this shim no gateway (SIM_GATEWAY): a shim reaches nothing else');
}

const { gateway: base, token } = gateway();
const target = new URL(base);
if (target.protocol !== 'http:' || !['127.0.0.1', '[::1]', 'localhost'].includes(target.hostname))
  fail(`the simulation's gateway must be on 127.0.0.1, not ${base}`);

const env: Record<string, string> = { SIM_GATEWAY: base, SIM_TOKEN: token };
for (const [name, value] of Object.entries(process.env))
  if (value !== undefined && (ENV_NAMES.has(name) || ENV_PREFIXES.some((prefix) => name.startsWith(prefix))))
    env[name] = value;
env.SIM_GATEWAY = base;
env.SIM_TOKEN = token;
delete env.SIM_SHIM_FROM;
delete env.SIM_SHIM_NODE_OPTIONS;

const reals: Record<string, string> = {};
for (const name of REAL) {
  const found = pastShims(name);
  if (found) reals[name] = found;
}

const call = {
  tool,
  args,
  cwd: process.cwd(),
  env,
  // Read only for a call that takes it: any other leaves the caller's stdin alone.
  ...(args.includes('--password-stdin') ? { stdin: readFileSync(0).toString('base64') } : {}),
  real: reals,
  ...(from ? { shims: from } : {}),
};

type Answer =
  | { code: number; stdout: string; stderr: string }
  | { exec: { file: string; args: string[]; env?: Record<string, string> } };

const answer = await new Promise<Answer>((resolve) => {
  const body = JSON.stringify(call);
  const req = request(
    new URL('/', target),
    {
      method: 'POST',
      headers: {
        [URL_HEADER]: CALL_URL,
        [TOKEN_HEADER]: token,
        'content-type': 'application/json',
        'content-length': Buffer.byteLength(body),
      },
    },
    (response) => {
      const chunks: Buffer[] = [];
      response.on('data', (chunk: Buffer) => chunks.push(chunk));
      response.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf-8');
        if (response.statusCode !== 200) fail(`the simulation's world answered ${response.statusCode}: ${text.trim()}`);
        try {
          resolve(JSON.parse(text) as Answer);
        } catch {
          fail(`the simulation's world answered what is not JSON: ${text.slice(0, 200)}`);
        }
      });
    },
  );
  req.on('error', (error) => fail(`the simulation's gateway at ${base} did not answer: ${error.message}`));
  req.end(body);
});

if ('exec' in answer) {
  const { file, args: argv, env: extra } = answer.exec;
  const path =
    isAbsolute(file) || file.includes('/')
      ? file
      : pathDirs()
          .map((dir) => join(dir, file))
          .find(executable);
  if (!path) fail(`${file}: command not found`, 127);
  const environment: Record<string, string> = {};
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) environment[name] = value;
  // The caller's environment as it was given: the preload the shim took off for this script is put back.
  delete environment.SIM_SHIM_FROM;
  if ('SIM_SHIM_NODE_OPTIONS' in environment) environment.NODE_OPTIONS = environment.SIM_SHIM_NODE_OPTIONS ?? '';
  delete environment.SIM_SHIM_NODE_OPTIONS;
  process.execve?.(path, [file, ...argv], { ...environment, ...extra });
  fail('this Node cannot hand its process to another binary (process.execve)');
} else {
  const done = () => process.exit(answer.code);
  let pending = 2;
  const written = () => {
    pending -= 1;
    if (!pending) done();
  };
  process.stdout.write(Buffer.from(answer.stdout, 'base64'), written);
  process.stderr.write(Buffer.from(answer.stderr, 'base64'), written);
}
