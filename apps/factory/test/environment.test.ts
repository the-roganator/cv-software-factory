import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse } from 'yaml';
import { ENVIRONMENT } from '../../../policy/triage.ts';
import { Loki } from '../src/clients/loki.ts';
import { Prometheus } from '../src/clients/prometheus.ts';
import { Tempo } from '../src/clients/tempo.ts';
import { environmentLook } from '../src/environment.ts';
import { DEPLOY, type Relabel, relabel } from './deploy.ts';
import { fakeFetch, vector } from './fakes.ts';

const at = new Date('2026-10-13T19:47:57.000Z');
const query = (text: string) => (url: URL) => url.searchParams.get('query') === text;
const volumes = 'bottomk(1, kubelet_volume_stats_available_bytes / kubelet_volume_stats_capacity_bytes)';
const lowest = 'min(prometheus_tsdb_lowest_timestamp_seconds)';
/** Prometheus's oldest sample, a week before `at`. */
const weekBefore = vector([{}, at.getTime() / 1000 - 7 * 86_400]);

/** The targets the senses read, as the local cluster's `up` labels them, and one of the platform's that they do not. */
const PROMETHEUS = { job: 'prometheus', instance: 'localhost:9090' };
const TRAEFIK = {
  job: 'kubernetes-pods',
  namespace: 'kube-system',
  pod: 'traefik-77b898c5c8-jns7z',
  app_kubernetes_io_name: 'traefik',
};
const KUBELET = { job: 'kubernetes-nodes', instance: 'k3d-software-factory-server-0' };
const KYVERNO = { job: 'kubernetes-pods', namespace: 'kyverno', pod: 'kyverno-reports-controller-5dcbd84b4f-frdpn' };
const allUp = () => vector([PROMETHEUS, 1], [TRAEFIK, 1], [KUBELET, 1], [KYVERNO, 1]);

/** A cluster's backends, each answering as told. */
function backends(
  answers: {
    up?: unknown;
    otlp?: unknown;
    free?: unknown;
    records?: unknown;
    traces?: unknown[];
    lowest?: unknown;
  },
  now = at,
) {
  const seen: URL[] = [];
  const fetcher = fakeFetch(
    [
      { path: '/api/v1/query', when: query('up'), answer: () => answers.up ?? allUp() },
      { path: '/api/v1/query', when: query(lowest), answer: () => answers.lowest ?? weekBefore },
      { path: '/api/v1/query', when: query('count(target_info)'), answer: () => answers.otlp ?? vector([{}, 10]) },
      {
        path: '/api/v1/query',
        when: query(volumes),
        answer: () =>
          answers.free ?? vector([{ namespace: 'telemetry', persistentvolumeclaim: 'storage-loki-0' }, 0.94]),
      },
      { path: '/loki/api/v1/query', answer: () => answers.records ?? vector([{}, 1530]) },
      { path: '/api/search', answer: () => ({ traces: 'traces' in answers ? answers.traces : [{ traceID: 'a' }] }) },
    ],
    seen,
  );
  const look = environmentLook(
    {
      prometheus: new Prometheus('http://prometheus', fetcher),
      loki: new Loki('http://loki', fetcher),
      tempo: new Tempo('http://tempo', fetcher),
    },
    () => now,
  );
  if (!look) throw new Error('no look');
  return { look, seen };
}

const byName = async (look: Promise<{ dependencies: { name: string }[] }>) =>
  Object.fromEntries((await look).dependencies.map(({ name, ...reading }) => [name, reading]));

