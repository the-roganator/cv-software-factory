/**
 * The exceptions to the vulnerability scan (docs/COMPONENTS/SECURITY-SCANNING.md#exceptions): each a finding the scan
 * and the lockfile gate let stand, for one item of one repository, because it cannot reach us there, until its expiry.
 *
 * The daily scan and the lockfile gate read this file from this repository's `main` alone, whatever commit their caller
 * pins, so it imports nothing: a sparse checkout of it is all they need. An entry is in force from the day it reaches
 * `main` to its expiry, and only while that expiry is at most `MAX_DAYS` away: one that has passed, or is further off,
 * excepts nothing, and the scan names it to be removed. The scan dismisses the alert of each finding an entry in force
 * excepts (won't fix, its comment the reason and the expiry) and reopens any alert of its own categories dismissed with
 * none, so their state is this file's and nothing else's.
 *
 * `scripts/osv-scanner.ts <repository>` writes each repository's `osv-scanner.toml` from it, which Scorecard reads.
 */

export interface Exception {
  /** The repository the finding is in, `owner/name`, one of the factory's REPOSITORIES. */
  repository: string;
  /**
   * The item, as the repository's list names it (`inventory.ts <checkout>`): a lockfile's path, an image's reference, a
   * chart's Application. An image's digest is left out, so a refresh of the same tag keeps the exception; a new tag is
   * a new image, judged again.
   */
  item: string;
  /** The advisory: a CVE id, or GitHub's GHSA id. */
  advisory: string;
  /** The package the finding is in, as Trivy names it. */
  package: string;
  /** Why it cannot reach us in that item. */
  reason: string;
  /** The last day it is in force, `YYYY-MM-DD`, UTC: at most MAX_DAYS from the day the scan runs. */
  expires: string;
}

/** The furthest an expiry may be from the day the scan runs. */
export const MAX_DAYS = 90;

/** An advisory id the scan's results carry. */
export const ADVISORY = /^(CVE-\d{4}-\d{4,}|GHSA(-[23456789cfghjmpqrvwx]{4}){3})$/;

/**
 * The kernel advisories Trivy rates Critical in `linux-libc-dev`, the kernel's headers, in each repository's dev
 * container's base, none with a fix: one reason and one expiry, renewed here. An entry names the base's tag, so a move
 * of the base to another tag is another item, and they are written again with it.
 */
const KERNEL_HEADERS = {
  item: 'mcr.microsoft.com/devcontainers/base:3.0.14-resolute',
  package: 'linux-libc-dev',
  reason:
    "Kernel headers only: a container runs its host's kernel, never the one this package describes, so a kernel advisory cannot reach the dev container.",
  expires: '2027-02-26',
  repositories: ['the-roganator/cv-software-factory', 'the-roganator/cv-worlds-worst-website'],
  advisories: [
    'CVE-2026-99287',
    'CVE-2026-99306',
    'CVE-2026-99310',
    'CVE-2026-99343',
    'CVE-2026-99344',
    'CVE-2026-99355',
    'CVE-2026-99362',
    'CVE-2026-99366',
    'CVE-2026-99441',
    'CVE-2026-99460',
    'CVE-2026-99540',
    'CVE-2026-99590',
    'CVE-2026-99676',
    'CVE-2026-99852',
    'CVE-2026-99890',
    'CVE-2026-99896',
    'CVE-2026-100026',
    'CVE-2026-100100',
    'CVE-2026-138814',
    'CVE-2026-138816',
    'CVE-2026-139096',
    'CVE-2026-139103',
    'CVE-2026-139112',
    'CVE-2026-139113',
    'CVE-2026-139115',
    'CVE-2026-139150',
    'CVE-2026-139159',
    'CVE-2026-139316',
    'CVE-2026-139565',
    'CVE-2026-139590',
    'CVE-2026-139801',
    'CVE-2026-143099',
    'CVE-2026-143136',
    'CVE-2026-143137',
    'CVE-2026-143201',
    'CVE-2026-143205',
    'CVE-2026-143234',
    'CVE-2026-143253',
    'CVE-2026-143290',
    'CVE-2026-143346',
  ],
};

export const EXCEPTIONS: Exception[] = [
  ...KERNEL_HEADERS.repositories.flatMap((repository) =>
    KERNEL_HEADERS.advisories.map((advisory) => ({
      repository,
      item: KERNEL_HEADERS.item,
      advisory,
      package: KERNEL_HEADERS.package,
      reason: KERNEL_HEADERS.reason,
      expires: KERNEL_HEADERS.expires,
    })),
  ),
];

