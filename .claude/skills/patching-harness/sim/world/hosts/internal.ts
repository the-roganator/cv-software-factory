/**
 * The fake tools' way in: the one host the shims reach, through the gateway, by a name no real host has
 * (`INTERNAL_HOST`). A shim posts its call to `/call` and is answered with what the tool wrote, or the real binary to
 * run instead (tools/protocol.ts); anything else is not found. It runs the tool in the simulation's own process, which
 * reads and writes the job's files by path, on the same machine.
 */
import type { HostHandler } from '../../ports.ts';
import { timed } from '../../profile.ts';
import type { ToolCall } from '../tools/protocol.ts';
import { runTool } from '../tools/run.ts';
import type { World } from '../world.ts';

export function internalHost(world: World): HostHandler {
  return async (request) => {
    const url = new URL(request.url);
    if (request.method !== 'POST' || url.pathname !== '/call') return new Response('not found\n', { status: 404 });
    let call: ToolCall;
    try {
      call = (await request.json()) as ToolCall;
    } catch {
      return new Response('a call is JSON\n', { status: 400 });
    }
    if (typeof call?.tool !== 'string' || !Array.isArray(call.args) || typeof call.cwd !== 'string')
      return new Response('a call names its tool, its arguments and its folder\n', { status: 400 });
    call.env ??= {};
    const name = `${call.tool} ${call.args.find((a) => !a.startsWith('-')) ?? ''}`.trim();
    return Response.json(await timed('fake tool', name, () => runTool(world, call)));
  };
}
