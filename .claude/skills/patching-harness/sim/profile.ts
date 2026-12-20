/**
 * Where the simulation's real time goes: a tally of every workflow run, job, step and action, every request the gateway
 * answers, every fake tool's call and every git command the simulation's own process runs, each by name, with how
 * often it came, its total and its longest, and the moments a scenario marks on the way (each scan in, the watch
 * over). It is what `profile.md` in the state folder is written from, and what to read before making the simulation
 * faster.
 *
 * It is off unless `SIM_PROFILE` is set (`make sim SIM_PROFILE=1`), and then costs a clock read a span; a campaign
 * writes it beside its verdicts, as `profile.json`. `SIM_PROFILE=cpu` also samples this process's own CPU, as
 * `--cpu-prof` does, into `cpu.cpuprofile` beside it, which Chrome's DevTools open. Time is the real time, from `performance`, never the virtual
 * clock's. Spans nest and overlap (a step's time holds the gateway's requests it made, and runs side by side each count
 * their own), so the tallies are where time is spent, not parts of one whole. Git's commands run synchronously in this
 * process, so their total is time nothing else here could run: the gateway answered no one meanwhile.
 */
import { mkdirSync, writeFileSync } from 'node:fs';
import { Session } from 'node:inspector';
import { join } from 'node:path';
import { monitorEventLoopDelay } from 'node:perf_hooks';

/** Whether the profile is kept: `SIM_PROFILE` set to anything but `0`. */
export const PROFILING = Boolean(process.env.SIM_PROFILE) && process.env.SIM_PROFILE !== '0';

interface Tally {
  count: number;
  totalMs: number;
  maxMs: number;
}

const tallies = new Map<string, Map<string, Tally>>();
const marks: { at: number; what: string; cpuMs: number }[] = [];
const began = performance.now();
const cpuAtStart = process.cpuUsage();
const delay = PROFILING ? monitorEventLoopDelay({ resolution: 20 }) : undefined;
delay?.enable();
const sampler = process.env.SIM_PROFILE === 'cpu' ? new Session() : undefined;
if (sampler) {
  sampler.connect();
  sampler.post('Profiler.enable');
  sampler.post('Profiler.start');
}

/** The CPU samples taken so far, as a `.cpuprofile`'s JSON, when `SIM_PROFILE=cpu`; sampling goes on after. */
export function cpuProfile(): Promise<string | undefined> {
  const session = sampler;
  if (!session) return Promise.resolve(undefined);
  return new Promise((resolve, reject) => {
    session.post('Profiler.stop', (error, result) => {
      if (error) return reject(error);
      session.post('Profiler.start');
      resolve(JSON.stringify(result.profile));
    });
  });
}

/** Counts `ms` of real time against a name in a category. */
export function record(category: string, name: string, ms: number): void {
  if (!PROFILING) return;
  let names = tallies.get(category);
  if (!names) {
    names = new Map();
    tallies.set(category, names);
  }
  const tally = names.get(name) ?? { count: 0, totalMs: 0, maxMs: 0 };
  tally.count += 1;
  tally.totalMs += ms;
  tally.maxMs = Math.max(tally.maxMs, ms);
  names.set(name, tally);
}

/** Runs `work`, counting its real time against a name, however it ends. */
export async function timed<T>(category: string, name: string, work: () => Promise<T>): Promise<T> {
  if (!PROFILING) return work();
  const start = performance.now();
  try {
    return await work();
  } finally {
    record(category, name, performance.now() - start);
  }
}

/** `timed`, for work that holds this process until it ends. */
export function timedSync<T>(category: string, name: string, work: () => T): T {
  if (!PROFILING) return work();
  const start = performance.now();
  try {
    return work();
  } finally {
    record(category, name, performance.now() - start);
  }
}

/** Where the profile is written at each mark, once a run names its folder. */
let folder: string | undefined;

/** Names the run's folder, where the profile is written at each mark from now on, so a run cut short leaves one. */
export function profileTo(dir: string): void {
  if (PROFILING) folder = dir;
}

/** A moment of a run, with the real time and this process's CPU time since the profile began. */
export function mark(what: string): void {
  if (!PROFILING) return;
  const cpu = process.cpuUsage(cpuAtStart);
  marks.push({ at: performance.now() - began, what, cpuMs: (cpu.user + cpu.system) / 1000 });
  if (!folder) return;
  mkdirSync(folder, { recursive: true });
  writeFileSync(join(folder, 'profile.json'), `${JSON.stringify(profile(), null, 2)}\n`);
}

/**
 * A URL's path with what varies from call to call put as its kind (a sha, a digest, a number, a version), so one
 * endpoint is one name: `GET registry.npmjs.org /<name>` rather than a name per package.
 */
export function pattern(method: string, url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    return `${method} ${url.slice(0, 80)}`;
  }
  const path = parsed.pathname
    .replace(/sha256:[0-9a-f]{64}/g, '<digest>')
    .replace(/\b[0-9a-f]{40}\b/g, '<sha>')
    .replace(/\/\d+(?=\/|$)/g, '/<n>')
    .replace(/\/v?\d+\.\d+[^/]*/g, '/<version>');
  const segments = path.split('/').filter(Boolean);
  // npm's packages and the registries' repositories are a name each: the host's shape is what is counted.
  const shape =
    parsed.hostname === 'registry.npmjs.org'
      ? segments.length > 1 && !segments[0]?.startsWith('@')
        ? '/<name>/…'
        : '/<name>'
      : `/${segments.slice(0, 5).join('/')}`;
  return `${method} ${parsed.hostname}${shape}`;
}

/** The profile as it stands: the tallies, longest first, and the marks in order. */
export function profile(): {
  realMs: number;
  cpuMs: number;
  eventLoopDelay: { meanMs: number; p99Ms: number; maxMs: number } | undefined;
  marks: typeof marks;
  tallies: Record<string, ({ name: string } & Tally)[]>;
} {
  const cpu = process.cpuUsage(cpuAtStart);
  const out: Record<string, ({ name: string } & Tally)[]> = {};
  for (const [category, names] of tallies) {
    out[category] = [...names]
      .map(([name, tally]) => ({
        name,
        count: tally.count,
        totalMs: Math.round(tally.totalMs),
        maxMs: Math.round(tally.maxMs),
      }))
      .sort((a, b) => b.totalMs - a.totalMs);
  }
  return {
    realMs: Math.round(performance.now() - began),
    cpuMs: Math.round((cpu.user + cpu.system) / 1000),
    eventLoopDelay: delay
      ? {
          meanMs: Math.round(delay.mean / 1e6),
          p99Ms: Math.round(delay.percentile(99) / 1e6),
          maxMs: Math.round(delay.max / 1e6),
        }
      : undefined,
    marks,
    tallies: out,
  };
}
