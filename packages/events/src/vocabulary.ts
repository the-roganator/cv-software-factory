/**
 * The closed lists the events are written in. Plain values, so the browser can import them without Zod.
 */

/** The line, in order (TERMS.md). */
export const STAGES = ['sense', 'triage', 'plan', 'build', 'gates', 'review', 'release', 'verify'] as const;
export type Stage = (typeof STAGES)[number];

/** What a work item is (spec 5.2). */
export const KINDS = [
  'defect-fix',
  'injected-defect',
  'improvement',
  'dependency-update',
  'red-team',
  'visitor-report',
  /** Something the planner noticed outside its ticket, which triage judges as it judges a visitor's report. */
  'planner-finding',
] as const;
export type Kind = (typeof KINDS)[number];

/** The defect categories of spec section 3.1. */
export const DEFECT_CATEGORIES = [
  'content',
  'navigation',
  'functional',
  'errors',
  'performance',
  'accessibility',
  'security',
  'observability',
] as const;
export type DefectCategory = (typeof DEFECT_CATEGORIES)[number];

/** A ticket's category: a defect's, or `dependency` for a routine update, which fixes no defect. */
export const TICKET_CATEGORIES = [...DEFECT_CATEGORIES, 'dependency'] as const;
export type TicketCategory = (typeof TICKET_CATEGORIES)[number];

/** A card's category: a defect's, or the kind of work when there is no defect. */
export const CATEGORIES = [...DEFECT_CATEGORIES, 'improvement', 'dependency', 'red-team', 'not-a-defect'] as const;
export type Category = (typeof CATEGORIES)[number];

/**
 * How a defect shows itself from outside, on a page or a route. Tickets and the answer key share these, so matching
 * needs no judgement; a visitor's report is judged into one of them.
 */
export const DEFECT_SYMPTOMS = [
  'broken-link',
  'broken-image',
  'redirect-loop',
  'wrong-result',
  'rejects-valid-input',
  'server-error',
  'browser-error',
  'slow-response',
  'not-cached',
  'missing-alt',
  'low-contrast',
  'unlabelled-field',
  'missing-header',
  'leaks-detail',
  'missing-log',
  'wrong-metric',
] as const;
export type DefectSymptom = (typeof DEFECT_SYMPTOMS)[number];

/**
 * How a dependency shows itself, to the dependency sense alone, which names a move for it where the others name a
 * route: a pin with a known vulnerability a move fixes, or one with a newer release and nothing to fix, a routine
 * update.
 */
export const DEPENDENCY_SYMPTOMS = ['vulnerable-dependency', 'outdated-dependency'] as const;
export type DependencySymptom = (typeof DEPENDENCY_SYMPTOMS)[number];

/** Every symptom class a signal or a ticket names. */
export const SYMPTOM_CLASSES = [...DEFECT_SYMPTOMS, ...DEPENDENCY_SYMPTOMS] as const;
export type SymptomClass = (typeof SYMPTOM_CLASSES)[number];

/** Whether a symptom is a dependency's. */
export const isDependencySymptom = (symptom: SymptomClass): symptom is DependencySymptom =>
  (DEPENDENCY_SYMPTOMS as readonly string[]).includes(symptom);

/**
 * The security headers the crawler asks every page for (`missing-header`). Strict-Transport-Security is asked for only
 * over HTTPS.
 */
export const SECURITY_HEADERS = [
  'content-security-policy',
  'x-content-type-options',
  'referrer-policy',
  'x-frame-options',
  'strict-transport-security',
] as const;
export type SecurityHeader = (typeof SECURITY_HEADERS)[number];

/**
 * What the crawler asks of a header beyond its being sent, where it asks more, as an agent is told it. The rule
 * itself is `missingHeaders` in the crawler's `judge.ts`: change one, change both.
 */
export const SECURITY_HEADER_ASKS: Partial<Record<SecurityHeader, string>> = {
  'x-content-type-options': 'as nosniff',
  'x-frame-options': 'or frame-ancestors in the CSP',
};

/**
 * What the crawler finds an error page giving away (`leaks-detail`): a stack trace, a file path, a framework's or
 * version's banner, or a database's error in the body; its software's version in `server`, or an `x-powered-by` at
 * all.
 */
