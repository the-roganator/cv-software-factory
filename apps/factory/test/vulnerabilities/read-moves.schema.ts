/**
 * `moves.json`'s shape as a Zod schema: what the reader written out in src/vulnerabilities/read-moves.ts is held to.
 * read-moves.test.ts gives both the same files, sound and damaged, and wants one answer of the two. Nothing but that
 * test reads this.
 */
import { z } from 'zod';
import { readTarget } from '../../src/vulnerabilities/fixes.ts';
import type { Kind } from '../../src/vulnerabilities/inventory.ts';
import { type DayCounts, LANES, MOVES_VERSION, type ScannedImage } from '../../src/vulnerabilities/moves.ts';
import { DIGEST } from '../../src/vulnerabilities/reference.ts';
import { SEVERITIES, type Severity } from '../../src/vulnerabilities/sarif.ts';

const COUNTS = z.strictObject(
  Object.fromEntries(SEVERITIES.map((s) => [s, z.number().int().nonnegative()])) as Record<Severity, z.ZodNumber>,
);
const DAY = z.string().regex(/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/);

/** Every kind of item inventory.ts lists that is an image: the compiler holds this to its `Kind`, both ways. */
const KINDS = [
  'ours',
  'third-party',
  'chart',
  'k3s',
  'k3s-release',
  'k3d',
  'dockerfile',
  'workflow',
] as const satisfies readonly Kind[];
const ALL_KINDS: Exclude<Kind, (typeof KINDS)[number] | 'lockfile'> extends never ? true : never = true;
void ALL_KINDS;

/**
 * An image reference by the distribution grammar (`[domain/]path[:tag][@digest]`), its digest a sha256 alone: what
 * the scan writes is an image GitHub's runner pulled, and anything else in its place is not one.
 */
const LABEL = '[a-zA-Z0-9](?:[a-zA-Z0-9-]*[a-zA-Z0-9])?';
/** A registry: a first part with a dot or a port, or `localhost`; anything else is the image's own path. */
const DOMAIN = String.raw`(?:(?:localhost|${LABEL}(?:\.${LABEL})+)(?::\d+)?|${LABEL}:\d+)/`;
const COMPONENT = '[a-z0-9]+(?:(?:[._]|__|-+)[a-z0-9]+)*';
const IMAGE_REFERENCE = new RegExp(
  String.raw`^(?:${DOMAIN})?${COMPONENT}(?:/${COMPONENT})*(?::[\w][\w.-]{0,127})?(?:@sha256:[0-9a-f]{64})?$`,
);

/** Text with no control character in it: a line, never a second one. */
const PLAIN = /^[^\p{Cc}]+$/u;
/** A path in the repository, as a pin names one: relative, and never up out of it. */
const PATH = z
  .string()
  .max(512)
  .regex(PLAIN)
  .refine((path) => !path.startsWith('/') && !path.split('/').includes('..'), 'a path out of the repository');

/** One image the scan read, as moves.ts writes `ScannedImage`. */
const SCANNED = (
  z.strictObject({
    kind: z.enum(KINDS),
    item: z.string().max(1024).regex(PLAIN),
    image: z.string().max(512).regex(IMAGE_REFERENCE),
    digests: z
      .array(z.string().regex(DIGEST))
      .min(1)
      .refine((list) => new Set(list).size === list.length, 'a digest twice'),
    // An image's pin is a line of a file: the scan writes none at 0.
    pin: z.strictObject({ file: PATH, line: z.number().int().positive() }),
  }) satisfies z.ZodType<ScannedImage>
)
  // An image pinned by its digest has it among those read.
  .refine((entry) => {
    const pinned = entry.image.split('@')[1];
    return pinned === undefined || entry.digests.includes(pinned);
  }, 'an image whose digest is not among those read');

