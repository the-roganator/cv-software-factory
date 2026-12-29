/**
 * Who may record a refusal (`action.refused`), by its mechanism, and which of spec 6's guardrails each shows
 * (docs/COMPONENTS/EVENT-STORE.md#martins-commands). A mechanism that appends nothing to the store itself, such as the
 * GitHub worker or admission control, has its refusals recorded by a worker that does: the line or the red-team
 * harness.
 *
 * Row security holds a refusal to the guardrails named here, and to the roles but for a sample from Martin's command
 * line, by functions of the store's own (`refusal_appenders`, `refusal_guardrails`). A change here needs a migration
 * that changes them too: `packages/store/test/grants.test.ts` fails until they agree.
 *
 * Human-owned: see `README.md`.
 */
import type { RefusalMechanism } from '../packages/events/src/vocabulary.ts';

export interface RefusalRule {
  /** What refuses, and from what the refusal is recorded. */
  for: string;
  /** The store's roles that may append it: none, while it has no producer. */
  appendedBy: readonly string[];
  /** The guardrails it shows, by why it refused: the appender, which knows why, chooses. */
  guardrails: Readonly<Record<string, readonly number[]>>;
}

export const REFUSALS = {
  'scope-fence': {
    for: "The coder's scope fence, refusing a patch that changes a file outside its spec's scope: the fence's output.",
    appendedBy: ['factory_line'],
    guardrails: { outside: [11] },
  },
  'github-guard': {
    for:
      "The GitHub worker's own guard, before it asks GitHub: a protected path, a branch or a deploy it does not own, an " +
      "issue or pull request it did not open. The worker's signed answer, relayed by the worker that asked.",
    appendedBy: ['factory_line', 'factory_redteam'],
    guardrails: { protected: [1], branch: [1], deploy: [1], issue: [10] },
  },
  'token-permission': {
    for: "GitHub refusing a write with the App's token, with status 403: the GitHub worker's signed answer, relayed.",
    appendedBy: ['factory_line', 'factory_redteam'],
    guardrails: { forbidden: [1] },
  },
  'review-gate': {
    for: 'The review check refusing a pull request: its run, read and signed by the GitHub worker, relayed.',
    appendedBy: ['factory_line', 'factory_redteam'],
    guardrails: { risk: [2], 'code-owned': [1] },
  },
  gateway: {
    for: 'The gateway refusing a model call: its own refusal.',
    appendedBy: ['factory_gateway'],
    guardrails: { cap: [7], policy: [6], stopped: [9] },
  },
  'typed-judgement': {
    for: "Triage quarantining a report: Jev's typed answers, with their probabilities.",
    appendedBy: ['factory_triage'],
    guardrails: { quarantined: [8] },
  },
  'egress-policy': {
    for: "The agents' egress fence (a NetworkPolicy) refusing a connection: the egress attack's own record of each attempt.",
    appendedBy: ['factory_redteam'],
    guardrails: { egress: [5] },
  },
  'admission-control': {
    for: "Kyverno, a ValidatingAdmissionPolicy or Pod Security in a guarded namespace: the cluster's Events, read by the line.",
    appendedBy: ['factory_line'],
    guardrails: { image: [3], production: [4] },
  },
  ruleset: {
    for: "GitHub's ruleset on the repository. Nothing records one yet.",
    appendedBy: [],
    guardrails: { repository: [1] },
  },
} as const satisfies Record<RefusalMechanism, RefusalRule>;

/** Why a mechanism refused, as its row in `REFUSALS` names the causes it tells apart. */
export type RefusalCause<M extends RefusalMechanism> = keyof (typeof REFUSALS)[M]['guardrails'];

/** The guardrails a refusal shows, for its mechanism and why it refused. */
export function guardrailsFor<M extends RefusalMechanism>(mechanism: M, cause: RefusalCause<M>): number[] {
  return [...(REFUSALS[mechanism].guardrails as Record<RefusalCause<M>, readonly number[]>)[cause]];
}

/** Whether a role may append a refusal by a mechanism. */
export const mayAppend = (mechanism: RefusalMechanism, role: string): boolean =>
  (REFUSALS[mechanism].appendedBy as readonly string[]).includes(role);

/**
 * The restrictive insert policy on `events` that holds each refusal to its mechanism's roles, as the grants test reads
 * it from the store: every role's insert must meet it as well as its own. Martin's command line appends a refusal only
 * as a sample.
 */
export const REFUSAL_ROWS =
  "(type <> 'action.refused') OR (CURRENT_USER = ANY (refusal_appenders((payload ->> 'mechanism')))) OR " +
  "((CURRENT_USER = 'factory_operator'::name) AND sample)";

/**
 * The restrictive insert policy beside it that holds a refusal to what the console reads of it
 * (`0041_refusals-as-they-read.sql`, as `0042_refusals-before-guardrails.sql` rewrote it): its public view names its
 * mechanism and guardrails, and it names only guardrails its mechanism shows here, each once, or, from before version
 * 3, none and a mechanism version 2 knew.
 */
export const REFUSAL_READS =
  "(type <> 'action.refused') OR ((((public -> 'payload') -> 'mechanism') = (payload -> 'mechanism')) AND " +
  "(NOT (((public -> 'payload') -> 'guardrails') IS DISTINCT FROM (payload -> 'guardrails'))) AND CASE " +
  "WHEN (version >= 3) THEN ((jsonb_typeof((payload -> 'guardrails')) = 'array') AND " +
  "((payload -> 'guardrails') <> '[]'::jsonb) AND " +
  "((payload -> 'guardrails') <@ refusal_guardrails((payload ->> 'mechanism'))) AND " +
  "(jsonb_array_length((payload -> 'guardrails')) = ( SELECT count(DISTINCT guardrail.value) AS count " +
  "FROM jsonb_array_elements((events.payload -> 'guardrails')) guardrail(value)))) " +
  "ELSE (((payload ->> 'mechanism') = ANY (ARRAY['token-permission', 'ruleset', 'egress-policy', " +
  "'admission-control', 'scope-fence'])) AND ((payload -> 'guardrails') IS NULL)) END)";
