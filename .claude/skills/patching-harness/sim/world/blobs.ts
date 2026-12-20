/**
 * The world's bytes, by their SHA-256: every manifest, configuration and layer a registry serves, every chart's
 * tarball, every tool's download and every SBOM, each kept once. An OCI registry is this already (a blob is asked for
 * by its digest), and the rest are named by a URL that maps to one. A recorded world keeps them as files
 * (`blobs/<hex>`), read when asked for; what a scenario or a synthetic world makes is kept in memory until saved.
 */
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The digest of some bytes, as a registry names them: `sha256:<hex>`. */
export const digestOf = (bytes: Uint8Array | string) => `sha256:${createHash('sha256').update(bytes).digest('hex')}`;

const HEX = /^sha256:([0-9a-f]{64})$/;

export class Blobs {
  readonly #memory = new Map<string, Buffer>();
  readonly #dir: string | undefined;

  /** Bytes kept in memory, and, with a folder, those of a recorded world, read from it when asked for. */
  constructor(dir?: string) {
    this.#dir = dir;
  }

  /** Keeps the bytes, and gives their digest. */
  put(bytes: Uint8Array | string): string {
    const buffer = Buffer.from(typeof bytes === 'string' ? Buffer.from(bytes, 'utf-8') : bytes);
    const digest = digestOf(buffer);
    if (!this.has(digest)) this.#memory.set(digest, buffer);
    return digest;
  }

  /** Keeps a JSON value as its bytes, written once and for all, and gives their digest. */
  putJson(value: unknown): string {
    return this.put(JSON.stringify(value));
  }

  /**
   * Keeps bytes under a digest that is not theirs: a synthetic world's stand-in for an image whose real bytes it does
   * not have but whose digest the code under test names (the scan's proof). A client that holds bytes to their digest
   * refuses them, as it should.
   */
  alias(digest: string, bytes: Uint8Array) {
    if (!HEX.test(digest)) throw new Error(`${digest} is not a SHA-256 digest`);
    this.#memory.set(digest, Buffer.from(bytes));
  }

  /** What is held in memory, by digest: what a scenario or the simulation made, beside a recording's files. */
  made(): [string, Buffer][] {
    return [...this.#memory];
  }

  has(digest: string): boolean {
    return this.#memory.has(digest) || this.#file(digest) !== undefined;
  }

  get(digest: string): Buffer | undefined {
    const kept = this.#memory.get(digest);
    if (kept) return kept;
    const file = this.#file(digest);
    return file === undefined ? undefined : readFileSync(file);
  }

  json<T = unknown>(digest: string): T | undefined {
    const bytes = this.get(digest);
    return bytes === undefined ? undefined : (JSON.parse(bytes.toString('utf-8')) as T);
  }

  /** Writes what is held in memory into a folder's `blobs/`, beside what a recording already put there. */
  save(dir: string) {
    const blobs = join(dir, 'blobs');
    mkdirSync(blobs, { recursive: true });
    for (const [digest, bytes] of this.#memory) {
      const hex = HEX.exec(digest)?.[1];
      if (hex && !existsSync(join(blobs, hex))) writeFileSync(join(blobs, hex), bytes);
    }
  }

  #file(digest: string): string | undefined {
    const hex = HEX.exec(digest)?.[1];
    if (!hex || !this.#dir) return undefined;
    const file = join(this.#dir, 'blobs', hex);
    return existsSync(file) ? file : undefined;
  }
}
