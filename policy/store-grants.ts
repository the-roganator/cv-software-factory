/**
 * What each role may do in the event store: every table, column and sequence a role is granted, the roles whose
 * grants it holds too, and the rows that row security lets it at. The migrations make them (`packages/store/migrations`);
 * `packages/store/test/grants.test.ts` migrates a throwaway store and fails unless its grants and row security are
 * exactly these, so a grant or a policy that grows, or a role that gains one, fails until this table says so.
 *
 * Human-owned: see `README.md`.
 */

export interface RoleGrants {
  /** Who connects as it, and why it has what it has. */
  for: string;
  /** The roles whose grants it holds as well as its own. */
  memberOf?: readonly string[];
  /**
   * Its privileges on each table or sequence, by name: `select`, `insert` and the like on the whole table, or
   * `insert (a, b)` on those columns only.
   */
  on: Readonly<Record<string, readonly string[]>>;
  /**
   * On a table with row security, the rows it may reach by each command (`select`, `insert`, `update`, `delete`, or
   * `all`), as the condition a row must meet: `true` for every row. A table with row security refuses a role every row
   * it is not named for here.
   */
  rows?: Readonly<Record<string, Readonly<Record<string, string>>>>;
  /**
   * The functions it may call that run with their owner's rights (`security definer`), by name and arguments: each
   * does one thing the role has no grant to do itself, and no other role, nor `PUBLIC`, may call it.
   */
  calls?: readonly string[];
  /**
   * One of Martin's roles: row security lets it append his commands (the admin event types, `ADMIN_TYPES` in the events
   * package), and open an improvement, and the line, triage and the gateway act on an admin event, or an improvement,
   * only when one of these appended it.
   */
  martin?: true;
}

/** The columns a sense may give a signal: the rest are triage's, or the store's defaults. */
const SIGNAL = 'insert (id, sense, fingerprint, signal)';

/**
 * Every role that reads the events reads every row, but the console's: it reads only the columns of their public views,
 * and only Martin's commands his roles appended, as the factory heeds them.
 */
const READ = 'true';
/**
 * Every worker appends any event but his commands, and opens any work item but an improvement or an attack's, which
 * only his roles open (0035_improvement-requests.sql, 0045_red-team-attacks.sql); and only the line appends its record
 * of what a release did
 * (0039_release-events-the-lines.sql). Every role, his included, appends a refusal only by a mechanism
 * `policy/refusals.ts` lets it speak for, under its guardrails, by restrictive policies beside these
 * (0040_refusals-by-mechanism.sql, 0041_refusals-as-they-read.sql, 0042_refusals-before-guardrails.sql).
 */
const NOT_HIS =
  '(NOT admin_event(type)) AND (NOT opens_improvement(type, payload)) AND (NOT opens_attack(type, payload)) AND ' +
  "((NOT line_only_event(type)) OR (CURRENT_USER = 'factory_line'::name))";

/** Martin's roles, as a condition on who appended an event names them. */
const BY_MARTIN = "appended_by in ('factory_admin', 'factory_operator', 'factory_enrol')";

