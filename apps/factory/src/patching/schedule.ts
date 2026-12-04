/**
 * When the dependency sense reads: as it starts, then an hour after each pass ends; and fifteen seconds after a pass the
 * worker's door or the store refused (it is starting, as when a deploy restarts it beside the sense, or its policy has
 * not admitted the sense); and five minutes after a pass that waits for a rollout or a scan in flight to settle.
 * The scan runs once a day (`.github/workflows/vulnerabilities.yml`), and the pull requests
 * and issues that carry its moves change at any hour: an hourly read has each within the hour.
 */

const HOUR = 3_600_000;

/**
 * How old the last day appended may be before the sense appends one again though nothing in it changed: so the console
 * and the line can tell a quiet day from a sense that has stopped.
 */
export const KEEP_DAY_HOURS = 12;

/**
 * When the next read is: an hour on, shortly (the worker's door or the store refused the pass), or once a new row that
 * may settle (`settles` in `sense.ts`) has had `SETTLING_MS` to go by itself.
 */
export type Next = 'hour' | 'shortly' | 'settling';

/** How soon a pass the worker's door refused is taken again: the worker listens within seconds of starting. */
export const SHORTLY_MS = 15_000;

/**
 * How soon a pass that found a new row that may settle reads again: a rollout Argo CD began, or the scan of the commit
 * the cluster already runs, ends within a few of them.
 */
export const SETTLING_MS = 300_000;

/**
 * How long a new row that may settle stands, as the running sense has seen it, before the day is appended with it: half
 * an hour, as long as Argo CD's own alerts give a sync (`ArgoCDOutOfSync`).
 */
export const SETTLED_MS = 1_800_000;

/** How long to wait after a pass. */
export const waitAfter = (next: Next): number =>
  next === 'shortly' ? SHORTLY_MS : next === 'settling' ? SETTLING_MS : HOUR;

/** Runs passes until `signal` aborts: one now, then as `waitAfter` says. */
export async function everyHour(pass: () => Promise<{ next: Next }>, signal: AbortSignal): Promise<void> {
  while (!signal.aborted) {
    const { next } = await pass();
    if (signal.aborted) return;
    await new Promise<void>((resolve) => {
      const stop = () => {
        clearTimeout(timer);
        resolve();
      };
      const timer = setTimeout(() => {
        signal.removeEventListener('abort', stop);
        resolve();
      }, waitAfter(next));
      signal.addEventListener('abort', stop, { once: true });
    });
  }
}
