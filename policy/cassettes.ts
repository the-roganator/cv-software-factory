/**
 * How long the gateway keeps its cassettes in `GATEWAY_MODE=record`, as on the cluster, where it replays none but
 * Jev's, when it has no TypeSafe key (docs/COMPONENTS/LLM-GATEWAY.md#keeping-them). There a cassette is the record of
 * what a call sent and got back, kept while a run might still be looked into. The gateway applies it
 * (`apps/factory/src/gateway/pruning.ts`); `model_calls`, the ledger, is never pruned.
 *
 * Human-owned: see `README.md`.
 */
export const CASSETTES = {
  /**
   * Days an agent's cassette is kept after its writing, its last call and the last close of the work items its calls
   * name, while none of them is open. One of Jev's, or one no call names, may hold a visitor's report, so it goes
   * sooner, by `REPORT_TEXT.cassetteDays` (`triage.ts`).
   */
  keepDays: 14,
  /** How often the gateway deletes the cassettes past `keepDays`, in hours. Once as it starts, too. */
  pruneHours: 6,
} as const;
