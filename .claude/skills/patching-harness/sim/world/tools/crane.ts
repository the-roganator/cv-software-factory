/**
 * crane, as the scan runs it (deadlines.ts's `realSources`), answered from the world's registries through the same
 * hosts and faults a pull meets: `digest` (a HEAD, and a GET where the HEAD fails, as crane falls back), `ls` (every
 * tag, a line each) and `manifest` (the raw bytes, which the scan hashes for the index's digest). A failure ends as
 * crane's does, `Error: …` with go-containerregistry's line and code 1, so the scan reads it as it reads crane's.
 */
import type { World } from '../world.ts';
import { worldFetch } from './fetch.ts';
import { ociClient, RegistryError } from './oci-client.ts';

export interface ToolResult {
  code: number;
  stdout: Buffer;
  stderr: string;
}

const done = (stdout: string | Buffer): ToolResult => ({
  code: 0,
  stdout: Buffer.isBuffer(stdout) ? stdout : Buffer.from(stdout, 'utf-8'),
  stderr: '',
});
const failed = (stderr: string): ToolResult => ({ code: 1, stdout: Buffer.alloc(0), stderr });

/** crane's log line's time, as Go's `log` writes it, on the simulation's clock. */
const logTime = (world: World) => world.iso().slice(0, 19).replace('T', ' ').replaceAll('-', '/');

export async function crane(world: World, args: string[]): Promise<ToolResult> {
  const [command, ...rest] = args;
  const operands = rest.filter((each) => !each.startsWith('-'));
  const flags = rest.filter((each) => each.startsWith('-'));
  if (flags.length)
    return failed(`Error: the simulation's crane takes no flags (${flags.join(' ')}): crane ${args.join(' ')}\n`);
  if (operands.length !== 1 || !operands[0]) return failed(`Error: accepts 1 arg(s), received ${operands.length}\n`);
  const target = operands[0];
  const client = ociClient(worldFetch(world));
  let warning = '';
  try {
    switch (command) {
      case 'digest': {
        try {
          return done(`${(await client.manifest(target, 'HEAD')).digest}\n`);
        } catch (error) {
          if (!(error instanceof RegistryError)) throw error;
          warning = `${logTime(world)} HEAD request failed, falling back on GET: ${error.message}\n`;
          const manifest = await client.manifest(target, 'GET');
          return { ...done(`${manifest.digest}\n`), stderr: warning };
        }
      }
      case 'ls':
        try {
          const tags = await client.tags(target);
          return done(tags.map((tag) => `${tag}\n`).join(''));
        } catch (error) {
          if (error instanceof RegistryError) error.message = `reading tags for ${target}: ${error.message}`;
          throw error;
        }
      case 'manifest':
        try {
          return done((await client.manifest(target, 'GET')).bytes);
        } catch (error) {
          if (error instanceof RegistryError) error.message = `fetching manifest ${target}: ${error.message}`;
          throw error;
        }
      default:
        return failed(`Error: the simulation's crane does not do \`crane ${args.join(' ')}\`\n`);
    }
  } catch (error) {
    if (!(error instanceof RegistryError)) throw error;
    return failed(`${warning}Error: ${error.message}\n`);
  }
}
