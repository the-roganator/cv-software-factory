/**
 * The world's chart repositories (model.ts's `charts`), each at its own URL: its `index.yaml`, which the scan reads for
 * each chart's versions and when each was made (deadlines.ts's `chartVersions`, through yq), and Helm reads to find a
 * version's tarball, and the tarballs themselves (`serveDownload`). Several repositories may share a host (GitHub
 * Pages', `<owner>.github.io/<project>`), so each is told apart by its path.
 *
 * The index is as of the clock: a version made after now is not in it, nor a chart with none made yet. It is written as
 * JSON, which is YAML too, and Helm and yq read it as such. Each version's URL names the gateway's path form
 * (`World.viaGateway`), as Helm follows it as it is and cannot add a header; a relative one is left for Helm to resolve
 * against the repository's URL, which is that form already.
 */
import type { HostHandler } from '../../ports.ts';
import type { ChartVersion } from '../model.ts';
import type { World } from '../world.ts';
import { answer, keysOf, notFound, serveDownload } from './downloads.ts';

/** A repository's index as of the clock, as `index.yaml` gives it. */
export function chartIndex(world: World, repo: string) {
  const now = world.clock.now();
  const entries: Record<string, ChartVersion[]> = {};
  for (const [chart, versions] of Object.entries(world.chartRepository(repo) ?? {})) {
    const made = versions
      .filter((version) => Date.parse(version.created) <= now)
      .map((version) => ({
        ...structuredClone(version),
        urls: version.urls.map((url) => (/^https?:\/\//.test(url) ? world.viaGateway(url) : url)),
      }));
    if (made.length) entries[chart] = made;
  }
  return { apiVersion: 'v1', entries, generated: world.iso(now) };
}

/** The repository whose `index.yaml` a request asks for, if the world has it. */
function repositoryAsked(world: World, request: Request): string | undefined {
  const keys = keysOf(request.url);
  return Object.keys(world.data.charts).find((repo) => keys.includes(`${repo.replace(/\/$/, '')}/index.yaml`));
}

/** A repository's index, where the request asks for one the world has; nothing otherwise. */
export function chartAnswer(world: World, request: Request): Response | undefined {
  const repo = repositoryAsked(world, request);
  if (repo === undefined) return undefined;
  return answer(request, `${JSON.stringify(chartIndex(world, repo))}\n`, {
    status: 200,
    headers: { 'content-type': 'application/x-yaml' },
  });
}

/** A host for each host the world's chart repositories are on: their indexes, and the downloads the world holds. */
export function chartHosts(world: World): Map<string, HostHandler> {
  const host: HostHandler = async (request) => {
    if (request.method !== 'GET' && request.method !== 'HEAD') return notFound(request);
    return chartAnswer(world, request) ?? serveDownload(world, request) ?? notFound(request);
  };
  const hosts = new Map<string, HostHandler>();
  for (const repo of Object.keys(world.data.charts)) {
    try {
      const url = new URL(repo);
      if (url.protocol === 'https:' || url.protocol === 'http:') hosts.set(url.host, host);
    } catch {}
  }
  return hosts;
}