/**
 * A package or an image the scan lists no routine move for (apps/factory/src/vulnerabilities/routine.ts), and why: it
 * names one or the other. A finding's move of it is made as any other.
 */
export type Left = {
  /** The repository it is left alone in, `owner/name`, or `all` for both. */
  repository: string;
  /** Set, for a package, where only a move its manifest's range does not admit is left, and one within it is listed. */
  major?: true;
  /** Why the scan leaves it. */
  reason: string;
} & (
  | {
      /** The package, as its lockfile names it. */
      package: string;
      image?: never;
    }
  | {
      /** The image's repository, as its pin writes it, with neither tag nor digest (`ghcr.io/open-feature/flagd`). */
      image: string;
      package?: never;
    }
);

/**
 * The waits (docs/COMPONENTS/SECURITY-SCANNING.md#waits): how many days a release waits before a move lists at it,
 * by why the pin moves. One table, read for every kind of pin: a package, an image and its content, a chart, k3s, Node
 * and a tool differ only in the day the count starts from.
 */
export interface Waits {
  /** A fix that clears a Critical. */
  critical: number;
  /** A fix that clears a High, and no Critical. */
  high: number;
  /** Anything else: a fix that clears a Medium or a Low, and a routine update. */
  other: number;
  /**
   * A move across a major that clears no Critical. For a fix, the fixed release's own days; for a routine update,
   * the days the major's first release waits, and the move is then to its newest release that has waited `other`.
   */
  major: number;
  /**
   * How much less than its days a wait may be, in hours, where it counts from the scan's own first sight (an image's
   * tag and digest, a chart's version): for a daily scan that starts a little early. GitHub starts a scheduled run
   * minutes either side of its time, so content first seen at 06:05 has waited 23 hours 58 minutes at 06:03 the next
   * day, and without the slack would wait a second day.
   */
  slackHours: number;
}

/**
 * Every release is as likely to be malicious as any other, and nearly every one published from a stolen account was
 * pulled within hours, a few days at worst: seven days covers those, and the ones it misses lasted weeks or months,
 * which no wait answers. What differs is what waiting costs: a Critical left open costs the most, so its fix waits
 * least. The first releases of a major are the ones most often followed by a fix (postgres.js 4.0.0 lost LISTEN after
 * a failed reconnect, and 4.1.0 fixed it a week later), so a major waits longest. A wait costs no deadline: a
 * finding's counts from the day its fix is installable, which is after its wait.
 */
export const WAITS: Waits = { critical: 1, high: 3, other: 7, major: 14, slackHours: 2 };

/**
 * The days a move waits, from Trivy's own rating of each finding it clears (`CRITICAL`, `HIGH`…; none for a routine
 * update) and whether it crosses a major. Trivy's own, never the publisher's: a publisher's higher rating brings a
 * finding's deadline nearer and shortens no wait, or the party that ships a release could rate it into the shortest.
 */
export function waitDays(trivys: readonly string[], major: boolean, waits: Waits = WAITS): number {
  if (trivys.includes('CRITICAL')) return waits.critical;
  if (major) return waits.major;
  return trivys.includes('HIGH') ? waits.high : waits.other;
}

/**
 * What the scan lists no routine move for, and the waits its code read before `WAITS`. The app's scan runs the code
 * of the commit it pins on this file as `main` has it, so that older code still finds its numbers here, at the values
 * it always had; nothing at this commit reads them (policy/vulnerabilities.test.ts).
 */
export interface Routine {
  /** Read by the scan's code from before `WAITS` alone. */
  days: number;
  majorDays: number;
  settleDays: number;
  contentDays: number;
  slackHours: number;
  leave: Left[];
}

export const ROUTINE: Routine = {
  days: 3,
  majorDays: 7,
  settleDays: 14,
  contentDays: 1,
  slackHours: 2,
  leave: [
    {
      repository: 'all',
      package: '@types/node',
      major: true,
      reason: "Node's own types follow the Node mise.toml pins, which moves only when someone upgrades the toolchain.",
    },
    // Playwright's library and its browsers' image are one release: the image's move brings the library in the
    // lockfile (the pin step's `moveImage`), so the image's routine move is the one move.
    { repository: 'all', package: 'playwright', reason: "It moves with Playwright's image, which brings it." },
    { repository: 'all', package: 'playwright-core', reason: "It moves with Playwright's image, which brings it." },
    { repository: 'all', package: '@playwright/test', reason: "It moves with Playwright's image, which brings it." },
    {
      repository: 'all',
      image: 'ghcr.io/open-feature/flagd',
      reason:
        "The FeatureFlag kind's definition beside its Deployment is vendored at the version of OpenFeature's operator API flagd builds against, so a release that moves that moves the definition too, by hand, and Martin holds a bump until its release is two weeks old.",
    },
    {
      repository: 'all',
      package: '@anthropic-ai/claude-agent-sdk',
      reason:
        "The SDK is the agent loop every step runs in, and the tests replay cassettes: its bump merges only after a bench run on Claude, which is Martin's to start.",
    },
  ],
};

