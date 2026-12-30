/**
 * What the coder may hand back (`coderResult`): its change's title and note, or what it says in place of a change
 * (docs/COMPONENTS/CODER.md#its-result).
 */
import { MAX_FINDINGS, MAX_NEEDS, NEED_REASON_CHARS } from '@software-factory/events';
import { z } from 'zod';
import { plainPath } from '../../github/paths.ts';
import { commitTitle, publicWords, words } from './agent.ts';

/** Why a narrowed round that changed nothing failed, as its failure says it, which the attempt after it is told. */
export const NARROWED_REFUSAL = 'the spec no longer has criteria the branch was built to, whose work is still on it';

/** The most a coder may say of why it changed nothing: it is the hold's reason, after the line's own words. */
export const UNCHANGED_MAX = 200;

/** The reply a declined suggestion's thread is answered with. */
export const declinedReply = (reason: string) => `Declined by the factory’s coder: ${reason}`;

/**
 * The suggestions the coder declines, each by its number as it was given them, with its reason, which answers the
 * suggestion's thread on the pull request (`publicWords`).
 */
const declined = z
  .array(
    z.strictObject({ suggestion: z.number().int().min(1).max(MAX_FINDINGS), reason: publicWords(300, declinedReply) }),
  )
  .max(MAX_FINDINGS);

/** The files outside the scope the coder needs to change and may not, each with why. */
const needed = z
  .array(
    z.strictObject({
      path: z
        .string()
        .trim()
        .refine(plainPath, 'a plain path in the repository')
        .refine((path) => !path.endsWith('/') && !path.includes('*'), 'a file, not a folder or a pattern'),
      reason: words(NEED_REASON_CHARS),
    }),
  )
  .max(MAX_NEEDS);

/**
 * The result, for a round given `suggestions` suggestions: a declined one must be one of them. A round sent back for
 * suggestions alone (`alone`) may change nothing by declining every one. A round whose spec dropped criteria the branch
 * was built to (`narrowed`, on its first attempt) has their work to take out, so it may not change nothing.
 */
export function coderResult({
  suggestions = 0,
  alone = false,
  title = commitTitle,
  narrowed = false,
}: {
  suggestions?: number;
  alone?: boolean;
  title?: z.ZodType<string>;
  narrowed?: boolean;
} = {}) {
  return z
    .union([
      z.strictObject({
        /** The pull request's title, and its commit's headline, as a Conventional Commit: a fix's, or an improvement's. */
        title,
        /** The commit's body: what was wrong, which test shows it, what changed, and anything noticed and left alone. */
        note: words(1000),
        /** The suggestions it declined, with why; every other it took. */
        declined: declined.optional(),
        /** The files outside the scope it needs, which hold the work item and push nothing. */
        needs: needed.optional(),
      }),
      z.strictObject({
        /** Why the coder changed nothing, for Martin. */
        unchanged: words(UNCHANGED_MAX),
        /** Changing nothing, it declines every suggestion it was given, with why. */
        declined: declined.optional(),
        needs: needed.optional(),
      }),
      /** Every suggestion declined, and nothing changed. */
      z.strictObject({ declined }),
      /** The files outside the scope it needs, and nothing else. */
      z.strictObject({ needs: needed.min(1) }),
    ])
    .superRefine((result, ctx) => {
      // The branch still holds the work of criteria the spec no longer has: a round that leaves it there is not done.
      if (narrowed && !('title' in result) && !('needs' in result && result.needs?.length)) {
        const message = `${NARROWED_REFUSAL}: take their work out, or name the files outside the scope it is in`;
        const path = 'unchanged' in result ? 'unchanged' : 'declined';
        ctx.addIssue({ code: 'custom', path: [path], message });
      }
      // The change is approved: the round is for its suggestions, and declining every one is how it changes nothing.
      if (alone && 'unchanged' in result) {
        const message = 'a round for suggestions alone changes nothing by declining every one';
        ctx.addIssue({ code: 'custom', path: ['unchanged'], message });
      }
      // Changing nothing declines every suggestion, so that each thread is answered whatever Martin decides.
      if ('unchanged' in result && suggestions && !alone && (result.declined?.length ?? 0) < suggestions) {
        const message = 'a round that changes nothing declines every suggestion';
        ctx.addIssue({ code: 'custom', path: ['declined'], message });
      }
      if (!('declined' in result) || !result.declined) return;
      result.declined.forEach(({ suggestion }, i) => {
        const path = ['declined', i, 'suggestion'];
        if (suggestion > suggestions) {
          const message = suggestions
            ? `there are ${suggestions} suggestions, not ${suggestion}`
            : 'there are no suggestions';
          ctx.addIssue({ code: 'custom', path, message });
        } else if (result.declined?.findIndex((d) => d.suggestion === suggestion) !== i) {
          ctx.addIssue({ code: 'custom', path, message: `suggestion ${suggestion} is declined twice` });
        }
      });
      if ('title' in result || 'unchanged' in result) return;
      if (!alone) {
        const message = 'only a round sent back for suggestions alone may change nothing by declining them';
        ctx.addIssue({ code: 'custom', path: ['declined'], message });
      } else if (result.declined.length < suggestions) {
        const message = 'a round that changes nothing declines every suggestion';
        ctx.addIssue({ code: 'custom', path: ['declined'], message });
      }
    });
}

export type CoderResult = z.infer<ReturnType<typeof coderResult>>;