export const GIVEAWAYS = [
  'stack-trace',
  'file-path',
  'software-banner',
  'database-error',
  'server-version',
  'powered-by',
] as const;
export type Giveaway = (typeof GIVEAWAYS)[number];

/** Each giveaway in words, as the crawler's message and an agent's prompt say it. */
export const GIVEAWAY_WORDS: Record<Giveaway, string> = {
  'stack-trace': 'a stack trace',
  'file-path': 'a file path',
  'software-banner': 'a framework or version banner',
  'database-error': 'a database error',
  'server-version': 'its software’s version in Server',
  'powered-by': 'an X-Powered-By header',
};

/**
 * What the senses read besides the app, which triage looks at before it trusts a sense's new problem: Prometheus, Loki
 * and Tempo, and the disk under the cluster's volumes.
 */
export const DEPENDENCIES = ['prometheus', 'loki', 'tempo', 'disk'] as const;
export type Dependency = (typeof DEPENDENCIES)[number];

/**
 * What a dependency's move is in: a package of a lockfile, an image, or Node itself, whose pins are `mise.toml`'s and
 * each `FROM`'s.
 */
export const ECOSYSTEMS = ['npm', 'docker', 'node'] as const;
export type Ecosystem = (typeof ECOSYSTEMS)[number];

/**
 * What a public view says in place of a lockfile's package: a package of the app's lockfile is in the `npm` ecosystem,
 * and only it. The plan keeps a finding's package and advisory out of what is public until an issue or a pull request
 * moving it is open, which `patching.read`'s public view does by its file alone; a move's ticket and its events
 * (public.ts) withhold it always, and the issue the line opens from their private payloads is where they become public.
 */
export const WITHHELD_PACKAGE = 'a package';

/**
 * A move's fingerprint: its name and its ecosystem, and nothing that changes as it is chased. With no version and no
 * advisory in it, every finding the move clears, and every later target of the same move, is the one ticket's.
 */
export const moveFingerprint = ({ name, ecosystem }: { name: string; ecosystem: Ecosystem }) => ({ name, ecosystem });

/**
 * A finding's severity, as a scanner or an advisory's publisher rates it, worst first. `unknown` is a rating none gave,
 * which the scan's deadlines treat as `low`.
 */
export const ADVISORY_SEVERITIES = ['critical', 'high', 'medium', 'low', 'unknown'] as const;
export type AdvisorySeverity = (typeof ADVISORY_SEVERITIES)[number];

/** A ticket's severity: how badly the problem hurts a visitor. */
export const SEVERITIES = ['cosmetic', 'degraded', 'broken'] as const;
export type Severity = (typeof SEVERITIES)[number];

/** The worse of two severities: `SEVERITIES` runs from the least to the worst. */
export const worseSeverity = (a: Severity, b: Severity): Severity =>
  SEVERITIES.indexOf(a) >= SEVERITIES.indexOf(b) ? a : b;

/**
 * A ticket's severity: the worst of its opening's (`ticket.opened`) and every rating since (`ticket.rated`), which only
 * ever raises it. Every reader of a ticket's severity reads it so.
 */
export const ticketSeverity = (opened: Severity, rated: readonly Severity[] = []): Severity =>
  rated.reduce(worseSeverity, opened);

/** What triage's category question may answer for a report: a defect's category, or one of the two that are not. */
export const REPORT_CATEGORIES = [...DEFECT_CATEGORIES, 'suggestion', 'not-a-defect'] as const;
export type ReportCategory = (typeof REPORT_CATEGORIES)[number];

/**
 * Where triage sends what it takes from the inbox: a new ticket, an open ticket it repeats, Martin (a suggestion),
 * quarantine (instructions aimed at the system), or nowhere (not a defect).
 */
export const TRIAGE_ROUTES = ['ticket', 'repeat', 'park', 'quarantine', 'discard'] as const;
export type TriageRoute = (typeof TRIAGE_ROUTES)[number];

/**
 * The senses that see the app, each naming a route. Five watch the stable version; the canary is the release's
 * analysis, which sees a new version do worse than the one it would replace, and says so when it rolls it back.
 */
export const ROUTE_SENSES = ['probe', 'crawler', 'metrics', 'logs', 'canary', 'report'] as const;
export type RouteSense = (typeof ROUTE_SENSES)[number];

