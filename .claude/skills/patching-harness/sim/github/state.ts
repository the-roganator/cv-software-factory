/**
 * What the fake GitHub holds of each repository besides its git objects: issues and pull requests (one numbering, as
 * GitHub's), their comments, reviews, review threads, labels and events, check runs and suites, commit statuses, the
 * merge queue, Actions' workflows, runs, jobs and artifacts, code scanning's analyses and alerts, rulesets, secrets,
 * variables and environments.
 *
 * These are plain records, kept in memory. What GitHub answers is made from them and from git (`shapes.ts`); what
 * changes them is a method of the part that owns it, so each change says what happened as GitHub's events would.
 */
import type { ArtifactFile } from '../ports.ts';
import type { GitRepo } from './git.ts';
import type { Account } from './tokens.ts';

export interface Label {
  id: number;
  nodeId: string;
  name: string;
  color: string;
  description: string | null;
}

export interface PullData {
  head: { ref: string; sha: string; repo: string | null };
  base: { ref: string; sha: string };
  draft: boolean;
  mergedAt: number | null;
  mergedBy: Account | null;
  mergeCommitSha: string | null;
  /** The commit `refs/pull/N/merge` names, or null while the head conflicts with the base. */
  mergeSha: string | null;
  maintainerCanModify: boolean;
  requestedReviewers: Account[];
}

export interface Issue {
  number: number;
  id: number;
  nodeId: string;
  title: string;
  body: string | null;
  state: 'open' | 'closed';
  stateReason: 'completed' | 'not_planned' | 'reopened' | null;
  user: Account;
  labels: string[];
  assignees: Account[];
  createdAt: number;
  updatedAt: number;
  closedAt: number | null;
  closedBy: Account | null;
  locked: boolean;
  /** Set for a pull request. */
  pull: PullData | undefined;
}

export interface Comment {
  id: number;
  nodeId: string;
  issue: number;
  user: Account;
  body: string;
  createdAt: number;
  updatedAt: number;
}

/** An event of an issue's or pull request's, as `/issues/{n}/events` and the timeline list it. */
export interface IssueEvent {
  id: number;
  nodeId: string;
  issue: number;
  event: string;
  actor: Account | null;
  createdAt: number;
  commitId?: string | null;
  label?: { name: string; color: string };
  dismissedReview?: { state: string; review_id: number; dismissal_message: string | null };
  /** The merge queue's events: the reason it took the pull request out, and the commit it was queued on. */
  reason?: string;
  beforeCommit?: string | null;
  /** A force push's commits. */
  beforeSha?: string;
  afterSha?: string;
  rename?: { from: string; to: string };
  requestedReviewer?: Account;
}

export interface Review {
  id: number;
  nodeId: string;
  pull: number;
  user: Account;
  state: 'APPROVED' | 'CHANGES_REQUESTED' | 'COMMENTED' | 'DISMISSED' | 'PENDING';
  body: string;
  commitId: string;
  submittedAt: number;
}

export interface ReviewComment {
  id: number;
  nodeId: string;
  pull: number;
  reviewId: number;
  thread: string;
  path: string;
  line: number | null;
  originalLine: number | null;
  side: 'LEFT' | 'RIGHT';
  body: string;
  user: Account;
  commitId: string;
  createdAt: number;
  inReplyTo: number | null;
}

export interface Thread {
  /** Its node id, which GraphQL names it by. */
  id: string;
  pull: number;
  path: string;
  line: number | null;
  originalLine: number | null;
  isResolved: boolean;
  resolvedBy: Account | null;
}

export interface App {
  id: number;
  slug: string;
  name: string;
}

export interface Annotation {
  path: string;
  start_line: number;
  end_line: number;
  start_column?: number | null;
  end_column?: number | null;
  annotation_level: 'notice' | 'warning' | 'failure';
  message: string;
  title?: string | null;
  raw_details?: string | null;
}

