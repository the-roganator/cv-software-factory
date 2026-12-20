/**
 * Code scanning: SARIF in, analyses and alerts out, as GitHub keeps them for a repository and answers for them.
 *
 * An upload, by the runner's `upload-sarif` (`RunnerGitHub.uploadSarif`) or by the REST API, is an analysis for each run
 * in the file, in that run's configuration: its ref, its analysis key, its tool and its category (the upload's, or the
 * run's `automationDetails.id` up to its last slash, so `vulnerabilities/01/` is `vulnerabilities/01`). An alert is
 * one tool's rule at one fingerprint (the result's `primaryLocationLineHash`), whichever configuration reports it, as
 * GitHub's is: it has an instance in each configuration that has reported it, open while that configuration's latest
 * analysis has the result and fixed once a later one lacks it. So a result that moves from one category to another
 * keeps its alert, which sarif.ts counts on. On the default branch the alert is fixed when every instance there is,
 * and open again, with the same number, when one sees the result again; a dismissed alert stays dismissed until
 * someone reopens it.
 *
 * Each analysis keeps its results, so deleting one works the alerts out again from what is left: only the latest of a
 * configuration may be deleted, the last of one only when asked to confirm, and an alert with no instance left is
 * gone. The harness's reset deletes every analysis so, until the list answers 404.
 *
 * Code scanning is read and written with `security_events`, which no anonymous caller has, even of a public repository.
 * Time is the simulation clock's alone.
 */
import { createHash } from 'node:crypto';
import { gunzipSync } from 'node:zlib';
import type { FakeGitHub } from './github.ts';
import { bodyOf, type Call, conditional, iso, json, paged, pagedAs, Refusal, type Route } from './http.ts';
import * as shapes from './shapes.ts';
import type { Alert, AlertInstance, Analysis, Repository, SarifUpload } from './state.ts';

/** What code scanning takes of one file, as GitHub's limits are: 20 runs, each keeping its 5,000 most severe results. */
const LIMITS = { runs: 20, results: 5_000, gzipBytes: 10 * 1024 * 1024 };

/** The reasons GitHub takes for dismissing an alert. */
const REASONS = ['false positive', "won't fix", 'used in tests'];

/** The analysis key of an upload that names none: the REST API's, and the runner's until it passes a job's. */
const UPLOAD_KEY = '.github/workflows/upload';

const SHA = /^[0-9a-f]{40}$/;
const REF = /^refs\/(heads|tags|pull)\/.+/;

type Rule = Alert['rule'];
type Tool = Alert['tool'];
type Location = AlertInstance['location'];

/** A result as an analysis keeps it, by its alert's key. */
interface Result {
  message: string;
  location: Location;
  rule: Rule;
  tool: Tool;
  /** The rule's `security-severity`, for keeping the most severe when a run has too many. */
  score: number;
}

/** A run of a file, read: its tool, its category, its results by alert key, and how many rules it declares. */
interface Read {
  tool: Tool;
  category: string;
  results: Map<string, Result>;
  rules: number;
}

/** Where an analysis belongs: an analysis is one of a set, the analyses of one ref, key, tool and category. */
interface Configuration {
  ref: string;
  analysisKey: string;
  tool: string;
  category: string;
}

/** What an instance carries besides GitHub's fields: the analysis that last reported it, and when it was fixed. */
interface Seen {
  at: number;
  fixedAt: number | null;
}

type Upload = {
  commitSha: string;
  ref: string;
  sarif: unknown;
  category?: string | undefined;
  analysisKey?: string | undefined;
  checkoutUri?: string | undefined;
};

const same = (a: Configuration, b: Configuration) =>
  a.ref === b.ref && a.analysisKey === b.analysisKey && a.tool === b.tool && a.category === b.category;

const configurationOf = (a: Analysis): Configuration => ({
  ref: a.ref,
  analysisKey: a.analysisKey,
  tool: a.tool.name,
  category: a.category,
});

