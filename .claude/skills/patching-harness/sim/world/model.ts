/**
 * The shape of a world: everything outside GitHub that the scan, its pin step and the review gate ask, as data. It is
 * what a recording writes (`world.json`, `npm/`, `blobs/`) and what a synthetic world builds in code, and what the
 * hosts (hosts/) answer from and the fake tools (tools/) read. Every time in it is a time on the simulation's clock,
 * in milliseconds or ISO 8601 as the answer gives it, never shifted.
 */
import type { Advisory } from './advisories.ts';

export const WORLD_VERSION = 1;

/** An image repository at a registry: its tags, and the manifests (indexes and platforms') it serves, by digest. */
export interface RepositoryData {
  tags: Record<string, string>;
  /** Every manifest digest the repository serves: one not here is one it does not have, whoever else does. */
  manifests: string[];
}

/** A package Trivy finds in an image or a download, as its result lists it. */
export interface ContentPackage {
  name: string;
  version: string;
  /** Where in the image a language's package is (`opt/pnpm/node_modules/x/package.json`): Trivy's `PkgPath`. */
  path?: string | undefined;
  id?: string | undefined;
  srcName?: string | undefined;
  srcVersion?: string | undefined;
}

/** One of Trivy's results: a target (the OS, `Node.js`, a binary's path) and the packages it found there. */
export interface ContentResult {
  target: string;
  class: 'os-pkgs' | 'lang-pkgs' | string;
  type: string;
  packages: ContentPackage[];
}

/** What an image at a platform's manifest holds, or a tool's download, as Trivy reads it. */
export interface Contents {
  os?: { family: string; name: string } | undefined;
  results: ContentResult[];
}

/** A signature as cosign verifies it: Fulcio's certificate's identity and issuer, and GitHub's claims in it. */
export interface Signature {
  identity: string;
  issuer: string;
  workflowRepository?: string | undefined;
  workflowRef?: string | undefined;
  workflowSha?: string | undefined;
}

/** What is signed and attested of an image, by its index digest. */
export interface Signed {
  signatures: Signature[];
  /** Each SBOM attested, by its signer: the SPDX document a platform's build made, kept as a blob. */
  attestations: { signer: Signature; predicateType: string; predicate: string }[];
}

/** A package's document in npm's registry, as its registry gives it, each version's fields pnpm and the scan read. */
export interface NpmPackage {
  name: string;
  'dist-tags': Record<string, string>;
  versions: Record<string, Record<string, unknown> & { name: string; version: string }>;
  /** When each version was published, ISO 8601, with `created` and `modified`. */
  time: Record<string, string>;
}

/** A release in Node's `dist/index.json`. */
export type NodeRelease = Record<string, unknown> & { version: string; date: string };

/** A chart version in a repository's `index.yaml`. */
export type ChartVersion = Record<string, unknown> & { name: string; version: string; created: string; urls: string[] };

/** A GitHub release's download, as the releases API lists it. */
export interface ReleaseAsset {
  id: number;
  name: string;
  size: number;
  content_type: string;
  created_at: string;
  updated_at: string;
  browser_download_url: string;
  /** `sha256:<hex>`, as GitHub gives an asset's digest. */
  digest?: string | undefined;
}

/** A GitHub release, as the releases API gives it. */
export interface Release {
  id: number;
  tag_name: string;
  name: string;
  draft: boolean;
  prerelease: boolean;
  created_at: string;
  published_at: string | null;
  assets: ReleaseAsset[];
}

/**
 * A host that does not answer as it should: no answer at all (the connection dropped), or an answer of its own (a 5xx,
 * a 429, a 403 that says to wait). Every handler of the world is behind its faults.
 */
export interface Fault {
  host: string;
  /** Only requests whose path starts so; every request where absent. */
  path?: string | undefined;
  answer: 'none' | { status: number; headers?: Record<string, string> | undefined; body?: string | undefined };
  /** How many requests it answers before it ends; until cleared where absent. */
  times?: number | undefined;
}

export interface WorldData {
  version: typeof WORLD_VERSION;
  name: string;
  /** When it was recorded or built, in milliseconds: where a simulation's clock starts for it. */
  recordedAt: number;
  /** Image registries, by their API's host (`registry-1.docker.io` for Docker Hub), then repository. */
  registries: Record<string, Record<string, RepositoryData>>;
  /** What each image holds, by a platform manifest's digest (or an index's, for every platform it lists). */
  contents: Record<string, Contents>;
  /** What is signed and attested, by an image's index digest. */
  signed: Record<string, Signed>;
  advisories: Advisory[];
  node: {
    /** Node's `dist/index.json`, newest first, as nodejs.org gives it. */
    releases: NodeRelease[];
    /** Each release's `SHASUMS256.txt`, as a blob, by its version (`24.24.0`); one not here is made from the release. */
    shasums: Record<string, string>;
    /** Node's core vulnerability database (`vuln/core/index.json`), its entries by id. */
    database: Record<string, Record<string, unknown>>;
  };
  /** Chart repositories by URL (no trailing slash), each chart's versions, newest first. */
  charts: Record<string, Record<string, ChartVersion[]>>;
  /** GitHub releases, by `owner/name`, newest first. */
  releases: Record<string, Release[]>;
  /** Every download the world serves by URL (chart tarballs, release assets, `k3s-images.txt`), as a blob. */
  downloads: Record<string, string>;
  /** What a tool's download holds, by its URL, for Trivy's read of it unpacked. */
  tools: Record<string, Contents>;
  /** When Trivy's advisory database was built, in milliseconds; an hour before the clock's now where absent. */
  database: { builtAt?: number | undefined };
  faults: Fault[];
}

/** An empty world, built at a time. */
export function emptyData(name: string, at: number): WorldData {
  return {
    version: WORLD_VERSION,
    name,
    recordedAt: at,
    registries: {},
    contents: {},
    signed: {},
    advisories: [],
    node: { releases: [], shasums: {}, database: {} },
    charts: {},
    releases: {},
    downloads: {},
    tools: {},
    database: {},
    faults: [],
  };
}
