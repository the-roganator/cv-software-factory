/**
 * A world's own folder of shims, made outside the tracked tree, for a job's `PATH`: a bash script for each tool the
 * world stands in front of, each running the tracked `shims/call.ts` by its absolute path, and, once the gateway is
 * known, `sim-gateway.json` beside them. The steps that run a tool with an environment of their own (the pin step's
 * pnpm and mise, the scan's Helm, the gate's cosign) keep only `PATH` and `HOME`, so the shim finds the gateway there,
 * by the folder it was run from, and never through the environment alone. The tracked `shims/` is never written.
 */
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { COMPILE_CACHE } from '../../ports.ts';
import { SHIMMED } from './protocol.ts';

/** The script every shim runs, tracked. */
export const CALL = join(import.meta.dirname, '..', 'shims', 'call.ts');
/** The file that marks a folder as a world's shims, so a shim never takes another world's shim for the real tool. */
export const SHIMS_MARKER = '.sim-shims';
/** The gateway's address and the run's token, for a shim whose environment has neither. */
export const GATEWAY_FILE = 'sim-gateway.json';

const quoted = (text: string) => `'${text.replace(/'/g, `'\\''`)}'`;

/** A shim for one tool, in a folder whose path it knows. */
const script = (dir: string, tool: string) => `#!/usr/bin/env bash
# The simulation's ${tool}: the call is the world's (call.ts), through the simulation's gateway, and reaches nothing else.
set -euo pipefail
export SIM_SHIM_FROM=${quoted(dir)}
# The caller's preload is put back for a real binary the world runs instead (call.ts), never loaded into call.ts.
if [ -n "\${NODE_OPTIONS+x}" ]; then export SIM_SHIM_NODE_OPTIONS="$NODE_OPTIONS"; fi
exec env -u NODE_OPTIONS NODE_COMPILE_CACHE=${quoted(COMPILE_CACHE)} node --no-warnings ${quoted(CALL)} ${tool} "$@"
`;

/** Makes a folder of shims under the system's temporary folder, and gives its path. */
export function makeShimDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'sim-shims-'));
  writeFileSync(join(dir, SHIMS_MARKER), '');
  for (const tool of SHIMMED) {
    const file = join(dir, tool);
    writeFileSync(file, script(dir, tool));
    chmodSync(file, 0o755);
  }
  return dir;
}

/** Writes the gateway beside a folder's shims, readable by this user alone, or takes it away. */
export function writeGateway(dir: string, gateway: { url: string; token: string } | undefined) {
  const file = join(dir, GATEWAY_FILE);
  if (!gateway) {
    rmSync(file, { force: true });
    return;
  }
  writeFileSync(file, JSON.stringify({ gateway: gateway.url, token: gateway.token }), { mode: 0o600 });
  chmodSync(file, 0o600);
}
