/** A stub, replaced by its host's answers. */
import type { HostHandler } from '../../ports.ts';
import type { World } from '../world.ts';

export function downloadHosts(_world: World): Map<string, HostHandler> {
  return new Map();
}