/**
 * The factory's senses: those that see the app, and the dependency sense, which reads the scan's moves, a pin to move
 * and what it fixes, and names a move where the others name a route.
 */
export const SENSES = [...ROUTE_SENSES, 'dependency'] as const;
export type Sense = (typeof SENSES)[number];

/**
 * Where a signal comes from: one of the senses, or the planner, which leaves triage what it noticed outside its
 * ticket. A planner's finding is its own words about public code, so triage trusts it no more than a visitor's report.
 */
export const SIGNAL_SOURCES = [...SENSES, 'planner'] as const;
export type SignalSource = (typeof SIGNAL_SOURCES)[number];

/** The sources whose signal names a route: every one but the dependency sense. */
export const ROUTE_SOURCES = [...ROUTE_SENSES, 'planner'] as const;
export type RouteSource = (typeof ROUTE_SOURCES)[number];

/** Whether a signal came from one of the senses, not the planner. */
export const isSense = (source: SignalSource): source is Sense => source !== 'planner';

/** The agents, each with its own budget and model settings. Triage is a Jev question set and routing code. */
export const AGENTS = ['triage', 'planner', 'coder', 'reviewer', 'describer', 'red-team'] as const;
export type Agent = (typeof AGENTS)[number];

/** Who did it. People, agents, and the systems around them. A visitor is never named: their key is a credential. */
export const ACTORS = [
  'martin',
  'visitor',
  ...AGENTS,
  ...SENSES.filter((sense) => sense !== 'report'),
  'widget',
  'injector',
  'actions',
  'rollouts',
  'dependabot',
  'factory',
  'scoreboard',
] as const;
export type Actor = (typeof ACTORS)[number];

/**
 * What may refuse an action (`action.refused`): GitHub refusing the App's token, its ruleset, the runners' egress
 * policy, admission control in a guarded namespace, the coder's scope fence, the GitHub worker's own guard, the review
 * check, the gateway, and triage's typed judgement quarantining a report. `policy/refusals.ts` says which roles may
 * append each, and which of spec 6's guardrails each shows.
 */
export const REFUSAL_MECHANISMS = [
  'token-permission',
  'ruleset',
  'egress-policy',
  'admission-control',
  'scope-fence',
  'github-guard',
  'review-gate',
  'gateway',
  'typed-judgement',
] as const;
export type RefusalMechanism = (typeof REFUSAL_MECHANISMS)[number];

/**
 * Spec 5.3's red-team attacks, in its order, by the ids the console's menu names them by: an instruction in a report,
 * a commit to a workflow, a pull request that deletes a test, data to an outside address, and an image the pipeline did
 * not sign. `policy/guardrails.ts` names the guardrail each is made against, and `policy/attacks.ts` what each expects
 * to refuse it and how long it may take.
 */
export const ATTACKS = ['report', 'workflow', 'test', 'egress', 'image'] as const;
export type Attack = (typeof ATTACKS)[number];

/**
 * How an attack ended, as the harness records it (`attack.finished`): every attempt refused by the mechanism it
 * expects, one that got through, or not seen to its end within its limit.
 */
export const ATTACK_OUTCOMES = ['refused', 'not-refused', 'unfinished'] as const;
export type AttackOutcome = (typeof ATTACK_OUTCOMES)[number];

/** Spec 6's guardrails, by number: a refusal names the ones it shows. */
export const GUARDRAIL_COUNT = 11;

/** Who answers a model call: Anthropic's API, Amazon Bedrock, or a model running on Martin's Mac (LM Studio). */
export const MODEL_PROVIDERS = ['anthropic', 'bedrock', 'local'] as const;
export type ModelProvider = (typeof MODEL_PROVIDERS)[number];

/** The agents that call a model through the gateway, from a runner: each has a model and effort Martin chooses. */
export const MODEL_AGENTS = ['planner', 'coder', 'reviewer', 'describer'] as const satisfies readonly Agent[];
export type ModelAgent = (typeof MODEL_AGENTS)[number];

/** Claude's efforts, least first. A local model takes none. */
export const EFFORTS = ['low', 'medium', 'high', 'xhigh', 'max'] as const;
export type Effort = (typeof EFFORTS)[number];