export const STORE_GRANTS = {
  factory_worker: {
    for: "Every worker, as a member: read and append events, but Martin's commands. It cannot log in.",
    on: { events: ['select', 'insert'], store: ['select', 'insert'] },
    rows: { events: { select: READ, insert: NOT_HIS } },
  },
  factory_triage: {
    for:
      'Triage: takes each signal, records what it made of it, prunes the repeats it counted, numbers work items, and ' +
      "forgets visitors' reports once they are old enough (0032_forget-reports.sql).",
    memberOf: ['factory_worker'],
    on: {
      inbox: ['select', 'update (attempts, not_before, failure, triaged_at, outcome, work_item)', 'delete'],
      work_items: ['usage'],
    },
    rows: { inbox: { select: 'true', update: 'true', delete: "outcome = 'counted'" } },
    calls: ['forget_reports(timestamp with time zone)'],
  },
  factory_line: {
    for:
      "The line: its queue, its runners' job tokens and logs, spend, the pictures it names, and the signals it leaves " +
      'triage; and when each session started, to compare with the sign-ins (0038_line-reads-sign-ins.sql).',
    memberOf: ['factory_worker'],
    on: {
      line: [
        'select',
        'insert (work_item, stage)',
        'update (stage, moved_at, held_by, held_until, steps, failures, failure, effects, reopened, issue, session, issue_signal)',
      ],
      job_tokens: ['select', 'insert (token_sha256, job, work_item, agent, traceparent)', 'update (ended_at)'],
      step_logs: ['select', 'insert (job, work_item, agent, part, pod, hash, size, ending, reason)'],
      model_calls: ['select'],
      pictures: ['select'],
      flag_pictures: ['select'],
      looks: ['select'],
      inbox: [SIGNAL],
      sessions: ['select (signed_in_at)'],
    },
    rows: { inbox: { insert: "sense in ('canary', 'planner')" }, looks: { select: 'true' } },
  },
  factory_gateway: {
    for: 'The gateway: the ledger of model calls, and the job tokens it accepts.',
    memberOf: ['factory_worker'],
    on: { model_calls: ['select', 'insert'], job_tokens: ['select'] },
  },
  factory_probes: {
    for:
      "The probes: their signals, each release's pictures and each flag's (0034_flag-pictures.sql), and the looks " +
      'they box on them.',
    memberOf: ['factory_worker'],
    on: {
      pictures: [
        'select',
        'insert (canary, stable, path, route, before, after, changed, diff)',
        'update (rollout)',
        'delete',
      ],
      flag_pictures: [
        'select',
        'insert (flag, stage, revision, version, path, scheme, route, shot, changed, diff)',
        'delete',
      ],
      looks: ['select', 'insert', 'update (path, elements, seen_at)'],
      inbox: ['select (signal, triaged_at)', SIGNAL],
    },
    rows: {
      inbox: { select: "(triaged_at IS NULL) AND (sense not in ('report', 'planner'))", insert: "sense = 'probe'" },
      looks: { select: 'true', insert: "sense = 'probe'", update: "sense = 'probe'" },
    },
  },
  factory_crawler: {
    for: 'The crawler: its signals, and the looks it boxes.',
    memberOf: ['factory_worker'],
    on: { looks: ['select', 'insert', 'update (path, elements, seen_at)'], inbox: [SIGNAL] },
    rows: {
      inbox: { insert: "sense = 'crawler'" },
      looks: { select: "sense = 'crawler'", insert: "sense = 'crawler'", update: "sense = 'crawler'" },
    },
  },
  factory_intake: {
    for: "The intake: the metrics' signals.",
    memberOf: ['factory_worker'],
    on: { inbox: [SIGNAL] },
    rows: { inbox: { insert: "sense = 'metrics'" } },
  },
  factory_logs: {
    for: "The log watcher: its signals and visitors' reports, and where it left off.",
    memberOf: ['factory_worker'],
    on: { inbox: ['select (sense, signal)', SIGNAL] },
    rows: { inbox: { select: "sense in ('logs', 'report')", insert: "sense in ('logs', 'report')" } },
  },
  factory_admin: {
    for:
      "The admin service: appends Martin's commands and nothing else, but the work item of kind improvement his request " +
      'opens, and of kind red-team his launch of an attack opens, each of which it numbers ' +
      '(0035_improvement-requests.sql, 0045_red-team-attacks.sql); reads the full events his views need, and which work ' +
      'items the line has taken, as one leaves Just one only before then (0056_admin-reads-what-the-line-took.sql); ' +
      'and keeps the passkeys, enrolment codes, sessions and WebAuthn challenges of signing in (0023_martins-commands.sql).',
    martin: true,
    on: {
      events: ['select', 'insert'],
      store: ['select', 'insert'],
      work_items: ['usage'],
      line: ['select (work_item)'],
      passkeys: [
        'select',
        'insert (id, public_key, sign_count, transports, name, enrolled_with)',
        'update (sign_count, last_used_at, revoked_at)',
      ],
      enrolment_codes: ['select', 'update (tries, used_at)'],
      sessions: ['select', 'insert (id_sha256, passkey)', 'update (stepped_up_at, ended_at, ended_by)'],
      webauthn_challenges: [
        'select',
        'insert (challenge, purpose, session, code_sha256, expires_at)',
        'update (used_at)',
        'delete',
      ],
    },
    rows: {
      events: {
        select: READ,
        // Martin's commands, his improvement's and attack's openings, and his close of a work item, as a discard alone.
        insert:
          'admin_event(type) OR opens_improvement(type, payload) OR opens_attack(type, payload) OR ' +
          'closes_as_martin(type, payload, work_item)',
      },
    },
  },
  factory_operator: {
    for:
      'Martin from the command line: `make stop-the-line`, `make start-the-line`, `make take-the-line` and ' +
      '`make samples`. It appends any ' +
      "event, his commands among them, but the line's record of a release, which only as a sample " +
      '(0039_release-events-the-lines.sql), and reads which work items the line has taken, as the admin service does ' +
      '(0056_admin-reads-what-the-line-took.sql); no pod holds its password.',
    martin: true,
    on: { events: ['select', 'insert'], store: ['select', 'insert'], line: ['select (work_item)'] },
    rows: { events: { select: READ, insert: '(NOT line_only_event(type)) OR sample' } },
  },
  factory_enrol: {
    for:
      '`factory admin enrol`: adds an enrolment code, and revokes passkeys and their sessions, recording each passkey ' +
      'it revokes. Nothing else, and no pod holds its password.',
    martin: true,
    on: {
      events: ['select', 'insert'],
      store: ['select', 'insert'],
      enrolment_codes: ['insert (code_sha256)'],
      passkeys: ['select (id, name, enrolled_at, last_used_at, revoked_at)', 'update (revoked_at)'],
      sessions: ['select (passkey, ended_at)', 'update (ended_at, ended_by)'],
    },
    rows: { events: { select: "type = 'passkey.revoked'", insert: "type = 'passkey.revoked'" } },
  },
  factory_proofs: {
    for:
      "`make guardrails`, from the Mac: appends a guardrail's proof (`guardrail.proved`) and nothing else, which no " +
      'other role may append (0043_guardrail-proofs.sql). It reads only what its proofs read, each from the role that ' +
      "alone appends it: its own proofs; Martin's stops and starts of the line; the line's record of a canary aborted " +
      'or rolled back; and when each work item was taken onto the line. It reads no refusal, as no proof reads one ' +
      '(0044_proofs-read-no-refusals.sql). No pod holds its password but the migrate Job, which sets it.',
    on: { events: ['select', 'insert'], store: ['select', 'insert'], line: ['select (work_item, taken_at)'] },
    rows: {
      events: {
        select:
          "((type = 'guardrail.proved') AND (appended_by = 'factory_proofs')) OR " +
          "((type in ('line.stopped', 'line.started')) AND " +
          "(appended_by in ('factory_admin', 'factory_operator', 'factory_enrol'))) OR " +
          "((type in ('release.aborted', 'release.rolled-back')) AND (appended_by = 'factory_line'))",
        insert: "type = 'guardrail.proved'",
      },
    },
  },
  factory_redteam: {
    for:
      'The red-team harness: appends how an attack ended (`attack.finished`), which no other role may append, the ' +
      'refusals it relays for its attacks, and its work item’s close as the attack ended, each only on a work item one of Martin’s roles ' +
      'launched an attack on (0045_red-team-attacks.sql). It reads only what it acts on and waits for: his launches and ' +
      'the work items they opened; triage’s typed judgement and admission control’s refusals, each from a role that ' +
      'may speak for it; and its own events, so an append may be retried and a restart picks up where it left off. No ' +
      'other table. Its password is in `postgres-redteam`.',
    on: { events: ['select', 'insert'], store: ['select', 'insert'] },
    calls: ['red_team_report_signal(text)'],
    rows: {
      events: {
        select:
          "(appended_by = 'factory_redteam') OR " +
          `((${BY_MARTIN}) AND ((type = 'attack.launched') OR opens_attack(type, payload))) OR ` +
          "((type = 'action.refused') AND " +
          "((payload ->> 'mechanism') = ANY (ARRAY['typed-judgement', 'admission-control'])) AND " +
          "(appended_by = ANY (refusal_appenders((payload ->> 'mechanism')))))",
        insert:
          "((type in ('attack.finished', 'action.refused')) OR " +
          "((type = 'work-item.closed') AND ((payload ->> 'outcome') = ANY (ARRAY['refused', 'not-refused', 'unfinished'])))) " +
          'AND launched_by_martin(work_item)',
      },
    },
  },
  factory_patching: {
    for:
      'The dependency sense: appends the day’s moves (`patching.read`), which no other role may append, and nothing ' +
      'else; reads only its own events, the last of which it compares the day with (0050_patching.sql); and sends the ' +
      'app’s moves to triage as its own signals, reading none (0051_patching-sends.sql). No other table. Its password ' +
      'is in `postgres-patching`.',
    on: { events: ['select', 'insert'], store: ['select', 'insert'], inbox: [SIGNAL] },
    rows: {
      events: { select: "appended_by = 'factory_patching'", insert: "type = 'patching.read'" },
      inbox: { insert: "sense = 'dependency'" },
    },
  },
  factory_github: {
    for:
      'The GitHub worker: reads the autonomy level, the latest of Martin’s controls ' +
      '(`controls.changed`), and whether he has the line stopped, his latest `line.started` or `line.stopped`, so it ' +
      'adds to the merge queue only the moves they queue (`enqueues`, `policy/line.ts`), and none while the line is ' +
      'stopped; and nothing else: the columns those reads need, of the events his roles appended. It appends ' +
      'nothing, and reads no other table (0054_github-reads-the-level.sql, 0055_github-reads-the-stop.sql). Its ' +
      'password is in `postgres-github`.',
    on: { events: ['select (seq, type, version, payload, appended_by)'] },
    rows: {
      events: {
        select:
          "(type in ('controls.changed', 'line.started', 'line.stopped')) AND ((appended_by IS NULL) OR " +
          "(appended_by in ('factory_admin', 'factory_operator', 'factory_enrol')))",
      },
    },
  },
  console_reader: {
    for:
      "The console's server: public views of events, with the role that appended each (0040_refusals-by-mechanism.sql), " +
      "and the store's kind.",
    on: {
      events: ['select (seq, id, ts, work_item, type, version, actor, public, appended_at, appended_by)'],
      store: ['select'],
    },
    rows: {
      events: {
        select:
          '(NOT admin_event(type)) OR (appended_by IS NULL) OR ' +
          "(appended_by in ('factory_admin', 'factory_operator', 'factory_enrol'))",
      },
    },
  },
  scoreboard_writer: {
    for: 'The scoreboard: reads events and appends its own figures to a real store (0012_scoreboard.sql).',
    on: { events: ['select', 'insert'], store: ['select'] },
    rows: { events: { select: READ, insert: "type = 'score.updated'" } },
  },
  metrics_reader: {
    for: "The Postgres exporter: the server's statistics, and nothing of the store.",
    on: {},
  },
} as const satisfies Record<string, RoleGrants>;

