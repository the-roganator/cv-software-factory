/**
 * The stages a feature flag goes out in, as the shapes flagd reads (docs/COMPONENTS/FEATURE-FLAGS.md#the-stages). The
 * admin service writes Martin's stages into the one FeatureFlag, `flags` in `flagd`, rendered here and nowhere else, so
 * it writes typed stages and never flagd's own JSON.
 *
 * The `flagd-flag-stages` admission policy (deploy/base/admission/flagd/flag-stages.yaml) admits the admin service's
 * change only when every flag in it is in a shape rendered here, and the fence test
 * (apps/factory/test/flag-fences.test.ts) holds the cluster's answers to what this renders, so the two cannot drift
 * apart.
 *
 * Human-owned: see `README.md`.
 */

/** The stages, in the order a flag widens through them. */
export const STAGES = ['off', 'checks', 'preview', 'share', 'everyone'] as const;
export type StageName = (typeof STAGES)[number];

/** The shares of the signed requests the share stage may take, in percent. */
export const SHARES = [10, 25, 50] as const;
export type Share = (typeof SHARES)[number];

/** A flag's stage: the share stage with its share, any other alone. */
export type Stage = { stage: Exclude<StageName, 'share'> } | { stage: 'share'; share: Share };

/**
 * A feature flag's name, as the app names them: lower-case letters and digits, in words joined by hyphens. The app
 * never evaluates a flag named otherwise.
 */
export const FLAG_NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/;

/**
 * The reserved flag that names the flag set (docs/COMPONENTS/FEATURE-FLAGS.md#the-revision). Never a feature, and never
 * staged.
 */
export const REVISION_FLAG = 'flag-set-revision';

/**
 * How long the app may take a change of the flags before it is told: a narrowing or Off not taken within
 * `takeSeconds` pages Martin, and the app holding other flags, or not being asked, for more than `differMinutes`
 * notifies him (apps/factory/src/admin/flags-held.ts, apps/factory/src/alerts/rules.ts).
 */
export const FLAGS_HELD = { takeSeconds: 60, differMinutes: 5 } as const;

/** The words the app's `x-flags-revision` keeps for no revision: a revision is never one of them. */
export const RESERVED_REVISIONS = ['none', 'stale', 'invalid'] as const;

/** A revision the app reports as it is: visible ASCII, `!` to `~`, of 1 to 128 characters. */
export const REVISION = /^[!-~]{1,128}$/;

/** One flag as flagd reads it. */
export interface FlagdFlag {
  state: 'ENABLED';
  variants: Record<string, boolean | string>;
  defaultVariant: string;
  targeting?: Record<string, unknown>;
}

/** What the admin service writes to `flags`: its whole `spec`. */
export interface FlagsSpec {
  flagSpec: { flags: Record<string, FlagdFlag> };
}

export const isFlagName = (name: string): boolean => FLAG_NAME.test(name) && name !== REVISION_FLAG;

export const isRevision = (revision: string): boolean =>
  REVISION.test(revision) && !(RESERVED_REVISIONS as readonly string[]).includes(revision);

const VARIANTS = { on: true, off: false } as const;
const marked = [{ '==': [{ var: 'marked' }, true] }, 'on'];
const previewed = (name: string) => [{ in: [name, { var: 'preview' }] }, 'on'];
const shared = (share: Share) => [
  { '==': [{ var: 'signed' }, true] },
  {
    fractional: [
      ['on', share],
      ['off', 100 - share],
    ],
  },
];

/**
 * One feature flag at its stage, as flagd's targeting over the app's evaluation context
 * (docs/COMPONENTS/FEATURE-FLAGS.md#the-evaluation-context). Each stage keeps the ones before it: Checks is the
 * factory's own checks' requests (`marked`), Preview adds a request whose `preview` names the flag, Share a share of
 * the `signed` ones, which flagd's `fractional` rule picks by the signed id (`targetingKey`), and Everyone the rest.
 * Off is a change of the flag, never its deletion. Throws for a name that is not a flag's, or a share that is not one
 * of `SHARES`.
 */