describe('the look at what the senses read', () => {
  it('finds each healthy, as of the time asked, saying what it saw', async () => {
    const { look, seen } = backends({});
    expect(await byName(look(at))).toEqual({
      prometheus: {
        healthy: true,
        saw: 'the 2 targets the senses read up, and metrics arriving over OTLP from 10 services',
      },
      disk: { healthy: true, saw: 'the fullest volume (telemetry/storage-loki-0) 94% free' },
      loki: { healthy: true, saw: '1530 records stored in the 5 minutes before' },
      tempo: { healthy: true, saw: 'traces stored in the 10 minutes before' },
    });
    expect(seen.find((url) => url.pathname === '/api/v1/query')?.searchParams.get('time')).toBe(
      String(at.getTime() / 1000),
    );
    // What the collector in `telemetry` stored, and not the pod log collector's, which arrive by another way.
    expect(seen.find((url) => url.pathname === '/loki/api/v1/query')?.searchParams.get('query')).toContain(
      'service_name!="pod-logs"',
    );
    const search = seen.find((url) => url.pathname === '/api/search');
    expect(search?.searchParams.get('end')).toBe(String(at.getTime() / 1000));
  });

  it('finds Loki unhealthy when it answers with nothing, as on 13 October, and Tempo when it has no trace', async () => {
    const { look } = backends({ records: vector(), traces: [] });
    const readings = await byName(look(at));
    expect(readings.loki).toEqual({ healthy: false, saw: 'no record stored from anything in the 5 minutes before' });
    expect(readings.tempo).toEqual({ healthy: false, saw: 'no trace stored from anything in the 10 minutes before' });
  });

  it('cannot tell about Tempo when it answers a search with something else', async () => {
    const { look } = backends({ traces: null as unknown as unknown[] });
    expect((await byName(look(at))).tempo).toEqual({
      healthy: null,
      saw: 'could not ask: Tempo answered a search with something else',
    });
  });

  it('finds Prometheus unhealthy with a target the senses read down, naming where, or missing', async () => {
    const traefikDown = vector([PROMETHEUS, 1], [TRAEFIK, 0], [KUBELET, 0], [KYVERNO, 1]);
    expect((await byName(backends({ up: traefikDown }).look(at))).prometheus).toEqual({
      healthy: false,
      saw: 'down: traefik kube-system/traefik-77b898c5c8-jns7z, kubelet k3d-software-factory-server-0; metrics arriving over OTLP from 10 services',
    });
    const noTraefik = vector([PROMETHEUS, 1], [KUBELET, 1]);
    expect((await byName(backends({ up: noTraefik }).look(at))).prometheus).toEqual({
      healthy: false,
      saw: 'no traefik target; metrics arriving over OTLP from 10 services',
    });
    const both = backends({ up: vector([PROMETHEUS, 1], [KUBELET, 0], [KYVERNO, 0]), otlp: vector() });
    expect((await byName(both.look(at))).prometheus).toEqual({
      healthy: false,
      saw: 'no traefik target; down: kubelet k3d-software-factory-server-0; no metrics arriving over OTLP (1 of the rest down)',
    });
  });

  it('holds nothing for a target the senses do not read, such as a crash-looping platform controller', async () => {
    const kyvernoDown = vector([PROMETHEUS, 1], [TRAEFIK, 1], [KUBELET, 1], [KYVERNO, 0]);
    expect((await byName(backends({ up: kyvernoDown }).look(at))).prometheus).toEqual({
      healthy: true,
      saw: 'the 2 targets the senses read up (1 of the rest down), and metrics arriving over OTLP from 10 services',
    });
  });

  it('finds Prometheus unhealthy with no scrape at all, or no metrics over OTLP', async () => {
    expect((await byName(backends({ up: vector() }).look(at))).prometheus).toMatchObject({ healthy: false });
    expect((await byName(backends({ otlp: vector() }).look(at))).prometheus).toEqual({
      healthy: false,
      saw: 'the 2 targets the senses read up, but no metrics arriving over OTLP',
    });
  });

  it('finds the disk unhealthy below a tenth free, and cannot tell with no measure', async () => {
    const full = vector([{ namespace: 'factory', persistentvolumeclaim: 'data-postgres-0' }, 0.03]);
    expect((await byName(backends({ free: full }).look(at))).disk).toEqual({
      healthy: false,
      saw: 'the fullest volume (factory/data-postgres-0) 3% free',
    });
    expect((await byName(backends({ free: vector() }).look(at))).disk).toEqual({
      healthy: null,
      saw: 'no measure of the cluster’s volumes',
    });
  });

  describe('a time older than a backend keeps, as for a signal that waited out a stop of the line', () => {
    // As on 27 November: the line stopped since the 17th, and Prometheus's oldest sample from the 20th.
    const stopped = new Date('2026-11-17T21:21:35.000Z');
    const started = new Date('2026-11-27T10:04:00.000Z');
    const empty = { up: vector(), otlp: vector(), free: vector(), records: vector(), traces: [] };
    const since = vector([{}, new Date('2026-11-20T08:00:00.000Z').getTime() / 1000]);

    it('finds that each keeps nothing from then, which is neither healthy nor not', async () => {
      expect(await byName(backends({ ...empty, lowest: since }, started).look(stopped))).toEqual({
        prometheus: {
          healthy: null,
          kept: false,
          saw: 'Prometheus keeps nothing from then: its oldest sample is from 20 November',
        },
        disk: {
          healthy: null,
          kept: false,
          saw: 'Prometheus keeps nothing from then: its oldest sample is from 20 November',
        },
        loki: { healthy: null, kept: false, saw: 'Loki keeps nothing from then: it keeps 7 days' },
        tempo: { healthy: null, kept: false, saw: 'Tempo keeps nothing from then: it keeps 3 days' },
      });
    });

    it('reads what a backend still has from then, and asks how far back it keeps only when it has nothing', async () => {
      const { look, seen } = backends({ lowest: since }, started);
      expect((await look(stopped)).dependencies.every((reading) => reading.healthy === true)).toBe(true);
      expect(seen.some((url) => url.searchParams.get('query') === lowest)).toBe(false);
    });

    it('still finds one unhealthy, or not checked, from a time it keeps', async () => {
      // A day after Prometheus's oldest sample, and within the three days Tempo keeps.
      const kept = new Date('2026-11-25T10:04:00.000Z');
      const readings = await byName(backends({ ...empty, lowest: since }, started).look(kept));
      expect(readings.prometheus).toEqual({ healthy: false, saw: 'no scrape stored at the time, not even of itself' });
      expect(readings.disk).toEqual({ healthy: null, saw: 'no measure of the cluster’s volumes' });
      expect(readings.loki).toEqual({ healthy: false, saw: 'no record stored from anything in the 5 minutes before' });
      expect(readings.tempo).toEqual({ healthy: false, saw: 'no trace stored from anything in the 10 minutes before' });
    });

    it('finds Prometheus unhealthy as before when it fails to say how far back it keeps', async () => {
      const failing = { lowest: { status: 'error' } };
      const readings = await byName(backends({ ...empty, ...failing }, started).look(stopped));
      expect(readings.prometheus).toEqual({ healthy: false, saw: 'no scrape stored at the time, not even of itself' });
      expect(readings.disk).toEqual({ healthy: null, saw: 'no measure of the cluster’s volumes' });
    });

    it('cannot tell when Prometheus does not say how far back it keeps', async () => {
      const readings = await byName(backends({ ...empty, lowest: vector() }, started).look(stopped));
      expect(readings.disk).toEqual({ healthy: null, saw: 'no measure of the cluster’s volumes' });
      expect(readings.prometheus).toMatchObject({ healthy: false });
    });
  });

  it('cannot tell about a backend that fails to answer twice, and asks again for the next signal', async () => {
    const seen: URL[] = [];
    const failing = (async (input: URL) => {
      seen.push(input);
      return new Response('', { status: 503 });
    }) as typeof fetch;
    const look = environmentLook({ loki: new Loki('http://loki:3100', failing) });
    expect(await look?.(at)).toEqual({
      at: at.toISOString(),
      dependencies: [{ name: 'loki', healthy: null, saw: 'could not ask: loki:3100/loki/api/v1/query answered 503' }],
    });
    expect(seen).toHaveLength(2);
    await look?.(new Date(at.getTime() + 1000));
    expect(seen).toHaveLength(4);
  });

  it('takes a dropped request again, and asks once a minute when every backend answers', async () => {
    let calls = 0;
    const flaky = (async () => {
      calls++;
      return calls === 1 ? new Response('', { status: 502 }) : Response.json(vector([{}, 12]));
    }) as typeof fetch;
    const look = environmentLook({ loki: new Loki('http://loki:3100', flaky) });
    expect((await look?.(at))?.dependencies[0]).toMatchObject({ healthy: true });
    await look?.(new Date(at.getTime() + 1000));
    expect(calls).toBe(2);
    await look?.(new Date(at.getTime() + 60_000));
    expect(calls).toBe(3);
  });

  it('looks at nothing with no backend', () => {
    expect(environmentLook({})).toBeUndefined();
  });
});

