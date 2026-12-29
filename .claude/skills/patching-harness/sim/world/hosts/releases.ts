/**
 * GitHub's releases API for the repositories the world keeps releases of (model.ts's `releases`): the tools mise pins
 * and k3s, whose GitHub the simulation's own does not hold. The fake GitHub owns `api.github.com` and hands this every
 * request `RELEASE_PATH` matches for a repository it does not hold, so the scan's `toolReleases` and `k3s`, and the pin
 * step's `moveTool`, read a release's day here as they read it on GitHub.
 *
 * It answers as GitHub's REST API answers a reader who is not a maintainer: a draft, and a release not yet published,
 * are not there; the list is newest first and paged, with GitHub's `Link` header; every JSON answer carries GitHub's
 * rate limit headers; and a repository or release it does not know is GitHub's own 404. A scenario's fault on
 * `api.github.com` reaches it (`faulted`), as a rate limit does any request of GitHub's.
 */
import type { HostHandler } from '../../ports.ts';
import { faulted } from '../faults.ts';
import type { Release, ReleaseAsset } from '../model.ts';
import type { World } from '../world.ts';

/** The paths this answers, which the fake GitHub forwards: a repository's releases and anything under them. */
export const RELEASE_PATH = /^\/repos\/[^/]+\/[^/]+\/releases(?:\/|$)/;

const API = 'https://api.github.com';

/** Whether a reader who is not a maintainer sees a release: published, by now, and no draft. */
export function releaseShown(release: Release, now: number): boolean {
  return !release.draft && release.published_at !== null && Date.parse(release.published_at) <= now;
}

/** Whether an asset of a release is uploaded by now. */
export function assetShown(asset: ReleaseAsset, now: number): boolean {
  return Date.parse(asset.created_at) <= now;
}

/** An hour of GitHub's allowance, counted on the simulation's clock, for each world. */
const allowances = new WeakMap<World, { window: number; used: number }>();

/**
 * GitHub's rate limit headers: an allowance of 5,000 an hour with a token and 60 without, counted as requests come.
 * Nothing is refused for it here: a scenario that wants a refusal stages one (`FAULTS.rateLimited`).
 */
function rateLimit(world: World, request: Request): Record<string, string> {
  const now = world.clock.now();
  const hour = 3_600_000;
  let allowance = allowances.get(world);
  if (!allowance || now >= allowance.window + hour) {
    allowance = { window: now, used: 0 };
    allowances.set(world, allowance);
  }
  allowance.used += 1;
  const limit = request.headers.has('authorization') ? 5000 : 60;
  return {
    'x-ratelimit-limit': String(limit),
    'x-ratelimit-remaining': String(Math.max(limit - allowance.used, 0)),
    'x-ratelimit-reset': String(Math.floor((allowance.window + hour) / 1000)),
    'x-ratelimit-used': String(allowance.used),
    'x-ratelimit-resource': 'core',
  };
}

const JSON_TYPE = 'application/json; charset=utf-8';

function json(request: Request, world: World, status: number, body: unknown, headers: Record<string, string> = {}) {
  return new Response(request.method === 'HEAD' ? null : JSON.stringify(body), {
    status,
    headers: {
      'content-type': JSON_TYPE,
      'x-github-api-version-selected': '2022-11-28',
      ...rateLimit(world, request),
      ...headers,
    },
  });
}

const notFound = (request: Request, world: World) =>
  json(request, world, 404, { message: 'Not Found', documentation_url: 'https://docs.github.com/rest', status: '404' });

/** An asset as the API gives it: the world's fields, with the ones GitHub adds that the world does not keep. */
function assetJson(repository: string, asset: ReleaseAsset) {
  return {
    url: `${API}/repos/${repository}/releases/assets/${asset.id}`,
    node_id: `RA_sim${asset.id}`,
    label: null,
    uploader: null,
    state: 'uploaded',
    download_count: 0,
    ...asset,
  };
}

/** A release as the API gives it, its assets those uploaded by now. */
function releaseJson(repository: string, release: Release, now: number) {
  const api = `${API}/repos/${repository}`;
  return {
    url: `${api}/releases/${release.id}`,
    assets_url: `${api}/releases/${release.id}/assets`,
    upload_url: `https://uploads.github.com/repos/${repository}/releases/${release.id}/assets{?name,label}`,
    html_url: `https://github.com/${repository}/releases/tag/${release.tag_name}`,
    node_id: `RE_sim${release.id}`,
    target_commitish: 'main',
    body: '',
    tarball_url: `${api}/tarball/${release.tag_name}`,
    zipball_url: `${api}/zipball/${release.tag_name}`,
    ...release,
    assets: release.assets.filter((asset) => assetShown(asset, now)).map((asset) => assetJson(repository, asset)),
  };
}