export function flag(name: string, stage: Stage): FlagdFlag {
  if (!isFlagName(name)) throw new Error(`Not a feature flag's name: ${JSON.stringify(name)}`);
  const off = { state: 'ENABLED', variants: { ...VARIANTS }, defaultVariant: 'off' } as const;
  switch (stage.stage) {
    case 'off':
      return off;
    case 'checks':
      return { ...off, targeting: { if: [...marked, 'off'] } };
    case 'preview':
      return { ...off, targeting: { if: [...marked, ...previewed(name), 'off'] } };
    case 'share':
      if (!(SHARES as readonly number[]).includes(stage.share)) {
        throw new Error(`Not a share of the share stage: ${JSON.stringify(stage.share)}`);
      }
      return { ...off, targeting: { if: [...marked, ...previewed(name), ...shared(stage.share), 'off'] } };
    case 'everyone':
      return { ...off, defaultVariant: 'on' };
    default:
      throw new Error(`Not a stage: ${JSON.stringify((stage as { stage: unknown }).stage)}`);
  }
}

/** The revision flag, naming the flag set. Throws for a revision the app would not report as it is. */
export function revisionFlag(revision: string): FlagdFlag {
  if (!isRevision(revision)) throw new Error(`Not a flag set's revision: ${JSON.stringify(revision)}`);
  return { state: 'ENABLED', variants: { revision }, defaultVariant: 'revision' };
}

/**
 * The whole spec of `flags`: every flag at its stage, by name, and the revision. The admin service renders it from
 * every flag's latest stage and a new revision, and writes it whole. Throws as `flag` and `revisionFlag` do.
 */
export function flagsSpec(stages: Readonly<Record<string, Stage>>, revision: string): FlagsSpec {
  const flags: Record<string, FlagdFlag> = {};
  for (const name of Object.keys(stages).sort()) flags[name] = flag(name, stages[name] as Stage);
  flags[REVISION_FLAG] = revisionFlag(revision);
  return { flagSpec: { flags } };
}

/** Every stage there is, the share stage at each share: what a flag of `flags` is read back as. */
export const EVERY_STAGE: readonly Stage[] = STAGES.flatMap((stage): Stage[] =>
  stage === 'share' ? SHARES.map((share) => ({ stage, share })) : [{ stage }],
);

/** Whether two JSON values are the same, whatever the order of their keys. */
const same = (a: unknown, b: unknown): boolean => {
  if (a === b) return true;
  if (typeof a !== 'object' || typeof b !== 'object' || a === null || b === null) return false;
  if (Array.isArray(a) !== Array.isArray(b)) return false;
  const keys = Object.keys(a);
  return (
    keys.length === Object.keys(b).length &&
    keys.every((k) => Object.hasOwn(b, k) && same((a as Record<string, unknown>)[k], (b as Record<string, unknown>)[k]))
  );
};

/** The stage a flag of `flags` is at, when it is exactly one of the shapes; undefined when it is in none. */
export function stageOf(name: string, value: unknown): Stage | undefined {
  if (!isFlagName(name)) return undefined;
  return EVERY_STAGE.find((stage) => same(value, flag(name, stage)));
}

/**
 * `flags` read back, from the spec the cluster holds: each feature at its stage, the revision when it has one in its
 * shape, and, by name, any flag in no shape, which the admin service never writes back as it is.
 */
export function readFlags(spec: unknown): { stages: Record<string, Stage>; revision?: string; outside: string[] } {
  const flags = (spec as { flagSpec?: { flags?: unknown } } | undefined)?.flagSpec?.flags;
  const stages: Record<string, Stage> = {};
  const outside: string[] = [];
  let revision: string | undefined;
  if (typeof flags !== 'object' || flags === null) return { stages, outside };
  for (const [name, value] of Object.entries(flags).sort(([a], [b]) => (a < b ? -1 : 1))) {
    if (name === REVISION_FLAG) {
      const given = (value as { variants?: { revision?: unknown } } | null)?.variants?.revision;
      if (typeof given === 'string' && isRevision(given) && same(value, revisionFlag(given))) revision = given;
      else outside.push(name);
      continue;
    }
    const stage = stageOf(name, value);
    if (stage) stages[name] = stage;
    else outside.push(name);
  }
  return { stages, ...(revision !== undefined && { revision }), outside };
}