/** A package whose bump merges only after a bench run, and why. */
export interface Benched {
  /** The package, as its lockfile names it. */
  package: string;
  /** Why its bump waits for the bench. */
  reason: string;
}

/**
 * The packages a fix of which waits for Martin's bench run (`factory line bench`, docs/ON-THE-HOST.md#the-bench): the
 * scan lists such a fix as an issue for him, with its deadline, and the App opens no pull request for it. A fix that
 * clears a Critical does not wait: it is a move like any other. Its routine update is left alone (`ROUTINE.leave`).
 */
export const BENCHED: Benched[] = [
  {
    package: '@anthropic-ai/claude-agent-sdk',
    reason:
      'The SDK is the agent loop every step runs in, and the tests replay cassettes, so a change in it shows only on a live step.',
  },
];

/** A day, `YYYY-MM-DD`, as a count of days, or undefined for anything else. */
function day(text: string) {
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text)) return undefined;
  const at = Date.parse(`${text}T00:00:00Z`);
  return Number.isNaN(at) || new Date(at).toISOString().slice(0, 10) !== text ? undefined : at / 86_400_000;
}

/** Why an entry excepts nothing on the day given (an ISO date or a Date), or undefined while it is in force. */
export function lapsed(entry: Exception, today: Date | string = new Date()): string | undefined {
  const now = day(typeof today === 'string' ? today : today.toISOString().slice(0, 10));
  const expires = day(entry.expires);
  if (now === undefined) return `the day ${String(today)} cannot be read`;
  if (expires === undefined) return `its expiry ${entry.expires} is not a day written YYYY-MM-DD`;
  if (expires < now) return `it expired on ${entry.expires}`;
  if (expires - now > MAX_DAYS) return `its expiry ${entry.expires} is more than ${MAX_DAYS} days away`;
  return undefined;
}

/** An image's reference without its digest; anything else as it is. */
export function withoutDigest(item: string) {
  const at = item.indexOf('@sha256:');
  return at < 0 ? item : item.slice(0, at);
}

/** Whether an entry is for this finding: its repository, its item, its package and its advisory, each exactly. */
export function covers(
  entry: Exception,
  finding: { repository: string; item: string; package: string; advisory: string },
) {
  return (
    entry.repository === finding.repository &&
    withoutDigest(entry.item) === withoutDigest(finding.item) &&
    entry.package === finding.package &&
    entry.advisory === finding.advisory
  );
}

/** The entry in force that excepts a finding on the day given, if any. */
export function exceptionFor(
  entries: readonly Exception[],
  finding: { repository: string; item: string; package: string; advisory: string },
  today: Date | string = new Date(),
) {
  return entries.find((entry) => covers(entry, finding) && !lapsed(entry, today));
}

/** The comment an excepted finding's alert is dismissed with, within code scanning's 280 characters. */
export function dismissal(entry: Exception) {
  const text = `Excepted in policy/vulnerabilities.ts until ${entry.expires}: ${entry.reason}`;
  return text.length > 280 ? `${text.slice(0, 279)}…` : text;
}

/**
 * The longest ago, in hours, a scan of `main` may have been judged (`moves.json`'s `judged`) and still be judged by:
 * the scan runs each day, so a day and a half is one run missed. The review gate takes an older one for no judgement,
 * and a change that would pass by it as a move waits for the next scan (scripts/moves.ts); past it Martin is told
 * the scan has stopped (`PatchingScanStale`).
 */
export const SCAN_MAX_AGE_HOURS = 36;

/**
 * How far ahead of its reader's clock a scan's `judged` may be and still be read as now: two clocks' difference. One
 * further ahead would never grow old, so it is no judgement, to the review gate (scripts/moves.ts) and to the alert
 * that the scan has stopped (`patching-alerts.ts`).
 */
export const SCAN_CLOCK_SKEW_MS = 5 * 60_000;
