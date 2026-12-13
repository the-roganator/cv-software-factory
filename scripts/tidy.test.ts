import { describe, expect, it } from 'vitest';
import { type Image, unwanted, whole } from './tidy.ts';

/*
 * `make tidy` removes the images nothing needs: none a container uses, and none the repository pins now, by tag or by
 * digest, so the next run pulls nothing. Here with stand-ins for Docker's images and the checkout's text.
 */

const image = (id: string, tags: string[], digests: string[] = []): Image => ({ id, tags, digests, size: 1 });
const PINNED = `sha256:${'a'.repeat(64)}`;
const MOVED = `sha256:${'b'.repeat(64)}`;
const checkout = [`image: postgres:18.7-alpine3.24@${PINNED}`, 'FROM node:24-alpine'].join('\n');
const named = (text: string) => checkout.includes(text);

describe('tidy.ts', () => {
  it('keeps an image a pin names by digest, and removes the one the pin moved from', () => {
    const now = image('sha256:1', [], [`postgres@${PINNED}`]);
    const before = image('sha256:2', [], [`postgres@${MOVED}`]);
    expect(unwanted([now, before], new Set(), named)).toEqual([before]);
  });

  it("keeps an image the checkout names by tag, Docker Hub's prefix or not", () => {
    const kept = image('sha256:3', ['docker.io/library/node:24-alpine']);
    const once = image('sha256:4', ['staging-app-11:latest']);
    expect(unwanted([kept, once], new Set(), named)).toEqual([once]);
  });

  it('keeps an image a container uses, stopped or running, named or not', () => {
    const node = image('sha256:5', ['rancher/k3s:v1.37.2-k3s1']);
    expect(unwanted([node], new Set(['sha256:5']), named)).toEqual([]);
  });

  it('removes an image with no name at all, which nothing can ask for again', () => {
    const built = image('sha256:6', []);
    expect(unwanted([built], new Set(), named)).toEqual([built]);
  });

  it('names a reference only whole, with a registry or a digest beside it', () => {
    const names = (text: string, line: string) => new RegExp(whole(text)).test(line);
    expect(names('node:24.24', 'FROM node:24.24.0-alpine3.24')).toBe(false);
    expect(names('node:24', 'image: mynode:24')).toBe(false);
    expect(names('node:24', 'FROM docker.io/library/node:24@sha256:abc')).toBe(true);
    expect(names('node:24', 'node:24')).toBe(true);
    expect(names(PINNED, `postgres@${PINNED}`)).toBe(true);
  });
});
