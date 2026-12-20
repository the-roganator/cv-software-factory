/**
 * What the join stands in for beside the parts: the Node a base image runs where its configuration names none, read
 * from its layers as the scan reads it, so an image of ours built on a newer distroless runs that one's Node; and the
 * commits of the third-party actions the copies pin, which the forge reads.
 */
import { mkdirSync, mkdtempSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { actionCommit, actionPins, installedAt, nodeInLayers } from './join.ts';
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

describe("the third-party actions' commits", () => {
  it('stands in each commit the copies pin an action at, with a parent of its own, and nothing of the factory', () => {
    const clone = mkdtempSync(join(tmpdir(), 'sim-actions-'));
    mkdirSync(join(clone, '.github', 'workflows'), { recursive: true });
    const checkout = 'a'.repeat(40);
    writeFileSync(
      join(clone, '.github', 'workflows', 'ci.yml'),
      [
        'jobs:',
        '  one:',
        '    steps:',
        `      - uses: actions/checkout@${checkout} # v6`,
        `      - uses: github/codeql-action/upload-sarif@${'b'.repeat(40)}`,
        `  two:\n    uses: the-roganator/cv-software-factory-scratch/.github/workflows/x.yml@${'c'.repeat(40)}`,
        '      - uses: actions/setup-node@v6',
        '',
      ].join('\n'),
    );
    const pins = actionPins([clone]);
    expect([...pins.keys()].sort()).toEqual(['actions/checkout', 'github/codeql-action']);
    expect([...(pins.get('actions/checkout') ?? [])]).toEqual([checkout]);
    const commit = actionCommit('actions/checkout', checkout) as { sha: string; parents: { sha: string }[] };
    expect(commit.sha).toBe(checkout);
    expect(commit.parents[0]?.sha).toMatch(/^[0-9a-f]{40}$/);
    expect(commit.parents[0]?.sha).not.toBe(checkout);
    expect(actionCommit('actions/checkout', checkout)).toEqual(commit);
  });
});

describe("an image of ours's packages", () => {
  it('holds two versions of one package at two paths, as pnpm installs them', () => {
    expect(installedAt('@grpc/grpc-js', '1.13.5')).toBe(
      'app/node_modules/.pnpm/@grpc+grpc-js@1.13.5/node_modules/@grpc/grpc-js/package.json',
    );
    expect(installedAt('@grpc/grpc-js', '1.14.6')).not.toBe(installedAt('@grpc/grpc-js', '1.13.5'));
  });
});