/** An alert's instances are told apart by their configuration; the tool is the alert's own. */
const placeOf = (c: Configuration) => JSON.stringify([c.ref, c.analysisKey, c.category]);

/** A branch as the API's `ref` takes it: `main` is `refs/heads/main`. */
const fullRef = (ref: string) => (ref.startsWith('refs/') ? ref : `refs/heads/${ref}`);

/** A run's category from its `automationDetails.id`: the id up to its last slash, or the whole id when it has none. */
export function categoryOf(id: unknown): string {
  if (typeof id !== 'string' || id === '') return '';
  const cut = id.lastIndexOf('/');
  return cut < 0 ? id : id.slice(0, cut);
}

/** Code scanning's level for a CVSS score, as it rates a rule's `security-severity`. */
export function securityLevel(score: number): Rule['security_severity_level'] {
  if (!(score > 0)) return null;
  if (score >= 9) return 'critical';
  if (score >= 7) return 'high';
  if (score >= 4) return 'medium';
  return 'low';
}

const record = (value: unknown): Record<string, unknown> =>
  value && typeof value === 'object' && !Array.isArray(value) ? (value as Record<string, unknown>) : {};
const text = (value: unknown): string | undefined => (typeof value === 'string' ? value : undefined);
const whole = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) ? value : undefined;

/** What `Scanning` keeps of its own, as plain data (`Scanning.snapshot`). */
export interface ScanningState {
  results: [number, Map<string, Result>][];
  numbers: [string, number][];
  seen: [AlertInstance, Seen][];
}

export class Scanning {
  readonly #gh: FakeGitHub;
  /** Each analysis's results, by its id. */
  readonly #results = new Map<number, Map<string, Result>>();
  readonly #seen = new WeakMap<AlertInstance, Seen>();
  /** The last alert number given in each repository: GitHub never gives one again, even once its alert is gone. */
  readonly #numbers = new WeakMap<Repository, number>();

  constructor(gh: FakeGitHub) {
    this.#gh = gh;
  }

