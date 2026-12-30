/**
 * What the planner may hand back (`plannerResult`): a spec, a rejection or a question, each with what else it noticed
 * (docs/COMPONENTS/PLANNER.md#its-result).
 *
 * A spec does what the ticket's evidence or Martin asks, and no more. So each criterion quotes the words that ask for
 * it, and the schema refuses a quote that is not in what the criterion says it is from (`quoteProblem`): a criterion
 * the planner widened cannot claim words it was never told. Whether they do ask for it is the reviewer's to judge.
 */
import { inScope, type PayloadOf, touches } from '@software-factory/events';
import { PAYLOADS } from '@software-factory/events/schemas';
import { z } from 'zod';
import { entryProblem } from '../../gates/contradicts.ts';
import { TEST_FILE } from '../../gates/files.ts';
import { NEVER, plainPath } from '../../github/paths.ts';
import {
  criterionClaim,
  FLAG_NAMES_FILE,
  mentions,
  plainWords as plain,
  refuseMentions,
  scopedNamesInCode,
  unquotedWords as unquoted,
  words,
} from './agent.ts';
import { type Asked, routeOf } from './evidence.ts';

/** What is wrong with a scope entry, if anything: it must be a plain path in the repository, and keep out of the protected paths. */
function scopeProblem(entry: string, protectedPaths: readonly string[]): string | undefined {
  // A folder ends in its slash; the rest of it is a path like any other.
  if (!plainPath(entry.endsWith('/') ? entry.slice(0, -1) : entry))
    return `${entry} is not a plain path in the repository`;
  if (touches(entry, protectedPaths)) return `${entry} names a path no patch may change`;
  return undefined;
}

/**
 * What a criterion may come from, in the words the prompt gives each: the ticket, or Martin's request, each signal by
 * its number from 1, and Martin's answers with what he was asked. A criterion's quote is looked for here.
 */
export interface Sources {
  /** Which the work item has: a ticket, or Martin's request. A criterion may name only the one it has. */
  kind: Asked['kind'];
  /**
   * Whether a visitor's report opened the ticket: then `asked` is only what the ticket points at, and no signal is
   * quoted (`sourcesOf`).
   */
  report?: true;
  /** The ticket, or Martin's request, as the prompt tells it; on a report's ticket, what it points at. */
  asked: string;
  signals: string[];
  answers: string;
}

/** No sources at all: every quote is refused. */
const NOTHING: Sources = { kind: 'ticket', asked: '', signals: [], answers: '' };

/**
 * Whether words are in a source as whole words: never the inside of a word, which would let a few letters pass. Code
 * marks count for nothing: a quote may keep them or not.
 */