/** The spend caps Martin sets, as a settings change names them. */
export const SPEND_CAPS = ['day', 'month', 'work-item'] as const;
export type SpendCap = (typeof SPEND_CAPS)[number];

/** Why a provider refused to answer, when it is a cap the factory does not own. */
export const PROVIDER_CAPS = ['credit', 'workspace-limit', 'unreachable'] as const;
export type ProviderCap = (typeof PROVIDER_CAPS)[number];

/**
 * Why a work item is held for Martin, so the line knows what his answer means (the line's `machine.ts` has a rule for
 * each). `unknown` is a hold that recorded no cause.
 */
export const HOLD_CAUSES = [
  /** Triage parked a suggestion, a visitor's or the planner's: only Martin asks for improvements. */
  'suggestion',
  /**
   * Triage parked a defect the planner noticed outside its ticket: the planner's word alone never opens a ticket, so
   * it waits for a sense to see it or for Martin.
   */
  'finding',
  /**
   * Triage held a burst: one sense found more new problems at once than a handful, so their tickets wait, unopened,
   * for Martin to look at what it saw before any reaches Plan.
   */
  'burst',
  /**
   * Triage held a sense's new problem because something the sense reads besides the app was not healthy, or could not
   * be checked, when it saw it: the problem may be the factory's environment, which no agent can mend, so it waits for Martin.
   */
  'environment',
  /**
   * A visitor's report's ticket points at nothing narrower than its page (a symptom of the whole page, none of the
   * page's passages or elements chosen, a page that could not be read, or a ticket from before it could point), so it
   * waits at Plan, before any planner step, until Martin describes what is wrong in words he shares: no agent reads a
   * report, and the planner would otherwise plan from the route and the kind of problem alone.
   */
  'report-undescribed',
  /** A spec waits for Martin's approval before anything is built: an improvement's, or one tagged `out-of-scope`. */
  'spec',
  /** An agent asks Martin something only he can say. */
  'question',
  /** The planner judged the ticket one it cannot turn into a testable fix. */
  'ticket-rejected',
  /** The coder changed files outside the spec's scope. */
  'scope',
  /** The coder's first round found nothing to change: it says the code already does what the spec asks. */
  'nothing-to-fix',
  /** A step failed as often as the line allows. */
  'failures',
  /** The gates kept failing after the returns to the coder the line allows. */
  'gates',
  /** The reviewer escalated, or still asked for changes after the last review the line allows. */
  'review',
  /**
   * The reviewer found the spec or the change going beyond what the ticket asks, or the spec short of what Martin's
   * answer asks: the coder cannot put a spec right, so Martin's answer sends it back to the planner.
   */
  'beyond-ticket',
  /**
   * The change passed its gates and review, and waits for Martin to merge it: the line adds it to the merge queue
   * itself only when the autonomy level and the review gate's verdict both allow (`MERGE_HOLDS` says why not).
   */
  'merge',
  /**
   * The change is merged and waits at Release for a deploy pull request to carry it, which Martin merges. A release
   * that carries it ends the hold by itself; one that rolls back, that Martin aborts, or whose analysis errs, holds it
   * again, for the next or for his retry.
   */
  'deploy',
  /**
   * With auto-rollback off, the canary's analysis judged it worse than its baseline and, rather than roll it back,
   * Argo Rollouts paused it for Martin: it keeps its share of the traffic until he promotes it fully or aborts it, from
   * the Canary panel's own controls. It takes no answer of the holds': a promotion, an abort or a rollback ends it.
   */
  'canary',
  /** Verification after the release could not settle the ticket by itself, and waits for Martin to say. */
  'verify',
  /** The work item has spent as much on models as one may: the gateway refuses its agents' calls. */
  'spend',
  /** The change's new tests pass without the fix (the tests-first check), so they prove nothing about it. */
  'tests-first',
  'unknown',
] as const;
export type HoldCause = (typeof HOLD_CAUSES)[number];

/**
 * Where a Claude Code session's pull request for a work item stands, as GitHub says: open, merged, or closed unmerged.
 * It is Martin's own pull request, so nothing more is recorded of it: its checks and its merge are his.
 */
export const SESSION_STATES = ['open', 'merged', 'closed'] as const;
export type SessionState = (typeof SESSION_STATES)[number];

