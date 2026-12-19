/**
 * GitHub's concurrency groups, for a run and for a job: in each group, of a repository, one runs and at most one waits.
 * A newer one that comes while one waits takes its place, and the one it replaces is cancelled without ever starting;
 * with `cancel-in-progress`, it cancels the one that runs too, and starts once that one has stopped. A run that asks
 * for a group it already holds is cancelled, as GitHub cancels a deadlock.
 */

/** What a holder is told when the group cancels it. */
export type Cancel = (why: string) => void;

interface Holder {
  /** The run it is of: a run that asks for a group it already holds or waits in would wait on itself. */
  owner: number;
  cancel: Cancel;
  /** Settles a waiting holder's turn: true when it may start, false when it was replaced. */
  turn?: (started: boolean) => void;
}

interface Group {
  running?: Holder | undefined;
  pending?: Holder | undefined;
}

export class Concurrency {
  private readonly groups = new Map<string, Group>();

  /**
   * Waits for a turn in the group. Resolves with a release to call once done, or with undefined when a newer holder
   * replaced this one before it started (it is then told why through `cancel`, and must not start).
   */
  async acquire(
    key: string,
    cancelInProgress: boolean,
    cancel: Cancel,
    owner: number,
  ): Promise<(() => void) | undefined> {
    const group = this.groups.get(key) ?? {};
    this.groups.set(key, group);
    if (group.running?.owner === owner || group.pending?.owner === owner) {
      // A caller and the workflow it calls, or one of its jobs, in one group: GitHub cancels it rather than wait.
      cancel(`Canceling since a deadlock for concurrency group '${key.split('\n').pop()}' was detected`);
      return undefined;
    }
    const holder: Holder = { owner, cancel };
    const release = () => {
      if (group.running !== holder) return;
      group.running = undefined;
      const next = group.pending;
      if (next) {
        group.pending = undefined;
        group.running = next;
        next.turn?.(true);
      } else this.groups.delete(key);
    };
    if (!group.running) {
      group.running = holder;
      return release;
    }
    if (group.pending) {
      const replaced = group.pending;
      group.pending = undefined;
      replaced.turn?.(false);
      replaced.cancel(`replaced in the concurrency group ${key} by a newer one waiting`);
    }
    const started = new Promise<boolean>((resolve) => {
      holder.turn = resolve;
    });
    group.pending = holder;
    if (cancelInProgress) group.running.cancel(`cancelled by a newer one in the concurrency group ${key}`);
    return (await started) ? release : undefined;
  }
}