describe('Prometheus keeps what the look reads', () => {
  interface ScrapeConfig {
    enabled?: boolean;
    metric_relabel_configs?: Relabel[];
  }
  const values = async (file: string) => parse(await readFile(join(DEPLOY, file), 'utf-8'));
  const drops = (config: ScrapeConfig | undefined, name: string) =>
    relabel(config?.metric_relabel_configs ?? [], { __name__: name }) === undefined;

  it('still scrapes the kubelet’s volume stats, with its buckets dropped and on k3s its second copy off', async () => {
    const local = (await values('overlays/local/values/prometheus.yaml')) as {
      scrapeConfigs: Record<string, ScrapeConfig>;
    };
    expect(local.scrapeConfigs['kubernetes-api-servers']?.enabled).toBe(false);
    // The local overlay's own rules for the job would take the place of the base's.
    expect(local.scrapeConfigs['kubernetes-nodes']).toBeUndefined();
    const base = (await values('base/telemetry/values/prometheus.yaml')) as {
      scrapeConfigs: Record<string, ScrapeConfig>;
    };
    const nodes = base.scrapeConfigs['kubernetes-nodes'];
    expect(nodes?.enabled).not.toBe(false);
    const dropped = (name: string) => drops(nodes, name);
    for (const name of volumes.match(/kubelet_volume_stats_\w+/g) ?? []) expect(dropped(name)).toBe(false);
    expect(dropped('apiserver_request_duration_seconds_bucket')).toBe(true);
    expect(dropped('workqueue_work_duration_seconds_bucket')).toBe(true);
    expect(dropped('apiserver_request_duration_seconds_count')).toBe(false);
    expect(dropped('kubelet_running_pods')).toBe(false);
  });

  it.each([
    'kubernetes-pods',
    'kubernetes-pods-slow',
    'kubernetes-service-endpoints',
    'kubernetes-service-endpoints-slow',
  ])('counts only OTLP’s services in target_info: %s drops what it scrapes', async (job) => {
    const base = (await values('base/telemetry/values/prometheus.yaml')) as {
      scrapeConfigs: Record<string, ScrapeConfig>;
    };
    const config = base.scrapeConfigs[job];
    expect(drops(config, 'target_info')).toBe(true);
    expect(drops(config, 'otelcol_receiver_accepted_metric_points_total')).toBe(false);
  });

  it('is given those values on the local cluster', async () => {
    const kustomization = await readFile(join(DEPLOY, 'overlays/local/kustomization.yaml'), 'utf-8');
    const { patches } = parse(kustomization) as { patches: { target: { name: string }; patch: string }[] };
    const patch = patches.find((p) => p.target.name === 'prometheus')?.patch ?? '';
    expect(parse(patch)).toContainEqual({
      op: 'add',
      path: '/spec/sources/0/helm/valueFiles/-',
      value: '$values/deploy/overlays/local/values/prometheus.yaml',
    });
  });
});

describe('Loki and Tempo keep what triage’s policy says they do', () => {
  const values = async (file: string) => parse(await readFile(join(DEPLOY, file), 'utf-8'));

  it('deletes logs past `lokiKeepsHours`, and traces past `tempoKeepsHours`', async () => {
    const loki = (await values('base/telemetry/values/loki.yaml')) as {
      loki: { limits_config: { retention_period: string }; compactor: { retention_enabled: boolean } };
    };
    expect(loki.loki.limits_config.retention_period).toBe(`${ENVIRONMENT.lokiKeepsHours}h`);
    expect(loki.loki.compactor.retention_enabled).toBe(true);
    const tempo = (await values('base/telemetry/values/tempo.yaml')) as { tempo: { retention: string } };
    expect(tempo.tempo.retention).toBe(`${ENVIRONMENT.tempoKeepsHours}h`);
  });
});