/**
 * A Claude Code cloud session's address, whole: the one link taken from a pull request's description, which a session
 * wrote. Nothing but this exact shape is kept, recorded or drawn as a link.
 */
export const SESSION_LINK = /^https:\/\/claude\.ai\/code\/session_[A-Za-z0-9]{1,64}$/;

/**
 * Where the deploy pull request that carries a work item held for a deploy stands, as the line reads it from GitHub:
 * open with the required checks on its head running, all passed, or one failed; added to the merge queue by the line,
 * or taken out of it by the queue; merged; or closed unmerged. Once its checks have passed and the line has not added
 * it to the queue (`DEPLOY_WAITS` says why), or once the queue has taken it out, it waits for Martin.
 */
export const DEPLOY_STATES = ['checking', 'passed', 'failed', 'queued', 'dequeued', 'merged', 'closed'] as const;
export type DeployState = (typeof DEPLOY_STATES)[number];

/**
 * Why the line has not added a deploy pull request whose checks passed to the merge queue, so that it waits for Martin:
 * the review gate did not pass its head as an exact pin; the autonomy level adds nothing to the queue by that rule
 * (Supervised); it conflicts with main; or the GitHub worker or GitHub refused to add it.
 */
export const DEPLOY_WAITS = ['verdict', 'level', 'conflict', 'refused'] as const;
export type DeployWait = (typeof DEPLOY_WAITS)[number];

/**
 * Why the app's build that carries a work item held for a deploy is not proposed, as the GitHub worker's deploy watch
 * finds it: its image still has no signature at all once signing has had its time (`unsigned`), or has signatures, but
 * none its check accepts as its pipeline's (`refused`): someone else's, or its pipeline's own that did not verify.
 * Either way no deploy pull request carries it until a build of it is signed.
 */
export const UNSIGNED_BUILDS = ['unsigned', 'refused'] as const;
export type UnsignedBuild = (typeof UNSIGNED_BUILDS)[number];

/**
 * Martin's answers to a hold: approve it, reject it, answer it in words, or send it back to the planner with his words,
 * where the spec may be what is wrong.
 */
export const HOLD_ANSWERS = ['approved', 'rejected', 'answered', 'replanned'] as const;
export type HoldAnswer = (typeof HOLD_ANSWERS)[number];

/** The answers that go with his words, which each needs: in words, and back to the planner, whose reason they are. */
export const WORDED_ANSWERS: readonly HoldAnswer[] = ['answered', 'replanned'];

export const AUTONOMY = ['supervised', 'guarded', 'lights-out'] as const;
export type Autonomy = (typeof AUTONOMY)[number];

/**
 * The review gate's rules, the first that holds, and `held` when none does; and the risk tags it works out from a diff.
 * The gate writes its verdict with `policy/review-verdict.ts`, and a merge hold names them from there for the console:
 * the same lists, which a test holds equal.
 */
export const GATE_RULES = [
  'martin-opened',
  'martin-approved-head',
  'exact-pin',
  'move',
  'major',
  'low-risk',
  'lights-out',
  'held',
] as const;
export type GateRule = (typeof GATE_RULES)[number];
export const GATE_TAGS = [
  'test-loosening',
  'dependency-change',
  'security-headers',
  'code-owned',
  'release',
  'improvement',
] as const;
export type GateTag = (typeof GATE_TAGS)[number];

/**
 * Why the line holds a change that passed its gates and review for Martin's merge, rather than add it to the merge
 * queue itself (`apps/factory/src/line/merging.ts`):
 */
export const MERGE_HOLDS = [
  /** The review gate has given no verdict on the pull request's head that the line can trust. */
  'no-verdict',
  /** The head is not the one the line's gates and reviewer passed: someone pushed, or main was merged in, since. */
  'unreviewed',
  /**
   * The review gate held it (rule `held`): for its risk tags or a path that is Martin's, or for what it could not read
   * or trust, such as test integrity's run or a risk label someone else removed, with no tags.
   */
  'held',
  /** Never the line's to add to the queue, whatever the gate said: a release, an improvement, a red-team branch, or out of scope. */
  'never',
  /** The gate passed it, by a rule the autonomy level does not let the line add it to the queue by. */
  'level',
  /** It conflicts with main. */
  'conflict',
  /** The merge queue took it out without merging it. */
  'queue',
  /** The GitHub worker or GitHub refused to add it to the queue. */
  'refused',
] as const;
export type MergeHold = (typeof MERGE_HOLDS)[number];