/** A query's whole number, within bounds, or its default. */
function whole(value: string | null, fallback: number, min: number, max: number): number {
  const n = value === null ? Number.NaN : Number.parseInt(value, 10);
  return Number.isFinite(n) ? Math.min(Math.max(n, min), max) : fallback;
}

/** GitHub's `Link` header for a page of a list: the previous, next, last and first pages, where there are such. */
function link(path: string, perPage: number, page: number, pages: number): string | undefined {
  const at = (n: number) => `<${API}${path}?per_page=${perPage}&page=${n}>`;
  const parts = [
    ...(page > 1 ? [`${at(page - 1)}; rel="prev"`] : []),
    ...(page < pages ? [`${at(page + 1)}; rel="next"`, `${at(pages)}; rel="last"`] : []),
    ...(page > 1 ? [`${at(1)}; rel="first"`] : []),
  ];
  return parts.length ? parts.join(', ') : undefined;
}

/** GitHub's releases API, from the world's releases, behind the world's faults on `api.github.com`. */
export function releasesApi(world: World): HostHandler {
  const handler: HostHandler = async (request) => {
    const url = new URL(request.url);
    const route = /^\/repos\/([^/]+)\/([^/]+)\/releases(\/.*)?$/.exec(url.pathname);
    if (!route || (request.method !== 'GET' && request.method !== 'HEAD')) return notFound(request, world);
    const [, owner = '', name = '', rest = ''] = route;
    // GitHub reads an owner's and a repository's names in any case.
    const asked = `${owner}/${name}`.toLowerCase();
    const repository = Object.keys(world.data.releases).find((each) => each.toLowerCase() === asked);
    if (!repository) return notFound(request, world);
    const now = world.clock.now();
    // Newest first, as GitHub lists them, by when each was made.
    const shown = world
      .releasesOf(repository)
      .filter((release) => releaseShown(release, now))
      .sort((a, b) => Date.parse(b.created_at) - Date.parse(a.created_at));
    const one = (release: Release | undefined) =>
      release ? json(request, world, 200, releaseJson(repository, release, now)) : notFound(request, world);

    if (rest === '' || rest === '/') {
      const perPage = whole(url.searchParams.get('per_page'), 30, 1, 100);
      const page = whole(url.searchParams.get('page'), 1, 1, Number.MAX_SAFE_INTEGER);
      const pages = Math.max(Math.ceil(shown.length / perPage), 1);
      const body = shown.slice((page - 1) * perPage, page * perPage).map((each) => releaseJson(repository, each, now));
      const header = link(`/repos/${repository}/releases`, perPage, page, pages);
      return json(request, world, 200, body, header ? { link: header } : {});
    }
    if (rest === '/latest') return one(shown.find((release) => !release.prerelease));
    const tag = /^\/tags\/(.+)$/.exec(rest)?.[1];
    if (tag !== undefined) {
      let decoded = tag;
      try {
        decoded = decodeURIComponent(tag);
      } catch {}
      return one(shown.find((release) => release.tag_name === decoded));
    }
    const assetId = /^\/assets\/(\d+)$/.exec(rest)?.[1];
    if (assetId !== undefined) {
      const asset = shown
        .flatMap((release) => release.assets)
        .find((each) => String(each.id) === assetId && assetShown(each, now));
      if (!asset) return notFound(request, world);
      // Asked for as bytes, GitHub sends the reader to the download: the same bytes, served here.
      if (/application\/octet-stream/.test(request.headers.get('accept') ?? '')) {
        const digest = world.data.downloads[asset.browser_download_url];
        const bytes = digest === undefined ? undefined : world.blobs.get(digest);
        if (!bytes) return notFound(request, world);
        return new Response(request.method === 'HEAD' ? null : new Uint8Array(bytes), {
          status: 200,
          headers: { 'content-type': 'application/octet-stream', 'content-length': String(bytes.length) },
        });
      }
      return json(request, world, 200, assetJson(repository, asset));
    }
    const releaseId = /^\/(\d+)$/.exec(rest)?.[1];
    if (releaseId !== undefined) return one(shown.find((release) => String(release.id) === releaseId));
    return notFound(request, world);
  };
  return faulted(world, 'api.github.com', handler);
}
