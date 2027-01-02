/**
 * The fake tools, by the shim that called: each answers a call (`ToolCall`) from the world, or names the real binary
 * the shim runs instead. A tool the world does not stand for ends as a shell's command not found does, code 127.
 */
import type { World } from '../world.ts';
import { cosign } from './cosign.ts';
import { crane } from './crane.ts';
import { container, docker } from './docker.ts';
import { helm } from './helm.ts';
import { curl } from './locked.ts';
import { mise } from './mise.ts';
import { pnpm } from './pnpm.ts';
import { encode, failed, type ToolAnswer, type ToolCall } from './protocol.ts';
import { trivy } from './trivy.ts';

export async function runTool(world: World, call: ToolCall): Promise<ToolAnswer> {
  switch (call.tool) {
    case 'docker':
      return encode(await docker(world, call));
    case 'cosign':
      return encode(await cosign(world, call.args));
    case 'crane':
      return encode(await crane(world, call.args));
    case 'curl':
      return encode(await curl(world, call));
    // The binary, which has the machine's own paths where the image has its mounts'.
    case 'trivy':
      return encode(
        await trivy(world, call.args, container([{ host: '/', container: '/', readOnly: false }], call.cwd, call.env)),
      );
    case 'helm':
      return helm(call);
    case 'mise':
      return mise(world, call);
    case 'pnpm':
      return pnpm(world, call);
    default:
      return encode(failed(127, `${call.tool}: the simulation has no such tool`));
  }
}