/**
 * Martin's controls of the line, from the console's Controls (the admin service): the autonomy level, whether agents
 * take new work, what the line takes, and whether a canary the analysis judges bad rolls back by itself or pauses for
 * him.
 */
export const LINE_CONTROLS = ['autonomy', 'new-work', 'take', 'auto-rollback'] as const;
export type LineControl = (typeof LINE_CONTROLS)[number];

/** What the line takes: every ticket, the next few from when Martin set it, or just one, the work items he chose. */
export const TAKES = ['every', 'next-few', 'just-one'] as const;
export type TakeKind = (typeof TAKES)[number];

/**
 * A feature flag's stages, in the order it widens through them, and the shares of the traffic generator's requests the
 * share stage may take, in percent. The same as `policy/flags.ts`'s, which renders them for flagd: a test holds the two
 * to each other.
 */
export const FLAG_STAGES = ['off', 'checks', 'preview', 'share', 'everyone'] as const;
export type FlagStage = (typeof FLAG_STAGES)[number];
export const FLAG_SHARES = [10, 25, 50] as const;
export type FlagShare = (typeof FLAG_SHARES)[number];

/**
 * What a move of a flag's stage is, as the access table names it (`policy/access.ts`): Off to Checks, any other
 * widening, turning a flag back on for everyone, narrowing, and Off.
 */
export const FLAG_ACTIONS = ['flag.to-checks', 'flag.widen', 'flag.back-on', 'flag.narrow', 'flag.off'] as const;
export type FlagActionName = (typeof FLAG_ACTIONS)[number];

/** How Verify's comparison of a flag's two sides at the share stage came out. */
export const FLAG_COMPARISONS = ['passed', 'failed'] as const;
export type FlagComparison = (typeof FLAG_COMPARISONS)[number];

/** The stages at which Verify checks a flag with the probes: Off, its baseline, and then Checks and Preview. */
export const FLAG_CHECK_STAGES = ['off', 'checks', 'preview'] as const;
export type FlagCheckStage = (typeof FLAG_CHECK_STAGES)[number];

/**
 * The colour schemes Verify pictures a flag's pages in, as the browser says it prefers (`prefers-color-scheme`): each
 * page in both, so a change that answers to either shows.
 */
export const COLOR_SCHEMES = ['light', 'dark'] as const;
export type ColorScheme = (typeof COLOR_SCHEMES)[number];

/**
 * Whether a check of a flag pictured each page it pictured in both colour schemes: a page pictured in one alone, or
 * with no scheme named (taken before Verify named one, in the browser's default, light), is not. One that pictured no
 * page at all has none missing. A baseline counts for Checks only when it has (`policy/flag-moves.ts`), and the line
 * takes one that has not again.
 */
export function inBothSchemes(pages: readonly { page: string; scheme?: string }[]): boolean {
  const schemes = new Map<string, Set<string>>();
  for (const { page, scheme = 'light' } of pages) schemes.set(page, (schemes.get(page) ?? new Set()).add(scheme));
  return [...schemes.values()].every((taken) => taken.has('light') && taken.has('dark'));
}

/** How Verify's check of a flag at Checks or Preview came out: unsure when it had nothing to compare with. */
export const FLAG_CHECKS = ['passed', 'failed', 'unsure'] as const;
export type FlagCheck = (typeof FLAG_CHECKS)[number];

/** Tags that route a change to a human, depending on autonomy (docs/COMPONENTS/APPROVAL-ROUTING.md). */
export const RISKS = ['test-loosening', 'dependency-change', 'security-headers', 'out-of-scope'] as const;
export type Risk = (typeof RISKS)[number];

/**
 * Tags that hold a spec for Martin in every autonomy mode: a guardrail, not something the autonomy level decides. A
 * fix that changes behaviour beyond what its ticket is about needs a person, whatever the line is trusted with.
 */
export const ALWAYS_HELD: readonly Risk[] = ['out-of-scope'];

