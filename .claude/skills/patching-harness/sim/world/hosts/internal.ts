/** A stub, replaced by the fake tools' way in. */
import type { HostHandler } from '../../ports.ts';
import type { World } from '../world.ts';

export function internalHost(_world: World): HostHandler {
  return async () => new Response('not yet', { status: 404 });
}