export type CheckStatus = 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending';
export type CheckConclusion =
  'success' | 'failure' | 'neutral' | 'cancelled' | 'skipped' | 'timed_out' | 'action_required' | 'stale';

export interface CheckRun {
  id: number;
  nodeId: string;
  headSha: string;
  name: string;
  app: App;
  status: CheckStatus;
  conclusion: CheckConclusion | null;
  startedAt: number;
  completedAt: number | null;
  output: { title: string | null; summary: string | null; text: string | null; annotations: Annotation[] };
  detailsUrl: string | null;
  externalId: string | null;
  suiteId: number;
  /** The Actions job it reports, whose id it shares. */
  jobId?: number;
}

export interface CheckSuite {
  id: number;
  nodeId: string;
  headSha: string;
  headBranch: string | null;
  app: App;
  /** The workflow run it stands for, for GitHub Actions'. */
  runId?: number;
}

export interface Status {
  id: number;
  nodeId: string;
  sha: string;
  state: 'error' | 'failure' | 'pending' | 'success';
  context: string;
  description: string | null;
  targetUrl: string | null;
  creator: Account;
  createdAt: number;
  updatedAt: number;
}

export interface QueueEntry {
  id: string;
  pull: number;
  /** The pull request's head when it was queued, which the queue merges. */
  headSha: string;
  enqueuedAt: number;
  enqueuer: Account;
  /** The queue's commit for it, and the branch that names it, once built; and what it is built on. */
  sha: string | null;
  ref: string | null;
  baseSha: string | null;
  /** When its checks were asked for, from which the queue's timeout runs. */
  builtAt: number | null;
  state: 'QUEUED' | 'AWAITING_CHECKS' | 'MERGEABLE' | 'UNMERGEABLE' | 'LOCKED';
}

export interface Workflow {
  id: number;
  nodeId: string;
  name: string;
  path: string;
  state: 'active' | 'disabled_manually';
  createdAt: number;
}

export interface Run {
  id: number;
  nodeId: string;
  name: string;
  displayTitle: string;
  workflowId: number;
  path: string;
  runNumber: number;
  attempt: number;
  event: string;
  status: 'queued' | 'in_progress' | 'completed' | 'waiting' | 'requested' | 'pending' | 'action_required';
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | 'neutral' | 'timed_out' | 'action_required' | null;
  headSha: string;
  headBranch: string | null;
  actor: Account;
  triggeringActor: Account;
  createdAt: number;
  updatedAt: number;
  startedAt: number;
  suiteId: number;
  /** Pull requests whose head this run ran on, as `workflow_run.pull_requests` lists them. */
  pullNumbers: number[];
}

export interface Job {
  id: number;
  nodeId: string;
  runId: number;
  attempt: number;
  name: string;
  status: 'queued' | 'in_progress' | 'completed' | 'waiting';
  conclusion: 'success' | 'failure' | 'cancelled' | 'skipped' | null;
  startedAt: number;
  completedAt: number | null;
  steps: { name: string; status: string; conclusion: string | null; number: number }[];
  log: string;
  checkRunId: number;
}

export interface Artifact {
  id: number;
  nodeId: string;
  runId: number;
  name: string;
  files: ArtifactFile[];
  zip: Buffer;
  createdAt: number;
  expiresAt: number;
  digest: string;
}

export interface Analysis {
  id: number;
  ref: string;
  commitSha: string;
  analysisKey: string;
  category: string;
  environment: string;
  tool: { name: string; version: string | null; guid: string | null };
  createdAt: number;
  resultsCount: number;
  rulesCount: number;
  sarifId: string;
  deletable: boolean;
  error: string;
  warning: string;
  url: string;
}

export interface AlertInstance {
  ref: string;
  analysisKey: string;
  category: string;
  environment: string;
  state: 'open' | 'fixed' | 'dismissed';
  commitSha: string;
  message: string;
  location: { path: string; start_line: number; end_line: number; start_column: number; end_column: number };
  classifications: string[];
}