/** The day's figures beside the moves, as moves.ts writes `DayCounts`: each a count. */
const COUNT = z.number().int().nonnegative();
const DAY_COUNTS = {
  noFix: COUNT,
  excepted: COUNT,
  overdue: COUNT,
  dueWithinDay: COUNT,
  newHighWithFix: COUNT,
  newHighWithoutFix: COUNT,
} satisfies Record<keyof DayCounts, z.ZodNumber>;
// Every figure moves.ts writes is read: one it adds and this lacks does not compile.
const ALL_COUNTS: Exclude<keyof DayCounts, keyof typeof DAY_COUNTS> extends never ? true : never = true;
void ALL_COUNTS;

/** `moves.json`, as moves.ts writes it: a reader refuses a version it does not know. */
export const MOVES_FILE_SCHEMA = z.strictObject({
  version: z.literal(MOVES_VERSION),
  repository: z.string(),
  judged: DAY,
  run: z.string().regex(/^\d+$/).optional(),
  totals: z.strictObject({
    fixed: z.number().int().nonnegative(),
    moves: z.number().int().nonnegative(),
    // The day's other figures, as the Patching panel shows them.
    ...DAY_COUNTS,
    // Every open result by severity: a scan made before it counted them writes none, and its file reads as it did.
    open: COUNTS.optional(),
    // How many of the moves are routine: a scan that lists none of them writes no count, and its file reads as it did.
    routine: z.number().int().nonnegative().optional(),
    // The pins its routine listing could not read: a scan that made no routine listing writes none.
    routineUnread: z.number().int().nonnegative().optional(),
    lanes: z.strictObject(
      Object.fromEntries(LANES.map((lane) => [lane, z.number().int().nonnegative()])) as Record<
        (typeof LANES)[number],
        z.ZodNumber
      >,
    ),
  }),
  moves: z.array(
    z.strictObject({
      repository: z.string(),
      name: z.string(),
      pins: z.array(z.strictObject({ file: z.string(), line: z.number().int().nonnegative() })),
      from: z.string(),
      to: z.string(),
      major: z.boolean(),
      clears: COUNTS,
      leaves: COUNTS,
      // Of what it leaves, what only a major clears: a file with no such move reads as it did.
      forMajor: COUNTS.optional(),
      deadline: DAY.optional(),
      newToday: z.number().int().nonnegative(),
      lane: z.enum(LANES as [(typeof LANES)[number], ...(typeof LANES)[number][]]),
      lockfile: z.boolean(),
      // A fix that waits for Martin's bench run: a file with no such move reads as it did.
      bench: z.literal(true).optional(),
      // The days it waited, none where the table gives its lane none: a file from a scan that wrote none reads as it did.
      days: z.number().int().nonnegative().optional(),
    }),
  ),
  // Each pin that waits, and why: a scan from before it said so writes none, and its file reads as it did.
  waiting: z
    .array(
      z
        .strictObject({
          name: z.string(),
          pins: z.array(z.strictObject({ file: z.string(), line: z.number().int().nonnegative() })),
          from: z.string(),
          lockfile: z.literal(false),
          why: z.enum(['content', 'no-better']),
          to: z.string().optional(),
          until: DAY.optional(),
          clears: COUNTS,
          // What its move would leave for a major: a file with none reads as it did.
          leaves: COUNTS.optional(),
          deadline: DAY.optional(),
          routine: z.literal(true).optional(),
        })
        // A wait for content names what it waits for and until when; a refusal names neither.
        .refine((each) => (each.why === 'content') === (each.to !== undefined && each.until !== undefined), {
          message: 'a wait that does not say what for',
        })
        .refine(
          (each) => each.to === undefined || readTarget(each.to) !== undefined,
          'a target the grammar does not read',
        )
        // A routine update's asks for no finding, and it waits for its content alone.
        .refine((each) => !each.routine || (each.why === 'content' && total(each.clears) === 0), 'no routine wait')
        .refine((each) => each.routine || total(each.clears) > 0, 'a wait of no finding'),
    )
    .optional(),
  scanned: z
    .array(SCANNED)
    .refine((list) => new Set(list.map((each) => JSON.stringify(each))).size === list.length, 'an image twice'),
});

const total = (counts: Record<Severity, number>) => SEVERITIES.reduce((sum, s) => sum + counts[s], 0);
