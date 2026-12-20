/**
 * The join's reads of the world for the simulation's build: the Node a base image runs where its configuration names
 * none, read from its layers as the scan reads it, so an image of ours built on a newer distroless runs that one's Node.
 */
import { describe, expect, it } from 'vitest';
import { nodeInLayers } from './join.ts';
import { World } from './world/world.ts';

describe("the Node in a base image's layers", () => {
  it("reads the release distroless's bin/node names, and none where no layer has one", () => {
    const world = World.empty({ now: () => Date.parse('2026-12-19T00:00:00Z') });
    world.publishImage('gcr.io/distroless/nodejs24-debian13:nonroot', {
      contents: { results: [] },
      node: '24.24.0',
      nodeIn: 'layer',
    });
    world.publishImage('docker.io/library/debian:13', { contents: { results: [] } });
    expect(nodeInLayers(world, 'gcr.io/distroless/nodejs24-debian13:nonroot')).toBe('24.24.0');
    expect(nodeInLayers(world, 'docker.io/library/debian:13')).toBeUndefined();
  });
});