export interface Alert {
  number: number;
  /** What makes two results the same alert: the tool, the category, the rule and the location's fingerprint. */
  key: string;
  rule: {
    id: string;
    severity: 'none' | 'note' | 'warning' | 'error';
    security_severity_level: 'low' | 'medium' | 'high' | 'critical' | null;
    description: string;
    name: string;
    tags: string[];
    full_description?: string;
    help?: string | null;
  };
  tool: { name: string; version: string | null; guid: string | null };
  state: 'open' | 'dismissed' | 'fixed';
  createdAt: number;
  updatedAt: number;
  fixedAt: number | null;
  dismissedAt: number | null;
  dismissedBy: Account | null;
  dismissedReason: string | null;
  dismissedComment: string | null;
  /** Its instance in each configuration that has reported it (ref, analysis key and category), by that configuration. */
  instances: Map<string, AlertInstance>;
}

export interface SarifUpload {
  id: string;
  processingStatus: 'pending' | 'complete' | 'failed';
  analyses: number[];
  errors: string[] | null;
}

export interface RulesetRecord {
  id: number;
  name: string;
  target: 'branch' | 'tag' | 'push';
  enforcement: 'active' | 'evaluate' | 'disabled';
  conditions: { ref_name: { include: string[]; exclude: string[] } };
  bypass_actors: { actor_id: number | null; actor_type: string; bypass_mode: string }[];
  rules: { type: string; parameters?: Record<string, unknown> }[];
  createdAt: number;
  updatedAt: number;
}

/** A push's verdict, as the rulesets' record of pushes (rule suites) keeps it. */
export interface RuleSuite {
  id: number;
  actorId: number | null;
  actorName: string;
  beforeSha: string;
  afterSha: string;
  ref: string;
  pushedAt: number;
  result: 'pass' | 'fail' | 'bypass';
  evaluationResult: 'pass' | 'fail';
}

export interface Environment {
  id: number;
  name: string;
  secrets: Map<string, string>;
  variables: Map<string, string>;
  branchPolicies: { id: number; name: string; type: 'branch' | 'tag' }[];
  protectedBranches: boolean;
  customBranchPolicies: boolean;
  createdAt: number;
}

export interface Release {
  id: number;
  nodeId: string;
  tagName: string;
  targetCommitish: string;
  name: string | null;
  body: string | null;
  draft: boolean;
  prerelease: boolean;
  author: Account;
  createdAt: number;
  publishedAt: number | null;
}

/** A change of a branch or tag, as the repository's activity lists it. */
export interface Activity {
  id: number;
  ref: string;
  before: string;
  after: string;
  timestamp: number;
  type: 'push' | 'force_push' | 'branch_creation' | 'branch_deletion';
  actor: Account | null;
}

export interface Repository {
  fullName: string;
  owner: string;
  name: string;
  id: number;
  nodeId: string;
  private: boolean;
  defaultBranch: string;
  createdAt: number;
  git: GitRepo;
  /** Each ref as the fake last saw it, from which a push by another process is noticed. */
  seen: Map<string, string>;
  nextNumber: number;
  issues: Map<number, Issue>;
  comments: Comment[];
  events: IssueEvent[];
  reviews: Review[];
  reviewComments: ReviewComment[];
  threads: Map<string, Thread>;
  labels: Map<string, Label>;
  checkRuns: CheckRun[];
  checkSuites: CheckSuite[];
  statuses: Status[];
  queue: QueueEntry[];
  workflows: Map<string, Workflow>;
  runs: Run[];
  jobs: Job[];
  artifacts: Artifact[];
  analyses: Analysis[];
  alerts: Alert[];
  sarifs: Map<string, SarifUpload>;
  rulesets: RulesetRecord[];
  ruleSuites: RuleSuite[];
  secrets: Map<string, string>;
  variables: Map<string, { value: string; createdAt: number; updatedAt: number }>;
  environments: Map<string, Environment>;
  releases: Release[];
  activity: Activity[];
  /** The repository's settings that a script writes and reads back. */
  settings: Record<string, unknown>;
}