  /**
   * What this part keeps of its own, as plain data: each analysis's results, each alert number given by repository,
   * and when each instance was last seen, by the instance itself, which the repositories' alerts hold: one object graph
   * with them, so that putting both back keeps each instance's own.
   */
  snapshot(): ScanningState {
    const numbers: [string, number][] = [];
    const seen: [AlertInstance, Seen][] = [];
    for (const repo of this.#gh.repos.values()) {
      const number = this.#numbers.get(repo);
      if (number !== undefined) numbers.push([repo.fullName, number]);
      for (const alert of repo.alerts)
        for (const instance of alert.instances.values()) {
          const at = this.#seen.get(instance);
          if (at) seen.push([instance, at]);
        }
    }
    return { results: [...this.#results], numbers, seen };
  }

  /** Puts back what `snapshot` gave, once the repositories it names are back, from the same object graph. */
  restore(state: ScanningState): void {
    for (const [id, results] of state.results) this.#results.set(id, results);
    for (const [name, number] of state.numbers) this.#numbers.set(this.#gh.repo(name), number);
    for (const [instance, at] of state.seen) this.#seen.set(instance, at);
  }

  /**
   * An upload as `upload-sarif` makes it: its analyses, and the alerts they open and fix. Returns the upload's id; a
   * file code scanning cannot process is refused, with GitHub's reasons, as the action fails on one.
   */
  upload(repo: Repository, upload: Upload): string {
    const done = this.#ingest(repo, { ...upload, ref: fullRef(upload.ref) });
    if (done.processingStatus === 'failed')
      throw new Refusal(422, `Code Scanning could not process the submitted SARIF file: ${done.errors?.join('; ')}`);
    return done.id;
  }

  // ─── Uploads ───────────────────────────────────────────────────────────────────────────────────────────────────

  #ingest(repo: Repository, upload: Upload): SarifUpload {
    const id = `00000000-0000-4000-8000-${String(this.#gh.nextId()).padStart(12, '0')}`;
    const { runs, errors } = read(upload.sarif, upload.category, upload.checkoutUri);
    const done: SarifUpload = { id, processingStatus: 'complete', analyses: [], errors: null };
    repo.sarifs.set(id, done);
    if (errors.length) {
      done.processingStatus = 'failed';
      done.errors = errors;
      return done;
    }
    const now = this.#gh.now();
    const touched: Configuration[] = [];
    for (const run of runs) {
      const analysisId = this.#gh.nextId();
      const analysis: Analysis = {
        id: analysisId,
        ref: upload.ref,
        commitSha: upload.commitSha,
        analysisKey: upload.analysisKey ?? UPLOAD_KEY,
        category: run.category,
        environment: '{}',
        tool: run.tool,
        createdAt: now,
        resultsCount: run.results.size,
        rulesCount: run.rules,
        sarifId: id,
        deletable: true,
        error: '',
        warning: '',
        url: `${shapes.API}/repos/${repo.fullName}/code-scanning/analyses/${analysisId}`,
      };
      repo.analyses.push(analysis);
      this.#results.set(analysisId, run.results);
      done.analyses.push(analysisId);
      touched.push(configurationOf(analysis));
    }
    this.#settle(repo, touched);
    return done;
  }

  /**
   * Works out again every alert of the configurations given from their analyses, in the order they were made: an
   * alert for a result none has had, each instance from the latest analysis that reported it, open if that is the
   * latest of its set and fixed by the one after it otherwise; then each alert's state on the default branch, and
   * which analyses may be deleted.
   */
  #settle(repo: Repository, configurations: Configuration[]): void {
    const byKey = new Map(repo.alerts.map((alert) => [alert.key, alert]));
    const touched = new Set<Alert>();
    for (const configuration of configurations) {
      const set = repo.analyses.filter((a) => same(configurationOf(a), configuration)).sort((a, b) => a.id - b.id);
      const last = new Map<string, number>();
      set.forEach((analysis, at) => {
        for (const key of this.#results.get(analysis.id)?.keys() ?? []) last.set(key, at);
      });
      const place = placeOf(configuration);
      for (const [key, at] of last) {
        if (byKey.has(key)) continue;
        const result = this.#results.get((set[at] as Analysis).id)?.get(key) as Result;
        const number = (this.#numbers.get(repo) ?? repo.alerts.reduce((n, a) => Math.max(n, a.number), 0)) + 1;
        this.#numbers.set(repo, number);
        const alert: Alert = {
          number,
          key,
          rule: result.rule,
          tool: result.tool,
          state: 'open',
          createdAt: this.#gh.now(),
          updatedAt: this.#gh.now(),
          fixedAt: null,
          dismissedAt: null,
          dismissedBy: null,
          dismissedReason: null,
          dismissedComment: null,
          instances: new Map(),
        };
        repo.alerts.push(alert);
        byKey.set(key, alert);
      }
      for (const alert of byKey.values()) {
        if (alert.tool.name !== configuration.tool) continue;
        const at = last.get(alert.key);
        if (at === undefined) {
          if (alert.instances.delete(place)) touched.add(alert);
          continue;
        }
        const seen = set[at] as Analysis;
        const fixer = set[at + 1];
        const result = this.#results.get(seen.id)?.get(alert.key) as Result;
        const instance: AlertInstance = {
          ref: configuration.ref,
          analysisKey: configuration.analysisKey,
          category: configuration.category,
          environment: seen.environment,
          state: fixer ? 'fixed' : 'open',
          commitSha: (fixer ?? seen).commitSha,
          message: result.message,
          location: result.location,
          classifications: [],
        };
        if (seen.id >= this.#latest(alert)) {
          alert.rule = result.rule;
          alert.tool = result.tool;
        }
        alert.instances.set(place, instance);
        this.#seen.set(instance, { at: seen.id, fixedAt: fixer?.createdAt ?? null });
        touched.add(alert);
      }
    }
    const main = this.#defaultRef(repo);
    for (const alert of touched) {
      if (alert.instances.size === 0) {
        repo.alerts.splice(repo.alerts.indexOf(alert), 1);
        continue;
      }
      if (alert.state === 'dismissed') continue;
      const onMain = [...alert.instances.values()].filter((i) => i.ref === main);
      if (!onMain.length) continue;
      const open = onMain.some((i) => i.state === 'open');
      if (open && alert.state === 'fixed') {
        alert.state = 'open';
        alert.fixedAt = null;
        alert.updatedAt = this.#gh.now();
      } else if (!open && alert.state === 'open') {
        alert.state = 'fixed';
        alert.fixedAt = this.#fixedAt(onMain);
        alert.updatedAt = this.#gh.now();
      }
    }
    const latest = new Map<string, Analysis>();
    for (const analysis of repo.analyses) {
      const key = JSON.stringify(configurationOf(analysis));
      const was = latest.get(key);
      if (!was || analysis.id > was.id) latest.set(key, analysis);
    }
    const deletable = new Set(latest.values());
    for (const analysis of repo.analyses) analysis.deletable = deletable.has(analysis);
  }

  /** The analysis that last reported any of an alert's instances. */
  #latest(alert: Alert): number {
    return Math.max(0, ...[...alert.instances.values()].map((i) => this.#seen.get(i)?.at ?? 0));
  }

  /** When the last of these instances was fixed. */
  #fixedAt(instances: AlertInstance[]): number {
    return Math.max(...instances.map((i) => this.#seen.get(i)?.fixedAt ?? this.#gh.now()));
  }

  #defaultRef(repo: Repository): string {
    return `refs/heads/${repo.defaultBranch}`;
  }

  // ─── Answers ───────────────────────────────────────────────────────────────────────────────────────────────────

  /** An alert's state on a ref: the alert's own on the default branch; elsewhere, that ref's instances'. */
  #stateOn(repo: Repository, alert: Alert, ref: string): Alert['state'] {
    if (ref === this.#defaultRef(repo) || alert.state === 'dismissed') return alert.state;
    return [...alert.instances.values()].some((i) => i.ref === ref && i.state === 'open') ? 'open' : 'fixed';
  }

  #instance(alert: Alert, i: AlertInstance) {
    return {
      ref: i.ref,
      analysis_key: i.analysisKey,
      environment: i.environment,
      category: i.category,
      state: i.state === 'open' && alert.state === 'dismissed' ? 'dismissed' : i.state,
      commit_sha: i.commitSha,
      message: { text: i.message },
      location: i.location,
      classifications: i.classifications,
    };
  }

  #alert(repo: Repository, alert: Alert, ref: string, full = false) {
    const all = [...alert.instances.values()];
    const on = all.filter((i) => i.ref === ref);
    const recent = (on.length ? on : all).reduce<AlertInstance | undefined>(
      (best, i) => (!best || (this.#seen.get(i)?.at ?? 0) > (this.#seen.get(best)?.at ?? 0) ? i : best),
      undefined,
    );
    const state = this.#stateOn(repo, alert, ref);
    const fixedAt =
      state !== 'fixed' ? null : ref === this.#defaultRef(repo) ? alert.fixedAt : this.#fixedAt(on.length ? on : all);
    const url = `${shapes.API}/repos/${repo.fullName}/code-scanning/alerts/${alert.number}`;
    const { full_description, help, ...rule } = alert.rule;
    return {
      number: alert.number,
      created_at: iso(alert.createdAt),
      updated_at: iso(alert.updatedAt),
      url,
      html_url: `${shapes.WEB}/${repo.fullName}/security/code-scanning/${alert.number}`,
      instances_url: `${url}/instances`,
      state,
      fixed_at: fixedAt === null ? null : iso(fixedAt),
      dismissed_by: shapes.user(alert.dismissedBy),
      dismissed_at: alert.dismissedAt === null ? null : iso(alert.dismissedAt),
      dismissed_reason: alert.dismissedReason,
      dismissed_comment: alert.dismissedComment,
      rule: full ? { ...rule, full_description: full_description ?? '', help: help ?? null } : rule,
      tool: alert.tool,
      most_recent_instance: recent ? this.#instance(alert, recent) : null,
    };
  }

  #analysis(a: Analysis) {
    return {
      ref: a.ref,
      commit_sha: a.commitSha,
      analysis_key: a.analysisKey,
      environment: a.environment,
      error: a.error,
      category: a.category,
      created_at: iso(a.createdAt),
      results_count: a.resultsCount,
      rules_count: a.rulesCount,
      id: a.id,
      url: a.url,
      sarif_id: a.sarifId,
      tool: a.tool,
      deletable: a.deletable,
      warning: a.warning,
    };
  }

  // ─── Routes ────────────────────────────────────────────────────────────────────────────────────────────────────

  routes(): Route[] {
    const gh = this.#gh;
    /** The repository, once the caller may read or write its code scanning. */
    const scanned = (call: Call, need: 'read' | 'write') => {
      const repo = gh.repo(call.repo as string);
      if (call.caller.kind === 'anonymous' && !repo.private) throw new Refusal(401, 'Requires authentication');
      gh.demand(call.caller, repo, 'security_events', need);
      return repo;
    };
    const alertOf = (repo: Repository, call: Call) => {
      const number = Number(call.params.alert_number);
      const alert = repo.alerts.find((a) => a.number === number);
      if (!alert) throw new Refusal(404, `No alert found for alert number ${call.params.alert_number}`);
      return alert;
    };
    const analysisOf = (repo: Repository, call: Call) => {
      const id = Number(call.params.analysis_id);
      const analysis = repo.analyses.find((a) => a.id === id);
      if (!analysis) throw new Refusal(404, 'Not Found');
      return analysis;
    };
    const direction = (call: Call) => (call.query.get('direction') === 'asc' ? 1 : -1);

    return [
      {
        method: 'POST',
        path: '/repos/{owner}/{repo}/code-scanning/sarifs',
        about: 'uploads a SARIF file: gzipped, Base64, processed at once',
        handler: (call) => {
          const repo = scanned(call, 'write');
          const body = bodyOf(call);
          const commitSha = text(body.commit_sha) ?? '';
          const ref = text(body.ref) ?? '';
          const sarif = text(body.sarif);
          if (!SHA.test(commitSha))
            throw new Refusal(422, 'Invalid request.\n\n"commit_sha" is not a full commit SHA.');
          if (!REF.test(ref)) throw new Refusal(422, `Invalid request.\n\n"${ref}" is not a valid ref.`);
          if (sarif === undefined) throw new Refusal(422, 'Invalid request.\n\n"sarif" wasn\'t supplied.');
          const gzipped = Buffer.from(sarif, 'base64');
          if (gzipped.length > LIMITS.gzipBytes) throw new Refusal(413, 'Request Entity Too Large');
          let file: unknown;
          try {
            file = JSON.parse(gunzipSync(gzipped).toString('utf-8'));
          } catch {
            throw new Refusal(400, 'Invalid request.\n\n"sarif" is not gzip-compressed, Base64-encoded JSON.');
          }
          const done = this.#ingest(repo, {
            commitSha,
            ref,
            sarif: file,
            checkoutUri: text(body.checkout_uri),
          });
          return json(
            { id: done.id, url: `${shapes.API}/repos/${repo.fullName}/code-scanning/sarifs/${done.id}` },
            202,
          );
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/code-scanning/sarifs/{sarif_id}',
        about: "an upload's processing: complete, or failed with its errors",
        handler: (call) => {
          const repo = scanned(call, 'read');
          const done = repo.sarifs.get(call.params.sarif_id as string);
          if (!done) throw new Refusal(404, 'Not Found');
          return conditional(call, {
            processing_status: done.processingStatus,
            analyses_url:
              done.processingStatus === 'complete'
                ? `${shapes.API}/repos/${repo.fullName}/code-scanning/analyses?sarif_id=${done.id}`
                : null,
            errors: done.errors,
          });
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/code-scanning/analyses',
        about: 'analyses, newest first, by ref, tool and upload; 404 when the repository has none',
        handler: (call) => {
          const repo = scanned(call, 'read');
          if (!repo.analyses.length) throw new Refusal(404, 'no analysis found');
          const ref = call.query.get('ref');
          const tool = call.query.get('tool_name');
          const sarifId = call.query.get('sarif_id');
          const order = direction(call);
          const listed = repo.analyses
            .filter(
              (a) =>
                (!ref || a.ref === fullRef(ref)) &&
                (!tool || a.tool.name === tool) &&
                (!sarifId || a.sarifId === sarifId),
            )
            .sort((a, b) => order * (a.createdAt - b.createdAt || a.id - b.id));
          return paged(
            call,
            listed.map((a) => this.#analysis(a)),
          );
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/code-scanning/analyses/{analysis_id}',
        about: 'an analysis',
        handler: (call) => {
          const repo = scanned(call, 'read');
          return conditional(call, this.#analysis(analysisOf(repo, call)));
        },
      },
      {
        method: 'DELETE',
        path: '/repos/{owner}/{repo}/code-scanning/analyses/{analysis_id}',
        about: 'deletes the latest analysis of its set, the last of one only with confirm_delete',
        handler: (call) => {
          const repo = scanned(call, 'write');
          const analysis = analysisOf(repo, call);
          const configuration = configurationOf(analysis);
          const set = repo.analyses.filter((a) => same(configurationOf(a), configuration)).sort((a, b) => a.id - b.id);
          if (set.at(-1) !== analysis) throw new Refusal(400, 'Analysis specified is not deletable.');
          const confirmed = call.query.has('confirm_delete') && call.query.get('confirm_delete') !== 'false';
          if (set.length === 1 && !confirmed)
            throw new Refusal(
              400,
              'Analysis is last of its type and deletion may cause loss of data. Use confirm_delete parameter to delete.',
            );
          repo.analyses.splice(repo.analyses.indexOf(analysis), 1);
          this.#results.delete(analysis.id);
          this.#settle(repo, [configuration]);
          const next = set.at(-2);
          return json({
            next_analysis_url: next && set.length > 2 ? next.url : null,
            confirm_delete_url: next ? `${next.url}?confirm_delete` : null,
          });
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/code-scanning/alerts',
        about: 'alerts on a ref (the default branch unless named), by tool, state and severity, as a list',
        handler: (call) => {
          const repo = scanned(call, 'read');
          const ref = fullRef(call.query.get('ref') ?? this.#defaultRef(repo));
          const tool = call.query.get('tool_name');
          const state = call.query.get('state');
          const severity = call.query.get('severity');
          if (state && !['open', 'closed', 'dismissed', 'fixed'].includes(state))
            throw new Refusal(422, `Invalid request.\n\n"${state}" is not a valid state.`);
          const updated = call.query.get('sort') === 'updated';
          const order = direction(call);
          const listed = repo.alerts
            .filter((alert) => {
              if (![...alert.instances.values()].some((i) => i.ref === ref)) return false;
              if (tool && alert.tool.name !== tool) return false;
              if (severity && alert.rule.security_severity_level !== severity && alert.rule.severity !== severity)
                return false;
              const now = this.#stateOn(repo, alert, ref);
              return !state || (state === 'closed' ? now !== 'open' : now === state);
            })
            .sort(
              (a, b) =>
                order * ((updated ? a.updatedAt - b.updatedAt : a.createdAt - b.createdAt) || a.number - b.number),
            );
          return pagedAs(call, listed, (alert) => this.#alert(repo, alert, ref));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/code-scanning/alerts/{alert_number}',
        about: 'an alert, on the default branch',
        handler: (call) => {
          const repo = scanned(call, 'read');
          return conditional(call, this.#alert(repo, alertOf(repo, call), this.#defaultRef(repo), true));
        },
      },
      {
        method: 'PATCH',
        path: '/repos/{owner}/{repo}/code-scanning/alerts/{alert_number}',
        about: 'dismisses an alert, with a reason, or reopens one',
        handler: (call) => {
          const repo = scanned(call, 'write');
          const alert = alertOf(repo, call);
          const body = bodyOf(call);
          const now = gh.now();
          if (body.state === 'dismissed') {
            const reason = body.dismissed_reason;
            if (typeof reason !== 'string')
              throw new Refusal(422, 'Invalid request.\n\n"dismissed_reason" wasn\'t supplied.');
            if (!REASONS.includes(reason))
              throw new Refusal(
                422,
                `Invalid request.\n\n"${reason}" is not a dismissed_reason: one of ${REASONS.map((r) => `"${r}"`).join(', ')}.`,
              );
            const comment = body.dismissed_comment;
            if (comment !== undefined && comment !== null && typeof comment !== 'string')
              throw new Refusal(422, 'Invalid request.\n\n"dismissed_comment" is not a string.');
            if (typeof comment === 'string' && comment.length > 280)
              throw new Refusal(422, 'Invalid request.\n\n"dismissed_comment" is longer than 280 characters.');
            alert.state = 'dismissed';
            alert.dismissedAt = now;
            alert.dismissedBy = gh.actorOf(call.caller);
            alert.dismissedReason = reason;
            alert.dismissedComment = typeof comment === 'string' ? comment : null;
            alert.updatedAt = now;
          } else if (body.state === 'open') {
            if (alert.state === 'dismissed') {
              // Reopened, it is what its instances on the default branch say: fixed if each there is.
              const onMain = [...alert.instances.values()].filter((i) => i.ref === this.#defaultRef(repo));
              const fixed = onMain.length > 0 && onMain.every((i) => i.state === 'fixed');
              alert.state = fixed ? 'fixed' : 'open';
              alert.fixedAt = fixed ? this.#fixedAt(onMain) : null;
              alert.dismissedAt = null;
              alert.dismissedBy = null;
              alert.dismissedReason = null;
              alert.dismissedComment = null;
              alert.updatedAt = now;
            }
          } else throw new Refusal(422, 'Invalid request.\n\n"state" must be "open" or "dismissed".');
          return json(this.#alert(repo, alert, this.#defaultRef(repo), true));
        },
      },
      {
        method: 'GET',
        path: '/repos/{owner}/{repo}/code-scanning/alerts/{alert_number}/instances',
        about: "an alert's instances, on every ref or the one named",
        handler: (call) => {
          const repo = scanned(call, 'read');
          const alert = alertOf(repo, call);
          const ref = call.query.get('ref');
          const listed = [...alert.instances.values()].filter((i) => !ref || i.ref === fullRef(ref));
          return paged(
            call,
            listed.map((i) => this.#instance(alert, i)),
          );
        },
      },
    ];
  }
}

/**
 * A SARIF file's runs as code scanning reads them, or why it cannot: the file's shape, more than 20 runs, two runs of
 * one tool in one category. A run over 5,000 results keeps its most severe, as GitHub's does, and drops the rest.
 */
function read(
  sarif: unknown,
  category: string | undefined,
  checkoutUri: string | undefined,
): { runs: Read[]; errors: string[] } {
  const runs = record(sarif).runs;
  if (!Array.isArray(runs)) return { runs: [], errors: ['instance requires property "runs"'] };
  if (runs.length > LIMITS.runs)
    return {
      runs: [],
      errors: [`rejecting SARIF, as there are more runs than allowed (${runs.length} > ${LIMITS.runs})`],
    };
  const errors: string[] = [];
  const out: Read[] = [];
  runs.forEach((raw, at) => {
    const run = record(raw);
    const driver = record(record(run.tool).driver);
    const name = text(driver.name);
    if (!name) {
      errors.push(`instance.runs[${at}].tool.driver requires property "name"`);
      return;
    }
    const tool: Tool = { name, version: text(driver.version) ?? null, guid: null };
    const rules = Array.isArray(driver.rules) ? driver.rules.map(record) : [];
    const cat = category ?? categoryOf(record(run.automationDetails).id);
    if (out.some((r) => r.tool.name === name && r.category === cat)) {
      errors.push(`rejecting SARIF, as it has more than one run of ${name} in category "${cat}"`);
      return;
    }
    const found: [string, Result][] = [];
    const results = Array.isArray(run.results) ? run.results.map(record) : [];
    results.forEach((result, index) => {
      const ruleIndex = whole(result.ruleIndex) ?? whole(record(result.rule).index);
      const id = text(result.ruleId) ?? text(record(result.rule).id) ?? text(rules[ruleIndex ?? -1]?.id);
      if (!id) {
        errors.push(`instance.runs[${at}].results[${index}] names no rule`);
        return;
      }
      const ruleOf = rules.find((r) => r.id === id) ?? rules[ruleIndex ?? -1] ?? {};
      const properties = record(ruleOf.properties);
      const score = Number(properties['security-severity'] ?? Number.NaN);
      const levels = ['none', 'note', 'warning', 'error'] as const;
      const level = text(record(ruleOf.defaultConfiguration).level) ?? text(result.level) ?? 'warning';
      const rule: Rule = {
        id,
        severity: levels.find((l) => l === level) ?? 'warning',
        security_severity_level: securityLevel(score),
        description: text(record(ruleOf.shortDescription).text) ?? id,
        name: text(ruleOf.name) ?? id,
        tags: Array.isArray(properties.tags) ? properties.tags.filter((t): t is string => typeof t === 'string') : [],
        full_description: text(record(ruleOf.fullDescription).text) ?? '',
        help: text(record(ruleOf.help).text) ?? null,
      };
      const physical = record(record((Array.isArray(result.locations) ? result.locations : [])[0]).physicalLocation);
      const region = record(physical.region);
      let path = (text(record(physical.artifactLocation).uri) ?? '').replace(/^file:\/\//, '');
      if (checkoutUri) {
        const base = checkoutUri.replace(/^file:\/\//, '').replace(/\/$/, '');
        if (path.startsWith(`${base}/`)) path = path.slice(base.length + 1);
      }
      const startLine = whole(region.startLine) ?? 1;
      const startColumn = whole(region.startColumn) ?? 1;
      const location: Location = {
        path,
        start_line: startLine,
        end_line: whole(region.endLine) ?? startLine,
        start_column: startColumn,
        end_column: whole(region.endColumn) ?? startColumn,
      };
      const message = text(record(result.message).text) ?? '';
      const fingerprint =
        text(record(result.partialFingerprints).primaryLocationLineHash) ??
        createHash('sha256')
          .update(JSON.stringify([path, startLine, message]))
          .digest('hex');
      found.push([
        JSON.stringify([name, id, fingerprint]),
        { message, location, rule, tool, score: Number.isNaN(score) ? 0 : score },
      ]);
    });
    // The most severe first, keeping the file's order among equals, when there are more than code scanning keeps.
    const kept =
      found.length > LIMITS.results
        ? [...found].sort((a, b) => b[1].score - a[1].score).slice(0, LIMITS.results)
        : found;
    out.push({ tool, category: cat, results: new Map(kept), rules: rules.length });
  });
  return { runs: errors.length ? [] : out, errors };
}