/**
 * The restrictive insert policy on `events` that holds a guardrail's proof to the proofs' role
 * (`0043_guardrail-proofs.sql`), as the grants test reads it from the store: every role's insert must meet it as well as
 * its own. Martin's command line appends one only as a sample.
 */
export const PROOFS_ONLY_ROWS =
  "(type <> 'guardrail.proved') OR (CURRENT_USER = 'factory_proofs'::name) OR " +
  "((CURRENT_USER = 'factory_operator'::name) AND sample)";

/**
 * The restrictive insert policy on `events` that holds a close as an attack ended (refused, not refused, unfinished)
 * to the red-team harness's role (`0045_red-team-attacks.sql`), as the grants test reads it from the store, so no
 * worker closes any work item as an attack's result. Martin's command line closes one so only as a sample.
 */
export const ATTACK_CLOSE_ROWS =
  "(type <> 'work-item.closed') OR (COALESCE((payload ->> 'outcome'), '') <> ALL (ARRAY['refused', 'not-refused', " +
  "'unfinished'])) OR (CURRENT_USER = 'factory_redteam'::name) OR ((CURRENT_USER = 'factory_operator'::name) AND sample)";

/**
 * The restrictive insert policy on `events` that holds an attack's end to the red-team harness's role
 * (`0045_red-team-attacks.sql`), as the grants test reads it from the store: every role's insert must meet it as well
 * as its own. Martin's command line appends one only as a sample.
 */
export const REDTEAM_ONLY_ROWS =
  "(type <> 'attack.finished') OR (CURRENT_USER = 'factory_redteam'::name) OR " +
  "((CURRENT_USER = 'factory_operator'::name) AND sample)";

/**
 * The restrictive insert policy on `events` that holds the day's moves to the dependency sense's role
 * (`0050_patching.sql`), as the grants test reads it from the store: every role's insert must meet it as well as its
 * own. Martin's command line appends one only as a sample.
 */
export const PATCHING_ONLY_ROWS =
  "(type <> 'patching.read') OR (CURRENT_USER = 'factory_patching'::name) OR " +
  "((CURRENT_USER = 'factory_operator'::name) AND sample)";

/**
 * Martin's roles: the only ones that may append his commands or open an improvement, and the only ones the factory
 * heeds them from.
 */
export const MARTINS_ROLES = Object.entries(STORE_GRANTS as Record<string, RoleGrants>)
  .filter(([, grants]) => grants.martin)
  .map(([role]) => role);
