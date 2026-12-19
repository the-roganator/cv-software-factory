/**
 * The world's downloads, by their URL (model.ts's `downloads`): a release's assets on GitHub (a tool's archive, k3s's
 * `k3s-images.txt`), a chart's tarball, an npm package's tarball, each the bytes the world holds for it. GitHub's own
 * hosts for them are here (`github.com`, and the two it redirects a download to); the other hosts serve theirs through
 * `serveDownload`. Each is served where it is asked for, with no redirect: a client follows one to the same bytes.
 *
 * A download is there only once what it belongs to is published: an asset of a release that is a draft or not yet out
 * is a 404, as GitHub's is to anyone but its maintainers, and so is a chart's tarball that only versions not yet made
 * list. Whatever the world holds no bytes for is the host's to answer, which here is a 404.
 */
import type { HostHandler } from '../../ports.ts';
import type { World } from '../world.ts';
import { assetShown, releaseShown } from './releases.ts';

/** A path's segments decoded, as the world keeps its URLs: k3s's `v1.31.4%2Bk3s1` is its tag `v1.31.4+k3s1`. */
export function decodedPath(pathname: string): string {
  return pathname
    .split('/')
    .map((segment) => {
      try {
        return decodeURIComponent(segment);
      } catch {
        return segment;
      }
    })
    .join('/');
}

/** The URLs a request may be kept under: as it was sent, and with its path decoded, its query let go either way. */
export function keysOf(url: string): string[] {
  const parsed = new URL(url);
  const sent = `${parsed.origin}${parsed.pathname}`;
  const decoded = `${parsed.origin}${decodedPath(parsed.pathname)}`;
  return sent === decoded ? [sent] : [sent, decoded];
}

/** As the real hosts type a download: a list of lines as text, everything else as bytes. */
export function contentTypeOf(url: string): string {
  return /\.txt$/i.test(new URL(url).pathname) ? 'text/plain; charset=utf-8' : 'application/octet-stream';
}

/** An answer with no body for a HEAD, as a server gives one. */
export function answer(
  request: Request,
  body: ConstructorParameters<typeof Response>[0],
  init: ResponseInit,
): Response {
  return new Response(request.method === 'HEAD' ? null : body, init);
}

/** GitHub's own words for a download it does not have, or not for this reader. */
export const notFound = (request: Request) =>
  answer(request, 'Not Found', { status: 404, headers: { 'content-type': 'text/plain; charset=utf-8' } });

const RELEASE_DOWNLOAD = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/releases\/download\/([^/]+)\/(.+)$/;

/**
 * Whether a download is out yet: an asset of a release the world knows is out once its release and its upload are, and
 * a chart's tarball once some version that lists it is. A download nothing in the world claims is as old as the world.
 */
function published(world: World, key: string): boolean {
  const now = world.clock.now();
  const asset = RELEASE_DOWNLOAD.exec(key);
  if (asset) {
    const [, owner, name, tag, file] = asset;
    const release = world.releasesOf(`${owner}/${name}`).find((each) => each.tag_name === tag);
    if (release) {
      if (!releaseShown(release, now)) return false;
      const listed = release.assets.find((each) => each.name === file);
      if (listed && !assetShown(listed, now)) return false;
    }
  }
  let listed = false;
  for (const [repo, charts] of Object.entries(world.data.charts))
    for (const versions of Object.values(charts))
      for (const version of versions)
        if (version.urls.some((url) => absolute(url, repo) === key)) {
          if (Date.parse(version.created) <= now) return true;
          listed = true;
        }
  return !listed;
}

/** A chart's URL as Helm resolves it: a relative one against its repository. */
function absolute(url: string, repo: string): string | undefined {
  try {
    return new URL(url, `${repo.replace(/\/$/, '')}/`).href;
  } catch {
    return undefined;
  }
}

/**
 * The download a request asks for, by its URL with the query let go: its bytes, a 404 where what it belongs to is not
 * out yet, or nothing where the world holds no such download (the caller's host answers that as its own).
 */
export function serveDownload(world: World, request: Request): Response | undefined {
  for (const key of keysOf(request.url)) {
    const digest = world.data.downloads[key];
    if (digest === undefined) continue;
    if (!published(world, key)) return notFound(request);
    const bytes = world.blobs.get(digest);
    if (!bytes) return undefined;
    return answer(request, new Uint8Array(bytes), {
      status: 200,
      headers: { 'content-type': contentTypeOf(key), 'content-length': String(bytes.length) },
    });
  }
  return undefined;
}

/** GitHub's hosts for a release's downloads: each serves what the world holds at the URL asked for. */
export function downloadHosts(world: World): Map<string, HostHandler> {
  const host: HostHandler = async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound(request);
    return serveDownload(world, request) ?? notFound(request);
  };
  return new Map(
    ['github.com', 'objects.githubusercontent.com', 'release-assets.githubusercontent.com'].map((name) => [name, host]),
  );
}