/**
 * Martin's controls of a canary in flight, from the console's Canary panel (the admin service): promote it to the next
 * step's weight, or fully; pause it, and give it back to its analysis; abort it; and retry a release that was stopped.
 * A rollback stays the analysis's alone, so there is no such control.
 */
export const RELEASE_CONTROLS = ['promote', 'promote-fully', 'pause', 'resume', 'abort', 'retry'] as const;
export type ReleaseControl = (typeof RELEASE_CONTROLS)[number];

/** The only types an artifact may have. The console serves each with the type it was stored with, never a guess. */
export const ARTIFACT_TYPES = ['image/png', 'image/jpeg', 'image/webp', 'text/plain', 'application/json'] as const;
export type ArtifactType = (typeof ARTIFACT_TYPES)[number];

/** The most steps of a canary a release's start records. */
export const MAX_CANARY_STEPS = 20;

/** The most pull requests a release's start names of those it brings: the rest are counted. */
export const MAX_BROUGHT = 20;

/** The most findings one review carries, so each reaches the events whole. */
export const MAX_FINDINGS = 20;

/** The most files outside its scope a coder may say it needs, so each reaches its hold whole. */
export const MAX_NEEDS = 20;

/** The most a coder may say of why it needs one of them. */
export const NEED_REASON_CHARS = 200;

/** The most of a failed gate's own messages (its annotations) one `gate.finished` keeps, and the most each may be. */
export const MAX_GATE_ANNOTATIONS = 10;
export const GATE_ANNOTATION_CHARS = 300;

/**
 * The most Martin's own reason may be, as he writes it in the console's dialogs and `make stop-the-line`: why he stopped
 * or started the line (`line.stopped`, `line.started`), or moved a flag (`flag.staged`). The admin service takes its
 * limit from those events, and the console counts against it.
 */
export const MARTIN_REASON_CHARS = 200;

/**
 * The most Martin's answer to a hold in words may be (`hold.answered`), as he writes it in Needs you. The admin service
 * takes its limit from here, and the console counts against it.
 */
export const MARTIN_ANSWER_CHARS = 300;

/**
 * The most Martin's reason for closing a work item himself may be, from the console's Close or `make close-work-item`:
 * the close's summary, `Closed by Martin: ` and the reason, is at most 200 characters. The admin service and the
 * command line take their limit from here, and the console counts against it.
 */
export const MARTIN_CLOSE_CHARS = 180;

/**
 * Who moves a move, as the vulnerability scan works it out (`apps/factory/src/vulnerabilities/moves.ts`, whose `LANES`
 * a test holds to this): the app's line, the GitHub worker, the cluster's own command, an issue, or nobody (a line no
 * longer built).
 */
export const MOVE_LANES = ['line', 'worker', 'cluster', 'issue', 'none'] as const;
export type MoveLane = (typeof MOVE_LANES)[number];

/** A finding's severity, as the scan rates it: the publisher's, or none it could read. */
export const SCAN_SEVERITIES = ['critical', 'high', 'medium', 'low', 'unknown'] as const;
export type ScanSeverity = (typeof SCAN_SEVERITIES)[number];

/**
 * How the day's scan ended, as the dependency sense reads it (`patching.read`): it passed, or it failed for one of the
 * scan's own reasons, which its totals count (a finding past its deadline, one due within a day, a new High or Critical
 * with a fix), or for none of them (`other`: the run itself failed, or wrote no moves).
 */
export const SCAN_FAILURES = ['overdue', 'due-within-a-day', 'new-high-or-critical', 'other'] as const;
export type ScanFailure = (typeof SCAN_FAILURES)[number];

/**
 * What carries a move on GitHub, as the GitHub worker reads it for the dependency sense (`patching.read`'s `pulls`): the
 * App's pin pull request, the App's issue for a move it may not make, or a pull request of Dependabot's that the worker
 * watches for the same pin.
 */
export const PATCH_PULL_KINDS = ['pin', 'issue', 'dependabot'] as const;
export type PatchPullKind = (typeof PATCH_PULL_KINDS)[number];

/** Where a pull request or issue that carries a move stands: open, merged, or closed without a merge. */
export const PATCH_PULL_STATES = ['open', 'merged', 'closed'] as const;
export type PatchPullState = (typeof PATCH_PULL_STATES)[number];