const within = (words: string, source: string) => {
  const escaped = words.replaceAll('`', '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped}(?![\\p{L}\\p{N}])`, 'u').test(plain(source).replaceAll('`', ''));
};

/** How many words a quote is: a hyphenated one is each of its parts, as a check's name (`search-takes-any-text`) is. */
const wordCount = (words: string) => words.split(/ |(?<=[\p{L}\p{N}])-(?=[\p{L}\p{N}])/u).length;

/**
 * What is wrong with a criterion's `from` and `quote`, if anything: `from` names the ticket, a signal there is by its
 * number, or Martin's answer when he has given one, and the quote, word for word, is in one of the sources it names.
 */
export function quoteProblem(from: string, quote: string, sources: Sources): string | undefined {
  const named: string[] = [];
  // What a report's ticket refused, said only when `from` names nothing else: one naming Martin's answer as well is
  // held to his words alone.
  let refused: string | undefined;
  // A ticket's criterion names the ticket, and an improvement's the request: never the one the work item has not.
  if ((sources.kind === 'ticket' ? /\bticket\b/i : /\brequest\b/i).test(from)) {
    if (sources.report && !sources.asked)
      refused =
        'a visitor’s report opened the ticket, and it points at nothing narrower than its page: quote Martin’s answer';
    else named.push(sources.asked);
  }
  // `signal 2`, `signals 1 and 2`, `signals 1, 3`, `signal #2`
  for (const [, list = ''] of from.matchAll(/\bsignals?\s*((?:#?\d+(?:\s*(?:,|and|&|\+|-|–)\s*)?)+)/gi)) {
    if (sources.report) {
      refused ??=
        'a visitor’s report opened the ticket, and a signal may be another defect of its kind: quote what the ticket points at, or Martin’s answer';
      continue;
    }
    for (const [n] of list.matchAll(/\d+/g)) {
      const signal = sources.signals[Number(n) - 1];
      if (signal === undefined) return `there is no signal ${n}`;
      named.push(signal);
    }
  }
  if (/\banswer/i.test(from)) {
    if (!sources.answers) return refused ?? 'Martin has answered nothing yet';
    named.push(sources.answers);
  }
  if (!named.length) {
    if (refused) return refused;
    return sources.kind === 'ticket'
      ? 'from names the ticket, a signal by its number, or Martin’s answer'
      : 'from names the request, or Martin’s answer';
  }
  const words = unquoted(quote);
  // A passage of one word, as a price alone on its line is, is quoted whole: what the report points at is all of it.
  const whole =
    sources.report &&
    named.includes(sources.asked) &&
    sources.asked.split('\n').some((line) => unquoted(line) === words);
  if (wordCount(words) < 2 && !whole) return 'a quote is the words that ask for the criterion: two or more of them';
  if (!named.some((source) => within(words, source)))
    return sources.report
      ? `the quote is not in ${from}: on a report’s ticket, copy the words from what the ticket points at, or from Martin’s answer, word for word`
      : `the quote is not in ${from}: copy the words that ask for the criterion from there, word for word`;
  return undefined;
}

/** The words of a spec the line publishes in its pull request's description: each by its path in the spec. */
const published = (spec: PayloadOf<'spec.written'>): { path: PropertyKey[]; text: string }[] => [
  { path: ['outcome'], text: spec.outcome },
  ...spec.criteria.flatMap((criterion, i) =>
    (['given', 'when', 'expect'] as const).map((part) => ({ path: ['criteria', i, part], text: criterion[part] })),
  ),
  { path: ['rollout'], text: spec.rollout },
];

/**
 * A spec as the planner handed it back, with each scoped package's name in the words the line publishes (`published`)
 * put in code, before the spec's own rules count their characters (`publicWords`). Anything not shaped as a spec is
 * left for the schema to refuse.
 */
function scopedInCode(spec: unknown): unknown {
  if (typeof spec !== 'object' || spec === null) return spec;
  const coded = (value: unknown) => (typeof value === 'string' ? scopedNamesInCode(value) : value);
  const { outcome, rollout, criteria } = spec as { outcome?: unknown; rollout?: unknown; criteria?: unknown };
  return {
    ...spec,
    ...('outcome' in spec ? { outcome: coded(outcome) } : {}),
    ...('rollout' in spec ? { rollout: coded(rollout) } : {}),
    ...(Array.isArray(criteria)
      ? {
          criteria: criteria.map((criterion: unknown) =>
            typeof criterion === 'object' && criterion !== null
              ? Object.fromEntries(
                  Object.entries(criterion).map(([key, value]) => [
                    key,
                    key === 'given' || key === 'when' || key === 'expect' ? coded(value) : value,
                  ]),
                )
              : criterion,
          ),
        }
      : {}),
  };
}

/**
 * The spec, with a scope of plain paths that keeps out of the protected paths, and every criterion naming what in the
 * ticket's evidence it comes from, and quoting the words there that ask for it. Its outcome, criteria and rollout
 * reach the pull request's description, so they mention nobody, and name a scoped package in code.
 */
const specWithin = (
  protectedPaths: readonly string[],
  sources: Sources,
  improvement: Improvement | undefined,
  shipped: PayloadOf<'spec.written'> | undefined,
) =>
  z.preprocess(
    (spec) => scopedInCode(noneContradicted(spec)),
    PAYLOADS['spec.written'].superRefine((spec, ctx) => {
      for (const { path, text } of published(spec)) refuseMentions(text, ctx, path);
      // A criterion is published on one line, where a code mark one part leaves open closes at the next part's.
      spec.criteria.forEach((c, i) => {
        if ([c.given, c.when, c.expect].some(mentions)) return;
        refuseMentions(`Given ${c.given}, when ${c.when}, then ${c.expect}.`, ctx, ['criteria', i]);
      });
      if (improvement) improvementProblems(spec, improvement, ctx);
      if (shipped) repeatsShipped(spec, shipped, ctx);
      spec.scope.forEach((entry, i) => {
        const problem = scopeProblem(entry, protectedPaths);
        if (problem) ctx.addIssue({ code: 'custom', path: ['scope', i], message: problem });
      });
      contradictsProblems(spec, protectedPaths, ctx);
      spec.criteria.forEach((criterion, i) => {
        if (criterion.shownBy === 'gates') {
          const message = 'a test shows each criterion, not the gates';
          ctx.addIssue({ code: 'custom', path: ['criteria', i, 'shownBy'], message });
        }
        if (!criterion.from) {
          const message = 'a criterion names what in the ticket or the signals asks for it';
          ctx.addIssue({ code: 'custom', path: ['criteria', i, 'from'], message });
        } else if (!criterion.quote) {
          const message = 'a criterion quotes the words in what it is from that ask for it';
          ctx.addIssue({ code: 'custom', path: ['criteria', i, 'quote'], message });
        } else {
          const problem = quoteProblem(criterion.from, criterion.quote, sources);
          if (problem) ctx.addIssue({ code: 'custom', path: ['criteria', i, 'quote'], message: problem });
        }
      });
    }),
  );

/**
 * Refuses each criterion of a spec written after its last spec's change merged that repeats one of that spec's: those
 * are met on main, which the planner's checkout is, so a test of one passes before the fix and shows nothing. An
 * improvement's `off` criterion, which says the pages are as they are now, holds at both commits, and may repeat.
 */
function repeatsShipped(spec: PayloadOf<'spec.written'>, shipped: PayloadOf<'spec.written'>, ctx: z.RefinementCtx) {
  const met = shipped.criteria.map(criterionClaim);
  spec.criteria.forEach((criterion, i) => {
    if (criterion.withFlag === 'off') return;
    const n = met.indexOf(criterionClaim(criterion));
    if (n < 0) return;
    const message = `this is criterion ${n + 1} of the spec that shipped, which main meets: write only criteria that fail at this commit`;
    ctx.addIssue({ code: 'custom', path: ['criteria', i], message });
  });
}

/** A spec that contradicts no test says so by leaving `contradicts` out: an empty list is read the same. */
function noneContradicted(spec: unknown): unknown {
  if (typeof spec !== 'object' || spec === null || !('contradicts' in spec)) return spec;
  const { contradicts, ...rest } = spec as { contradicts: unknown };
  return Array.isArray(contradicts) && contradicts.length === 0 ? rest : spec;
}

/**
 * What is wrong with the tests a spec says it contradicts, if anything: each must be one the gate can read
 * (`entryProblem`), in a test file the scope takes in and no protected path, and named once.
 */
function contradictsProblems(spec: PayloadOf<'spec.written'>, protectedPaths: readonly string[], ctx: z.RefinementCtx) {
  (spec.contradicts ?? []).forEach((entry, i) => {
    const issue = (message: string) => ctx.addIssue({ code: 'custom', path: ['contradicts', i], message });
    const problem = entryProblem(entry);
    if (problem) issue(`the test cannot be named: ${problem}`);
    else if (!inScope(entry.file, spec.scope))
      issue(`${entry.file} is not in the scope: a test it contradicts is one the change may change`);
    else if (touches(entry.file, protectedPaths)) issue(`${entry.file} names a path no patch may change`);
    // A file the gate compares: a helper under test/ holds no test it reads.
    else if (!TEST_FILE.test(entry.file)) issue(`${entry.file} is not a test file: name a test in one`);
    else if (spec.contradicts?.findIndex((e) => e.file === entry.file && e.test === entry.test) !== i) {
      issue(`${entry.test} in ${entry.file} is named twice`);
    }
  });
}

/** What an improvement's spec is held to beyond a fix's: the flags it may not take, and the one it keeps. */
interface Improvement {
  /** The flags other improvements have named. */
  flagsTaken: readonly string[];
  /** The flag its last spec named, which a spec written again keeps. */
  keeps?: string | undefined;
}

/**
 * What an improvement's spec must have that a fix's need not. It ships behind a flag of its own, off, and Verify
 * pictures the pages it changes: so it names its title, its flag, a fresh one, and its pages, or the line would hand
 * over a change with nothing to widen or turn off. Each criterion holds on one side of the flag, and there is one on
 * each: with it on, the change; with it off, the app as it was, which is what keeps the change off until Martin
 * widens it. Each comes from what Martin asked: his request, or his answer.
 */
function improvementProblems(
  spec: PayloadOf<'spec.written'>,
  { flagsTaken, keeps }: Improvement,
  ctx: z.RefinementCtx,
) {
  const issue = (path: (string | number)[], message: string) => ctx.addIssue({ code: 'custom', path, message });
  if (spec.title === undefined) issue(['title'], 'an improvement’s spec names it, in a few words');
  if (spec.flag === undefined) issue(['flag'], 'an improvement’s spec names the flag its change goes behind');
  else if (keeps !== undefined && spec.flag !== keeps) {
    issue(['flag'], `the improvement’s flag is ${keeps}, as its last spec named it: keep it`);
  } else if (keeps === undefined && flagsTaken.includes(spec.flag)) {
    issue(['flag'], `another improvement has named ${spec.flag}: give this one a flag of its own`);
  }
  if (spec.pages === undefined) issue(['pages'], 'an improvement’s spec names the pages its change shows on');
  spec.criteria.forEach((criterion, i) => {
    if (criterion.withFlag === undefined) {
      issue(['criteria', i, 'withFlag'], 'each criterion of an improvement says the side of its flag: on or off');
    }
  });
  if (!inScope(FLAG_NAMES_FILE, spec.scope)) {
    issue(['scope'], `an improvement’s scope takes in ${FLAG_NAMES_FILE}, where the coder adds its flag’s name`);
  }
  for (const side of ['on', 'off'] as const) {
    if (!spec.criteria.some((c) => c.withFlag === side)) {
      issue(['criteria'], `an improvement’s spec has a criterion with its flag ${side}`);
    }
  }
}

/** The most findings one plan leaves triage. */
export const MAX_PLANNER_FINDINGS = 5;

/**
 * A path of the app: a page a visitor opens, or a route as the app's code names it. A query or fragment is cut off
 * rather than refused, as `findingSignal` would cut it (a query alone is `/`; nothing at all is still refused), so
 * one finding that names one does not cost the whole result: the query is the model's choice, and goes no further
 * than the finding's text, which triage reads as untrusted.
 */
const path = (example: string) =>
  z
    .string()
    .max(1000)
    .transform((value) => (value.trim() ? routeOf(value.trim()).trim() : ''))
    .pipe(
      z
        .string()
        .regex(/^\/\S*$/, `a path such as ${example}`)
        .max(200),
    );

/**
 * Something the planner noticed that its ticket does not ask for: where it shows, as a page and as the route that
 * serves it (as a visitor's report has both), and what it is, in its own words. Triage reads the words as it reads a
 * visitor's report: as untrusted data.
 */
const finding = z.strictObject({
  page: path('/products/camera'),
  route: path('/products/:slug'),
  text: words(300),
});

export type PlannerFinding = z.infer<typeof finding>;

/**
 * The findings that fit, up to the most a plan leaves; each that does not is left out, with why, rather than
 * refusing the result it came in: a finding is an extra for triage, and the spec beside it stands without it.
 */
const findings = z
  .array(z.unknown())
  .default([])
  .transform((given) => {
    const kept: PlannerFinding[] = [];
    const dropped: string[] = [];
    given.forEach((item, i) => {
      const parsed = finding.safeParse(item);
      if (!parsed.success) {
        const problems = parsed.error.issues.map((issue) => `${issue.path.join('.') || 'finding'}: ${issue.message}`);
        dropped.push(`findings.${i}: ${problems.slice(0, 2).join('; ')}`);
      } else if (kept.length >= MAX_PLANNER_FINDINGS) {
        dropped.push(`findings.${i}: past the ${MAX_PLANNER_FINDINGS} a plan may leave`);
      } else kept.push(parsed.data);
    });
    return { kept, dropped };
  });

type Sorted = { kept: PlannerFinding[]; dropped: string[] };

/** A verdict, each of the union's alike, with the findings that fit, and why each other was left out, if one was. */
type WithFindings<T> = T extends { findings: Sorted }
  ? Omit<T, 'findings'> & { findings: PlannerFinding[]; dropped?: string[] }
  : never;

const withFindings = <T extends { findings: Sorted }>(result: T): WithFindings<T> => {
  const { kept, dropped } = result.findings;
  return { ...result, findings: kept, ...(dropped.length ? { dropped } : {}) } as unknown as WithFindings<T>;
};

/**
 * The planner's result, with its scope held to the protected paths given; with none, to the rules of the line that
 * hold whatever the repository's CODEOWNERS says. Its criteria quote the sources given (`sourcesOf`); with none, no
 * spec fits. A question fits only while Martin has not approved its last one with no answer (`asks`, from
 * `unanswered`). After its last spec's change merged (`shipped`), no criterion repeats one of that spec's.
 */
export const plannerResult = (
  protectedPaths: readonly string[] = NEVER,
  sources: Sources = NOTHING,
  improvement?: Improvement,
  asks = true,
  shipped?: PayloadOf<'spec.written'>,
) =>
  z
    .discriminatedUnion('verdict', [
      z.strictObject({
        verdict: z.literal('spec'),
        spec: specWithin(protectedPaths, sources, improvement, shipped),
        findings,
      }),
      /**
       * The ticket cannot be made testable, is not a defect in the app, or needs a fix the line may not make; or the
       * improvement needs a change the line may not make.
       */
      z.strictObject({ verdict: z.literal('reject'), reason: words(300), findings }),
      /** Something about what the app should do that only Martin can say. */
      ...(asks ? [z.strictObject({ verdict: z.literal('question'), question: words(300), findings })] : []),
    ])
    .transform(withFindings);

export type PlannerResult = z.infer<ReturnType<typeof plannerResult>>;