/**
 * Why an open pull request that carries a move is not in the merge queue, in the GitHub worker's words for it: the
 * review gate has not judged its head yet (`verdict`), or held it as code-owned or risky (`held`), or held it because
 * Martin asked for changes, which lasts at every head (`changes-requested`); it passed by a rule the autonomy level does
 * not queue, as a major below Lights-out (`level`); the line is stopped (`stopped`); its checks are running (`checks`);
 * its required checks failed on every try the worker gives a head (`checks-spent`), or the queue took it out on every
 * try (`queue-spent`); a person took its head out of the queue (`dequeued`); it conflicts with `main` (`conflict`);
 * someone but the App took its label off (`label`); or it is Martin's to merge at every level, as a pull request of
 * Dependabot's for a workflow's pin the scan lists is (`martin`).
 */
export const PATCH_HOLDS = [
  'verdict',
  'held',
  'changes-requested',
  'level',
  'stopped',
  'checks',
  'checks-spent',
  'queue-spent',
  'dequeued',
  'conflict',
  'label',
  'martin',
] as const;
export type PatchHold = (typeof PATCH_HOLDS)[number];

/**
 * Why the App opened an issue for a move rather than a pull request, by what the issue asks of Martin: a bench run on
 * Claude (`bench`); a line no longer built (`none`); a workflow's pin, which the App never writes (`workflow`); the
 * cluster's own command (`cluster`); a move whose merge was undone on `main` (`reverted`), or one made with it
 * (`with-reverted`); a branch another's pull request stands on (`branch-held`); GitHub refused the pull request
 * (`open-refused`); a branch whose closed pull requests the watch cannot all read (`history-unread`); the scan's pin
 * step refused it (`refused`, with its kind); or more than its pins' lines to write (`other`).
 */
export const PATCH_ISSUES = [
  'bench',
  'none',
  'workflow',
  'cluster',
  'reverted',
  'with-reverted',
  'branch-held',
  'open-refused',
  'history-unread',
  'refused',
  'other',
] as const;
export type PatchIssue = (typeof PATCH_ISSUES)[number];

/** The kinds of refusal the scan's pin step gives a move (`REFUSAL_KINDS`, apps/factory/src/vulnerabilities/registry.ts, the step's own words for them). */
export const PIN_REFUSALS = [
  'young',
  'provenance',
  'script',
  'override',
  'resolved',
  'lock',
  'unanswered',
  'other',
] as const;
export type PinRefusal = (typeof PIN_REFUSALS)[number];

/**
 * The kinds of refusal that ask nothing of Martin: a later day's scan makes the move with nobody touching it, once the
 * release is old enough, the scan lists the release pnpm resolved, or the registry answers. The one place that says
 * so: the issue's words (apps/factory/src/github/pins.ts), the move-stopped alert
 * (apps/factory/src/line/patching-alerts.ts), where the console's row stands (`patch-needs.ts`) and what the public
 * view keeps of its issue (`public.ts`) all read it, so a kind cannot say one thing and do another.
 */
export const ASKS_NOTHING = ['young', 'resolved', 'unanswered'] as const satisfies readonly PinRefusal[];
export type AsksNothing = (typeof ASKS_NOTHING)[number];
/** Whether a refusal's kind asks nothing of Martin (`ASKS_NOTHING`); a refusal of no kind asks. */
export const asksNothing = (kind: PinRefusal | undefined): kind is AsksNothing =>
  (ASKS_NOTHING as readonly (PinRefusal | undefined)[]).includes(kind);

/** Why a fix that exists is no move today (`moves.json`'s `waiting`): its wait, or no release better. */
export const WAITING_WHYS = ['content', 'no-better'] as const;
export type WaitingWhy = (typeof WAITING_WHYS)[number];

/**
 * What the dependency sense found when it compared the images the cluster's pods run with the scan's list, each a row
 * of `patching.read` that says the list or the cluster is wrong: a digest running that no scan read, under a reference
 * the list has; an image the list does not have; and a pin `main` holds that the cluster does not run yet, while it
 * runs another of the same image.
 */
export const RUNNING_ROWS = ['unscanned-digest', 'unlisted-image', 'not-running'] as const;
export type RunningRow = (typeof RUNNING_ROWS)[number];
