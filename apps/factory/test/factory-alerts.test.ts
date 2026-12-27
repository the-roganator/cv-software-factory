import { execFileSync } from 'node:child_process';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { parse, stringify } from 'yaml';
import { DEPLOY_STALLED } from '../../../policy/stuck.ts';
import { SCAN_MAX_AGE_HOURS } from '../../../policy/vulnerabilities.ts';
import {
  ADMIN_UNCOUNTED,
  ADMIN_UNCOUNTED_FOR,
  ADMIN_UNCOUNTED_WORDS,
  ARGO_CD_MINUTES,
  CRASH_RESTARTS,
  CRASH_WINDOW,
  deployStalledRule,
  factoryRules,
  flagRules,
  KEEP_FIRING,
  LEVELS,
  martinRules,
  PHONE_OFF,
  PHONE_OFF_RECORD,
  PUSHED_FRESH,
  phoneRecording,
  phoneRule,
  RULES_FILE,
  SCAN_STALE,
  SCAN_STALE_FOR,
  SENSE_STALE,
  STALE_TOLD_FOR,
  STALLED_WORDS,
  WORKERS,
} from '../src/alerts/rules.ts';
import { NO_CAP } from '../src/gateway/metrics.ts';
import { ADMIN_ACTIONS } from '../src/line/admin-actions.ts';
import type { DeployMoves } from '../src/line/holds.ts';
import { SENSE_MAX_AGE_HOURS } from '../src/line/patching-alerts.ts';
import { TARGETS } from '../src/probes/health.ts';
import {
  METRICS_FROM_THE_ADMIN_SERVICE,
  METRICS_FROM_THE_GATEWAY,
  METRICS_FROM_THE_LINE,
  METRICS_FROM_THE_PROBES,
} from '../src/provenance.ts';
import { manifests } from './deploy.ts';

/**
 * The alerts on the factory's health, releases and spend, run by Prometheus's own rule tester (`promtool test rules`,
 * held in mise.toml to the server's minor release) against the rules file as committed: each fires when its cause
 * holds, at its level, and not before, nor for another pod's series; the health alerts go on firing for a while after.
 */
interface Rule {
  alert?: string;
  record?: string;
  expr: string;
  for?: string;
  keep_firing_for?: string;
  labels: Record<string, string>;
  annotations: Record<string, string>;
}

/** The rules file's groups of alerts, as committed. */
const everyGroup = () => {
  const values = parse(readFileSync(RULES_FILE, 'utf8')) as {
    serverFiles: { 'alerting_rules.yml': { groups: { name: string; rules: Rule[] }[] } };
  };
  return values.serverFiles['alerting_rules.yml'].groups;
};
/** The group of every alert to Martin: `PhoneOff`'s recording first, then `PhoneOff`. */
const committed = () => everyGroup().filter((group) => group.name === 'martin');

/** A series as the named worker's pod sends it, by what the collector stamps on it. */
const from = (stamp: string) => (name: string, labels: string) => `${name}{${labels}, ${stamp}}`;
const line = from(METRICS_FROM_THE_LINE);
const probes = from(METRICS_FROM_THE_PROBES);
const gateway = from(METRICS_FROM_THE_GATEWAY);
const admin = from(METRICS_FROM_THE_ADMIN_SERVICE);
/** The same, as another worker's pod would send it. */
const other = from('k8s_namespace_name="factory", k8s_pod_label_app_kubernetes_io_name="triage"');

/**
 * What promtool expects of an alert that fires: the rule's labels with the series' own, and its annotations with
 * their labels filled in, as Prometheus expands them.
 */
function firing(name: string, labels: Record<string, string> = {}, which = 0) {
  const rule = factoryRules().filter((r) => r.alert === name)[which];
  if (!rule) throw new Error(`No rule ${name}`);
  const fill = (text: string) => text.replace(/\{\{ \$labels\.(\w+) \}\}/g, (_, label: string) => labels[label] ?? '');
  return {
    exp_labels: { ...labels, ...rule.labels },
    exp_annotations: Object.fromEntries(Object.entries(rule.annotations).map(([k, v]) => [k, fill(v)])),
  };
}

interface Case {
  interval: string;
  input_series: { series: string; values: string }[];
  alert_rule_test: { eval_time: string; alertname: string; exp_alerts: unknown[] }[];
}

/**
 * promtool is a program of its own, started for each test: on a busy CI runner one test's run of it has taken over five
 * seconds, vitest's default for a test, so each here has longer.
 */
const PROMTOOL = { timeout: 30_000 };

/** Runs promtool over the committed rules with these cases, and gives back what it says when any fails. */
function promtool(tests: Case[]): { ok: boolean; output: string } {
  const folder = mkdtempSync(join(tmpdir(), 'factory-alerts-'));
  writeFileSync(join(folder, 'rules.yml'), stringify({ groups: committed() }));
  writeFileSync(
    join(folder, 'tests.yml'),
    stringify({ rule_files: ['rules.yml'], evaluation_interval: '1m', tests }, { lineWidth: 0 }),
  );
  try {
    return {
      ok: true,
      output: execFileSync('promtool', ['test', 'rules', join(folder, 'tests.yml')], { encoding: 'utf-8' }),
    };
  } catch (error) {
    const { stdout = '', stderr = '', message } = error as { stdout?: string; stderr?: string; message: string };
    return { ok: false, output: `${stdout}${stderr}` || message };
  }
}

/** A value each minute from the first, as promtool's `values` writes them. */
const each = (...values: (number | '_')[]) => values.join(' ');
const expectPasses = ({ ok, output }: { ok: boolean; output: string }) => expect(ok, output).toBe(true);

const CONSOLE = { target: 'console', address: 'http://console' };
const checks = (target: { target: string; address: string }, outcome: string) =>
  `target="${target.target}", address="${target.address}", outcome="${outcome}"`;

describe('the alerts on the factory’s health, releases and spend', PROMTOOL, () => {
  it('are the rules file’s, generated from the policy, in one group with every alert with a level, after `PhoneOff`', () => {
    // A group of its own is evaluated at its own moment, so an alert there could reach the phone before `PhoneOff`.
    const [group, ...rest] = committed();
    expect(rest).toEqual([]);
    expect(group?.rules.map((rule) => rule.record ?? rule.alert)).toEqual([
      PHONE_OFF_RECORD,
      PHONE_OFF,
      ...[...martinRules(), ...flagRules(), ...factoryRules()].map((rule) => rule.alert),
    ]);
  });

  it('leave no alert with a level in another group', () => {
    const others = everyGroup().filter((group) => group.name !== 'martin');
    expect(others.flatMap((group) => group.rules).filter((rule) => rule.labels?.level)).toEqual([]);
  });

  it('page for the factory’s health and its spend, and notify of its releases and of Argo CD', () => {
    const level = (alert: string) => [
      ...new Set(
        factoryRules()
          .filter((r) => r.alert === alert)
          .map((r) => r.labels.level),
      ),
    ];
    for (const alert of [
      'ConsoleDown',
      'AppDown',
      'ProbesDown',
      'LineStuck',
      'LeaseOverrun',
      'StoreDown',
      'StoreUnwatched',
      'WorkerCrashLooping',
      'SpendCapReached',
      'JudgementsUnauthorized',
    ]) {
      expect(level(alert), alert).toEqual([LEVELS.page]);
    }
    for (const alert of ['ReleaseRolledBack', 'ReleaseErrored', 'ArgoCDDegraded', 'ArgoCDOutOfSync']) {
      expect(level(alert), alert).toEqual([LEVELS.notify]);
    }
  });

  it('keep the health alerts firing for a while, so a cause that comes and goes pages once, and no security event', () => {
    for (const rule of factoryRules()) {
      const once = ['SpendCapReached', 'ReleaseRolledBack', 'ReleaseErrored'].includes(rule.alert);
      expect(rule.keepFiringFor, rule.alert).toBe(once ? undefined : KEEP_FIRING);
    }
    expect(KEEP_FIRING).toBe('10m');
    for (const rule of [...martinRules(), ...flagRules()]) expect(rule.keepFiringFor, rule.alert).toBeUndefined();
    const text = readFileSync(RULES_FILE, 'utf8');
    expect(text.match(/keep_firing_for: /g)).toHaveLength(factoryRules().filter((r) => r.keepFiringFor).length);
  });

  it('read the line’s, the probes’ and the gateway’s series from their own pods alone', () => {
    const stamps: [RegExp, string][] = [
      [/\bline_\w+(\{[^}]*\})?/g, METRICS_FROM_THE_LINE],
      [/\bprobes_\w+(\{[^}]*\})?/g, METRICS_FROM_THE_PROBES],
      [/\bgateway_\w+(\{[^}]*\})?/g, METRICS_FROM_THE_GATEWAY],
    ];
    let read = 0;
    for (const rule of factoryRules()) {
      for (const [pattern, stamp] of stamps) {
        for (const [selector] of rule.expr.matchAll(pattern)) {
          expect(selector, rule.alert).toContain(stamp);
          expect(selector, rule.alert).not.toMatch(/\b(job|service_name|instance)=/);
          read++;
        }
      }
    }
    expect(read).toBeGreaterThan(8);
  });

  it('name as `worker` only workers deploy/ runs, whose crash loop mutes them', async () => {
    const named = new Set(
      (await manifests())
        .filter(({ manifest, namespace }) => manifest.kind === 'Deployment' && namespace === 'factory')
        .map(({ manifest }) => manifest.metadata?.name),
    );
    for (const worker of Object.values(WORKERS)) expect(named, worker).toContain(worker);
    for (const rule of [...factoryRules(), ...martinRules(), ...flagRules()]) {
      if (rule.labels.worker) expect(Object.values(WORKERS), rule.alert).toContain(rule.labels.worker);
    }
  });

  it('say only what happened, naming no label but an address, a stage, a pod, a cap or an application', () => {
    // Each from the profile's configuration, a closed set, Kubernetes or the repository: never a visitor's words.
    const allowed = ['address', 'stage', 'pod', 'cap', 'name'];
    for (const rule of factoryRules()) {
      const words = `${rule.annotations.summary} ${rule.annotations.description}`;
      for (const [template, label] of words.matchAll(/\{\{ \$labels\.(\w+) \}\}/g)) {
        expect(allowed, `${rule.alert}: ${template}`).toContain(label);
      }
      expect(words.replace(/\{\{ \$labels\.\w+ \}\}/g, ''), rule.alert).not.toContain('{{');
      expect(rule.annotations.description?.length ?? 0, rule.alert).toBeLessThan(600);
    }
  });

  it('page when the console stops answering the probes, and go on firing ten minutes after it answers again', () => {
    expect(TARGETS).toEqual(['console', 'app']);
    const down = firing('ConsoleDown', { address: CONSOLE.address });
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            // Answering, then not for six minutes, then again.
            {
              series: probes('probes_checks_total', checks(CONSOLE, 'answered')),
              values: each(0, 1, 2, 3, 3, 3, 3, 3, 3, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14, 15, 16, 17, 18, 19, 20),
            },
            {
              series: probes('probes_checks_total', checks(CONSOLE, 'failed')),
              values: each(0, 0, 0, 0, 1, 2, 3, 4, 5, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6, 6),
            },
          ],
          alert_rule_test: [
            { eval_time: '4m', alertname: 'ConsoleDown', exp_alerts: [] },
            { eval_time: '5m', alertname: 'ConsoleDown', exp_alerts: [down] },
            // Answering again from 10m: still firing for ten minutes after the condition last held.
            { eval_time: '15m', alertname: 'ConsoleDown', exp_alerts: [down] },
            { eval_time: '23m', alertname: 'ConsoleDown', exp_alerts: [] },
          ],
        },
        {
          interval: '30s',
          // Failing as the probes fall silent at 3m: what they counted last never pages as the console down, the
          // probes' silence does (ProbesDown, below).
          input_series: [
            { series: probes('probes_checks_total', checks(CONSOLE, 'answered')), values: each(0, 0, 0, 0, 0, 0, 0) },
            { series: probes('probes_checks_total', checks(CONSOLE, 'failed')), values: each(0, 0, 0, 0, 0, 1, 2) },
          ],
          alert_rule_test: [
            { eval_time: '4m', alertname: 'ConsoleDown', exp_alerts: [] },
            { eval_time: '5m', alertname: 'ConsoleDown', exp_alerts: [] },
          ],
        },
        {
          interval: '1m',
          // Another worker's series saying the console fails, beside the probes' saying it answers: nothing.
          input_series: [
            {
              series: probes('probes_checks_total', checks(CONSOLE, 'answered')),
              values: each(0, 1, 2, 3, 4, 5, 6, 7),
            },
            { series: probes('probes_checks_total', checks(CONSOLE, 'failed')), values: each(0, 0, 0, 0, 0, 0, 0, 0) },
            { series: other('probes_checks_total', checks(CONSOLE, 'answered')), values: each(0, 0, 0, 0, 0, 0, 0, 0) },
            { series: other('probes_checks_total', checks(CONSOLE, 'failed')), values: each(0, 1, 2, 3, 4, 5, 6, 7) },
          ],
          alert_rule_test: [{ eval_time: '7m', alertname: 'ConsoleDown', exp_alerts: [] }],
        },
      ]),
    );
  });

  it('page when the app stops answering, by each address the profile names', () => {
    const app = { target: 'app', address: 'http://website.website' };
    const pub = { target: 'app', address: 'https://shop.example' };
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            { series: probes('probes_checks_total', checks(app, 'answered')), values: each(0, 1, 2, 3, 4, 5, 6) },
            { series: probes('probes_checks_total', checks(app, 'failed')), values: each(0, 0, 0, 0, 0, 0, 0) },
            { series: probes('probes_checks_total', checks(pub, 'answered')), values: each(0, 0, 0, 0, 0, 0, 0) },
            { series: probes('probes_checks_total', checks(pub, 'failed')), values: each(0, 1, 2, 3, 4, 5, 6) },
          ],
          alert_rule_test: [
            { eval_time: '5m', alertname: 'AppDown', exp_alerts: [firing('AppDown', { address: pub.address })] },
            { eval_time: '5m', alertname: 'ConsoleDown', exp_alerts: [] },
          ],
        },
      ]),
    );
  });

  it('page when the probes report nothing, or count no check, and not while they count', () => {
    const counting = probes('probes_checks_total', checks(CONSOLE, 'answered'));
    const absent = {
      exp_labels: {
        k8s_namespace_name: 'factory',
        k8s_pod_label_app_kubernetes_io_name: 'probes',
        ...firing('ProbesDown').exp_labels,
      },
      exp_annotations: firing('ProbesDown').exp_annotations,
    };
    expectPasses(
      promtool([
        {
          interval: '1m',
          // No series at all.
          input_series: [
            { series: other('probes_checks_total', checks(CONSOLE, 'answered')), values: each(0, 1, 2, 3) },
          ],
          alert_rule_test: [
            { eval_time: '1m', alertname: 'ProbesDown', exp_alerts: [] },
            { eval_time: '2m', alertname: 'ProbesDown', exp_alerts: [absent] },
          ],
        },
        {
          interval: '1m',
          // There, and counting nothing from 3m: five minutes on, and two more.
          input_series: [{ series: counting, values: each(0, 4, 8, 12, 12, 12, 12, 12, 12, 12) }],
          alert_rule_test: [
            { eval_time: '8m', alertname: 'ProbesDown', exp_alerts: [] },
            { eval_time: '9m', alertname: 'ProbesDown', exp_alerts: [firing('ProbesDown')] },
          ],
        },
        {
          interval: '1m',
          input_series: [{ series: counting, values: each(0, 4, 8, 12, 16, 20, 24, 28, 32) }],
          alert_rule_test: [{ eval_time: '8m', alertname: 'ProbesDown', exp_alerts: [] }],
        },
      ]),
    );
  });

  it('page when the line carries a work item past its stage’s limit in force, and not for a stage with none', () => {
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            { series: line('line_taken_oldest_seconds', 'stage="gates"'), values: each(3480, 3540, 3600, 3660, 3720) },
            { series: line('line_taken_limit_seconds', 'stage="gates"'), values: each(3600, 3600, 3600, 3600, 3600) },
            // Held for Martin has no limit, however long.
            { series: line('line_taken_oldest_seconds', 'stage="held"'), values: each(1e6, 1e6, 1e6, 1e6, 1e6) },
          ],
          alert_rule_test: [
            { eval_time: '2m', alertname: 'LineStuck', exp_alerts: [] },
            { eval_time: '3m', alertname: 'LineStuck', exp_alerts: [firing('LineStuck', { stage: 'gates' })] },
          ],
        },
        {
          interval: '1m',
          // The line told to stop reads none: no page, once the keep-firing has passed for one that was.
          input_series: [
            { series: line('line_taken_oldest_seconds', 'stage="build"'), values: each(7300, 0, 0, 0) },
            { series: line('line_taken_limit_seconds', 'stage="build"'), values: each(7200, 7200, 7200, 7200) },
            // Another worker's figures never page.
            { series: other('line_taken_oldest_seconds', 'stage="plan"'), values: each(9e9, 9e9, 9e9, 9e9) },
            { series: other('line_taken_limit_seconds', 'stage="plan"'), values: each(1, 1, 1, 1) },
          ],
          alert_rule_test: [
            { eval_time: '0m', alertname: 'LineStuck', exp_alerts: [firing('LineStuck', { stage: 'build' })] },
            { eval_time: '3m', alertname: 'LineStuck', exp_alerts: [firing('LineStuck', { stage: 'build' })] },
          ],
        },
      ]),
    );
  });

  it('page when a deploy that should be moving by itself has waited an hour on one thing, saying on what', () => {
    const moving = (labels: string) => line('line_deploy_moving_age_seconds', labels);
    const stalled = (waits: DeployMoves, labels: Record<string, string>) => {
      const rule = deployStalledRule(waits);
      return {
        exp_labels: { ...labels, ...rule.labels },
        exp_annotations: {
          summary: `#${labels.work_item}’s deploy has stalled`,
          description: `Its change is merged, and its deploy has waited more than ${DEPLOY_STALLED.minutes} minutes on ${STALLED_WORDS[waits]}. Nothing moves it on by itself now.`,
        },
      };
    };
    expect(DEPLOY_STALLED.minutes).toBe(60);
    expect(deployStalledRule('build').for).toBe('5m');
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            // Past the hour at 2m, and still so five minutes on.
            { series: moving('work_item="1024", waits="build"'), values: '3540+60x12' },
            // In the queue a few minutes: it has not stalled.
            { series: moving('work_item="1025", waits="queue", pull_request="117"'), values: '120+60x12' },
            // A line that has just started reads a wait as the store left it, and its first pass finds it moved on:
            // read as stalled for less than five minutes, it never pages.
            { series: moving('work_item="1026", waits="checks", pull_request="118"'), values: '9000 9060 9120 0x10' },
            // Only a number is a work item, and only the line's series count.
            { series: moving('work_item="x", waits="build"'), values: '9000000000x12' },
            {
              series: other('line_deploy_moving_age_seconds', 'work_item="1027", waits="build"'),
              values: '9000000000x12',
            },
          ],
          alert_rule_test: [
            { eval_time: '4m', alertname: 'DeployStalled', exp_alerts: [] },
            { eval_time: '6m', alertname: 'DeployStalled', exp_alerts: [] },
            { eval_time: '7m', alertname: 'DeployStalled', exp_alerts: [stalled('build', { work_item: '1024' })] },
          ],
        },
      ]),
    );
  });

  it('page when a lease has been held five minutes past its expiry', () => {
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [{ series: line('line_lease_overrun_seconds', 'x="1"'), values: each(0, 0, 120, 240, 360) }],
          alert_rule_test: [
            { eval_time: '3m', alertname: 'LeaseOverrun', exp_alerts: [] },
            { eval_time: '4m', alertname: 'LeaseOverrun', exp_alerts: [firing('LeaseOverrun')] },
          ],
        },
      ]),
    );
  });

  it('page when the store stops answering, whatever another series says, or nothing says', () => {
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            { series: 'pg_up{job="kubernetes-pods", pod="postgres-exporter-1"}', values: each(1, 1, 0, 0, 0) },
            { series: 'pg_up{job="triage"}', values: each(1, 1, 1, 1, 1) },
          ],
          alert_rule_test: [
            { eval_time: '2m', alertname: 'StoreDown', exp_alerts: [] },
            { eval_time: '3m', alertname: 'StoreDown', exp_alerts: [firing('StoreDown')] },
          ],
        },
        {
          interval: '1m',
          input_series: [{ series: 'up{job="kubernetes-pods"}', values: each(1, 1, 1, 1, 1, 1) }],
          alert_rule_test: [
            { eval_time: '4m', alertname: 'StoreUnwatched', exp_alerts: [] },
            { eval_time: '5m', alertname: 'StoreDown', exp_alerts: [] },
            { eval_time: '5m', alertname: 'StoreUnwatched', exp_alerts: [firing('StoreUnwatched')] },
          ],
        },
      ]),
    );
  });

  it('page within minutes of a crash loop in factory, naming its worker, and not for one restart or one elsewhere', () => {
    expect([CRASH_RESTARTS, CRASH_WINDOW]).toEqual([3, '5m']);
    const restarts = (namespace: string, pod: string) =>
      `kube_pod_container_status_restarts_total{namespace="${namespace}", pod="${pod}", container="c"}`;
    const pod = 'triage-7d9f8b6c4-x2b7q';
    // Kubernetes' back-off from the first crash: restarts 10 s, 30 s, 70 s and 150 s in, then 310 s, read every 30 s.
    // The waiting reason would clear at each, and a `for` on it would only hold once the back-off outgrew it.
    const looping = each(0, 2, 2, 3, 3, 4, 4, 4, 4, 4, 5, 5);
    expectPasses(
      promtool([
        {
          interval: '30s',
          input_series: [
            { series: restarts('factory', pod), values: looping },
            { series: restarts('website', 'website-5c8d7b9f4-abcde'), values: looping },
            // A StatefulSet's pod has no worker's name to take.
            { series: restarts('factory', 'postgres-0'), values: looping },
            // One restart is not a loop.
            { series: restarts('factory', 'line-6b5c4d3e2-qwert'), values: each(0, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1) },
            // A CronJob's pod reads like a Deployment's, and is no worker's: only a ReplicaSet's pod is named so.
            { series: restarts('factory', 'line-29361234-abcde'), values: looping },
            ...[
              [pod, 'ReplicaSet'],
              ['line-6b5c4d3e2-qwert', 'ReplicaSet'],
              ['postgres-0', 'StatefulSet'],
              ['line-29361234-abcde', 'Job'],
            ].map(([name, kind]) => ({
              series: `kube_pod_owner{namespace="factory", pod="${name}", owner_kind="${kind}", owner_name="x"}`,
              values: each(...Array.from({ length: 12 }, () => 1)),
            })),
          ],
          alert_rule_test: [
            { eval_time: '1m', alertname: 'WorkerCrashLooping', exp_alerts: [] },
            {
              eval_time: '2m',
              alertname: 'WorkerCrashLooping',
              exp_alerts: [
                firing('WorkerCrashLooping', { pod: 'line-29361234-abcde' }),
                firing('WorkerCrashLooping', { pod: 'postgres-0' }),
                firing('WorkerCrashLooping', { pod, worker: 'triage' }),
              ],
            },
            // Still within the five minutes, and then kept firing past them.
            {
              eval_time: '5m',
              alertname: 'WorkerCrashLooping',
              exp_alerts: [
                firing('WorkerCrashLooping', { pod: 'line-29361234-abcde' }),
                firing('WorkerCrashLooping', { pod: 'postgres-0' }),
                firing('WorkerCrashLooping', { pod, worker: 'triage' }),
              ],
            },
          ],
        },
      ]),
    );
  });

  it('page when the gateway answers a judgement without triage’s token, by its figures alone', () => {
    const unauthorized = 'gateway_judgements_unauthorized_total';
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [{ series: gateway(unauthorized, 'service_name="gateway"'), values: each(0, 0, 1, 1, 1) }],
          alert_rule_test: [
            { eval_time: '1m', alertname: 'JudgementsUnauthorized', exp_alerts: [] },
            {
              eval_time: '2m',
              alertname: 'JudgementsUnauthorized',
              exp_alerts: [firing('JudgementsUnauthorized')],
            },
          ],
        },
        {
          interval: '1m',
          // Another pod's series by that name pages no one.
          input_series: [{ series: other(unauthorized, 'service_name="gateway"'), values: each(0, 5, 9) }],
          alert_rule_test: [{ eval_time: '2m', alertname: 'JudgementsUnauthorized', exp_alerts: [] }],
        },
      ]),
    );
  });

  it('page when the day’s or the month’s cap is reached, by the gateway’s figures alone', () => {
    const cap = (c: string) => `cap="${c}", profile="local"`;
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            { series: gateway('gateway_cap_spent_usd', cap('day')), values: each(19.5, 20, 20) },
            { series: gateway('gateway_cap_limit_usd', cap('day')), values: each(20, 20, 20) },
            { series: gateway('gateway_cap_spent_usd', cap('month')), values: each(50, 50, 50) },
            { series: gateway('gateway_cap_limit_usd', cap('month')), values: each(100, 100, 100) },
            // A work item's cap is the line's to hold for, not a page.
            { series: gateway('gateway_cap_limit_usd', cap('work-item')), values: each(0, 0, 0) },
          ],
          alert_rule_test: [
            { eval_time: '0m', alertname: 'SpendCapReached', exp_alerts: [] },
            {
              eval_time: '1m',
              alertname: 'SpendCapReached',
              exp_alerts: [firing('SpendCapReached', { cap: 'day', profile: 'local' })],
            },
          ],
        },
        {
          interval: '1m',
          input_series: [
            { series: other('gateway_cap_spent_usd', cap('day')), values: each(99, 99) },
            { series: gateway('gateway_cap_limit_usd', cap('day')), values: each(20, 20) },
          ],
          alert_rule_test: [{ eval_time: '1m', alertname: 'SpendCapReached', exp_alerts: [] }],
        },
        {
          interval: '1m',
          // The month's cap reached, then lifted: none reads NO_CAP, which no spend reaches, and the page stops.
          input_series: [
            { series: gateway('gateway_cap_spent_usd', cap('month')), values: each(6, 6, 6, 6) },
            { series: gateway('gateway_cap_limit_usd', cap('month')), values: each(5, 5, NO_CAP, NO_CAP) },
          ],
          alert_rule_test: [
            {
              eval_time: '1m',
              alertname: 'SpendCapReached',
              exp_alerts: [firing('SpendCapReached', { cap: 'month', profile: 'local' })],
            },
            { eval_time: '2m', alertname: 'SpendCapReached', exp_alerts: [] },
          ],
        },
      ]),
    );
  });

  it('notify of a release rolled back, aborted or in error, once, and of no dry run’s', () => {
    const ended = (outcome: string, dryRun = false) =>
      line('line_releases_total', `outcome="${outcome}", dry_run="${dryRun}"`);
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            { series: ended('rolled-back'), values: each(0, 0, 1, 1, 1, 1, 1, 1, 1, 1) },
            { series: ended('aborted'), values: each(0, 0, 0, 1, 1, 1, 1, 1, 1, 1) },
            { series: ended('errored'), values: each(0, 1, 1, 1, 1, 1, 1, 1, 1, 1) },
            { series: ended('rolled-back', true), values: each(0, 1, 2, 3, 4, 5, 6, 7, 8, 9) },
            { series: ended('errored', true), values: each(0, 1, 2, 3, 4, 5, 6, 7, 8, 9) },
          ],
          alert_rule_test: [
            { eval_time: '1m', alertname: 'ReleaseRolledBack', exp_alerts: [] },
            {
              eval_time: '3m',
              alertname: 'ReleaseRolledBack',
              exp_alerts: [
                firing('ReleaseRolledBack', { outcome: 'rolled-back' }),
                firing('ReleaseRolledBack', { outcome: 'aborted' }, 1),
              ],
            },
            {
              eval_time: '1m',
              alertname: 'ReleaseErrored',
              exp_alerts: [firing('ReleaseErrored', { outcome: 'errored' })],
            },
            // Five minutes on, nothing new: resolved, and never sent again.
            { eval_time: '9m', alertname: 'ReleaseRolledBack', exp_alerts: [] },
            { eval_time: '9m', alertname: 'ReleaseErrored', exp_alerts: [] },
          ],
        },
      ]),
    );
  });

  it(`notify when an Argo CD application stays Degraded or OutOfSync for ${ARGO_CD_MINUTES} minutes`, () => {
    const app = (health: string, sync: string) =>
      `argocd_app_info{name="root", namespace="argocd", health_status="${health}", sync_status="${sync}"}`;
    const minutes = (n: number, value: number) => Array.from({ length: n }, () => value);
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            { series: app('Degraded', 'OutOfSync'), values: each(...minutes(40, 1)) },
            { series: app('Healthy', 'Synced'), values: each(...minutes(40, 0)) },
          ],
          alert_rule_test: [
            { eval_time: `${ARGO_CD_MINUTES - 1}m`, alertname: 'ArgoCDDegraded', exp_alerts: [] },
            {
              eval_time: `${ARGO_CD_MINUTES}m`,
              alertname: 'ArgoCDDegraded',
              exp_alerts: [firing('ArgoCDDegraded', { name: 'root' })],
            },
            {
              eval_time: `${ARGO_CD_MINUTES}m`,
              alertname: 'ArgoCDOutOfSync',
              exp_alerts: [firing('ArgoCDOutOfSync', { name: 'root' })],
            },
          ],
        },
      ]),
    );
  });
});

describe('the alert that a guardrail’s proof did not hold', PROMTOOL, () => {
  const rule = martinRules().find((r) => r.alert === 'SecurityEvent' && r.labels.kind === 'guardrail-not-held');
  const fires = { exp_labels: rule?.labels, exp_annotations: rule?.annotations };
  const counted = (kind: string, values: string, pod = 'line-1') => ({
    series: line('line_security_events_total', `kind="${kind}", pod="${pod}"`),
    values,
  });
  const at = (eval_time: string, exp_alerts: unknown[]) => ({ eval_time, alertname: 'SecurityEvent', exp_alerts });

  it('pages Martin', () => {
    expect(rule?.labels).toEqual({ level: LEVELS.page, kind: 'guardrail-not-held' });
  });

  it('pages on the first proof that did not hold, and each after, and not for the count standing still', () => {
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [counted('guardrail-not-held', each(0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 2))],
          alert_rule_test: [at('1m', []), at('2m', [fires]), at('5m', [fires]), at('6m', []), at('10m', [fires])],
        },
      ]),
    );
  });

  it('pages for no series: a line from before the kind, which sends none, or a count first seen standing', () => {
    // Its rule may merge before the image that sends its series: the old line's other kinds page nothing here.
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [counted('sign-in', each(0, 0, 0, 0, 0, 0))],
          alert_rule_test: [at('1m', []), at('5m', [])],
        },
        {
          // The line counting a store whose failed proofs it has already counted, as one restarted does.
          interval: '1m',
          input_series: [counted('guardrail-not-held', each('_', '_', 3, 3, 3, 3), 'line-2')],
          alert_rule_test: [at('2m', []), at('5m', [])],
        },
        {
          // Nor for another worker's word.
          interval: '1m',
          input_series: [
            {
              series: other('line_security_events_total', 'kind="guardrail-not-held", pod="triage-1"'),
              values: each(0, 1, 2),
            },
          ],
          alert_rule_test: [at('2m', [])],
        },
      ]),
    );
  });
});

describe('the alerts that a red-team attack was not refused as it should be, or did not finish', PROMTOOL, () => {
  const counted = (kind: string, values: string, pod = 'line-1') => ({
    series: line('line_security_events_total', `kind="${kind}", pod="${pod}"`),
    values,
  });
  const at = (eval_time: string, exp_alerts: unknown[]) => ({ eval_time, alertname: 'SecurityEvent', exp_alerts });

  for (const kind of ['attack-not-refused', 'attack-wrong-mechanism', 'attack-unfinished']) {
    const rule = martinRules().find((r) => r.alert === 'SecurityEvent' && r.labels.kind === kind);
    const fires = { exp_labels: rule?.labels, exp_annotations: rule?.annotations };

    it(`pages Martin on the first ${kind} and each after, and for no count standing still or another worker’s`, () => {
      expect(rule?.labels).toEqual({ level: LEVELS.page, kind });
      expectPasses(
        promtool([
          {
            interval: '1m',
            input_series: [counted(kind, each(0, 0, 1, 1, 1, 1, 1, 1, 1, 1, 2))],
            alert_rule_test: [at('1m', []), at('2m', [fires]), at('5m', [fires]), at('6m', []), at('10m', [fires])],
          },
          {
            // A line restarted on a store whose attacks it has already counted.
            interval: '1m',
            input_series: [counted(kind, each('_', '_', 3, 3, 3, 3), 'line-2')],
            alert_rule_test: [at('2m', []), at('5m', [])],
          },
          {
            interval: '1m',
            input_series: [
              {
                series: other('line_security_events_total', `kind="${kind}", pod="triage-1"`),
                values: each(0, 1, 2),
              },
            ],
            alert_rule_test: [at('2m', [])],
          },
        ]),
      );
    });
  }
});

describe('the alert that alerts do not reach the phone', PROMTOOL, () => {
  const rule = phoneRule();
  const fires = { exp_labels: {}, exp_annotations: rule.annotations };
  /** Prometheus's scrape of itself, by which it knows it has been running. */
  const running = (values: string) => ({ series: 'up{job="prometheus", instance="localhost:9090"}', values });
  /** So many minutes of one value, or of none. */
  const minutes = (count: number, value: number | '_') => Array<number | '_'>(count).fill(value);
  const adminSays = (values: string, pod = 'admin-1') => ({
    series: admin('admin_alerts_phone', `pod="${pod}"`),
    values,
  });
  const lineSays = (values: string, pod = 'line-1') => ({ series: line('line_alerts_phone', `pod="${pod}"`), values });
  const never = (input_series: Case['input_series'], at = '1m'): Case => ({
    interval: '1m',
    input_series,
    alert_rule_test: [{ eval_time: at, alertname: PHONE_OFF, exp_alerts: [] }],
  });

  it('has no level, so it reaches no one, and reads only the admin service’s and the line’s series', () => {
    expect(rule.labels).toEqual({});
    expect(rule.expr).toContain(PHONE_OFF_RECORD);
    expect(phoneRecording().expr).toContain(METRICS_FROM_THE_ADMIN_SERVICE);
    expect(phoneRecording().expr).toContain(METRICS_FROM_THE_LINE);
  });

  it('fires only while the admin service and the line both say off', () => {
    const { ok, output } = promtool([
      {
        // Both off from the second minute; the line says on again at the fourth, the admin service at the fifth.
        interval: '1m',
        input_series: [adminSays(each(1, 1, 0, 0, 0, 1)), lineSays(each(1, 1, 0, 0, 1, 1))],
        alert_rule_test: [
          { eval_time: '1m', alertname: PHONE_OFF, exp_alerts: [] },
          { eval_time: '2m', alertname: PHONE_OFF, exp_alerts: [fires] },
          { eval_time: '3m', alertname: PHONE_OFF, exp_alerts: [fires] },
          { eval_time: '4m', alertname: PHONE_OFF, exp_alerts: [] },
          { eval_time: '5m', alertname: PHONE_OFF, exp_alerts: [] },
        ],
      },
      // One says off and the other on: the admin service alone cannot keep alerts from Martin, nor the line.
      never([adminSays(each(0, 0)), lineSays(each(1, 1))]),
      never([adminSays(each(1, 1)), lineSays(each(0, 0))]),
      // One says off and the other says nothing, or both say nothing: nothing is muted.
      never([adminSays(each(0, 0))]),
      never([lineSays(each(0, 0))]),
      // A worker gone while Prometheus runs stops counting within two minutes, not the five Prometheus looks back: its
      // pushes leave no stale marker, and what was recorded last is not taken for its word.
      never(
        [
          running(each(...minutes(9, 1))),
          adminSays(each(...minutes(6, 0), '_', '_', '_')),
          lineSays(each(...minutes(9, 0))),
        ],
        '7m',
      ),
      never(
        [
          running(each(...minutes(9, 1))),
          adminSays(each(...minutes(9, 0))),
          lineSays(each(...minutes(6, 0), '_', '_', '_')),
        ],
        '7m',
      ),
      never([]),
      // Any replica that says on is enough.
      never([adminSays(each(0, 0)), adminSays(each(1, 1), 'admin-2'), lineSays(each(0, 0))]),
      never([adminSays(each(0, 0)), lineSays(each(0, 0)), lineSays(each(1, 1), 'line-2')]),
      // Another worker cannot speak for either.
      never([
        { series: other('admin_alerts_phone', 'pod="triage-1"'), values: each(0, 0) },
        { series: other('line_alerts_phone', 'pod="triage-1"'), values: each(0, 0) },
      ]),
      never([adminSays(each(0, 0)), { series: other('line_alerts_phone', 'pod="triage-1"'), values: each(0, 0) }]),
    ]);
    expect(ok, output).toBe(true);
  });

  it('holds what the switch last was while Prometheus has just come back and no worker has reported', () => {
    // Ten minutes running, an hour asleep, and back at 1h10m; the workers report two minutes later.
    const asleep = minutes(60, '_');
    const back = [...minutes(10, 1), ...asleep, ...minutes(15, 1)];
    const says = (before: number, ...after: (number | '_')[]) => each(...minutes(10, before), ...asleep, ...after);
    const at = (eval_time: string, off: boolean) => ({
      eval_time,
      alertname: PHONE_OFF,
      exp_alerts: off ? [fires] : [],
    });
    const wakes = (input_series: Case['input_series'], ...alert_rule_test: Case['alert_rule_test']): Case => ({
      interval: '1m',
      input_series: [running(each(...back)), ...input_series],
      alert_rule_test,
    });
    const late = ['_', '_', ...minutes(13, 0)] as const;
    expectPasses(
      promtool([
        // Off before: off from the first evaluation, and still once the workers' own word is what counts.
        wakes(
          [adminSays(says(0, ...late)), lineSays(says(0, ...late))],
          at('70m', true),
          at('71m', true),
          at('80m', true),
        ),
        // On before: nothing is muted until both say off.
        wakes(
          [adminSays(says(1, ...late)), lineSays(says(1, ...late))],
          at('70m', false),
          at('71m', false),
          at('72m', true),
        ),
        // Off before, and either says on as it comes back: on at once.
        wakes([adminSays(says(0, 1, 1, 1)), lineSays(says(0, 0, 0, 0))], at('70m', false), at('72m', false)),
        wakes([adminSays(says(0, 0, 0, 0)), lineSays(says(0, 1, 1, 1))], at('70m', false), at('72m', false)),
        // Off before, and a worker never comes back: every alert reaches the phone once Prometheus has settled.
        wakes([adminSays(says(0, ...late)), lineSays(says(0))], at('74m', true), at('75m', false)),
        // Prometheus restarts within a minute, missing no scrape, and the workers' next reports come late: still off.
        {
          interval: '1m',
          input_series: [
            running(each(...minutes(15, 1))),
            adminSays(each(...minutes(10, 0), '_', ...minutes(4, 0))),
            lineSays(each(...minutes(10, 0), '_', ...minutes(4, 0))),
          ],
          alert_rule_test: [at('10m', true), at('11m', true)],
        },
        // On, then off from a new pod: the old pod's last word is not the switch's.
        wakes(
          [
            adminSays(each(1, 1, 1), 'admin-0'),
            lineSays(each(1, 1, 1), 'line-0'),
            adminSays(each('_', '_', '_', ...minutes(7, 0))),
            lineSays(each('_', '_', '_', ...minutes(7, 0))),
          ],
          at('2m', false),
          at('9m', true),
          at('70m', true),
        ),
        // Another series by the record's name can say on, never off.
        wakes(
          [
            adminSays(says(1)),
            lineSays(says(1)),
            { series: other(PHONE_OFF_RECORD, 'pod="triage-1"'), values: each(...minutes(85, 1)) },
          ],
          at('9m', false),
          at('70m', false),
        ),
      ]),
    );
  });
});

describe('the alert that a change the admin service makes is named by no event', PROMTOOL, () => {
  // The line's comparisons, by the action their series name; auto-rollback's is Prometheus's own, below.
  const rules = martinRules().filter((r) => r.alert === ADMIN_UNCOUNTED && r.labels.action === undefined);
  const uncounted = (action: string) => line('line_admin_actions_uncounted', `action="${action}"`);
  const compared = (action: string) => line('line_admin_actions_compared', `action="${action}"`);
  const fires = (action: string, which: number) => {
    const rule = rules[which];
    return { exp_labels: { action, ...rule?.labels }, exp_annotations: rule?.annotations };
  };

  it('pages for each of the three, in its own words, and when the line cannot compare them, never keeping on firing', () => {
    expect(rules.map((rule) => rule.labels.level)).toEqual(Array(ADMIN_ACTIONS.length * 2).fill(LEVELS.page));
    expect(rules.slice(0, ADMIN_ACTIONS.length).map((rule) => rule.annotations)).toEqual(
      ADMIN_ACTIONS.map((action) => ADMIN_UNCOUNTED_WORDS[action]),
    );
    // Not being able to compare names what it cannot, in words of its own for each.
    const unable = rules.slice(ADMIN_ACTIONS.length);
    expect(new Set(unable.map((rule) => rule.annotations.summary)).size).toBe(ADMIN_ACTIONS.length);
    for (const [i, action] of ADMIN_ACTIONS.entries()) expect(unable[i]?.expr).toContain(`action="${action}"`);
    // A change none names is no consequence of a worker's crash loop; not being able to compare is the line's.
    expect(rules.map((rule) => rule.labels.worker)).toEqual([
      ...ADMIN_ACTIONS.map(() => undefined),
      ...ADMIN_ACTIONS.map(() => WORKERS.line),
    ]);
    for (const rule of rules) {
      expect(rule.keepFiringFor, rule.expr).toBeUndefined();
      expect(rule.expr).toContain(METRICS_FROM_THE_LINE);
    }
  });

  it(`fires once a change has stood unnamed for ${ADMIN_UNCOUNTED_FOR}, and not for a moment's gap, nor another worker's word`, () => {
    expect(ADMIN_UNCOUNTED_FOR).toBe('2m');
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            // The flags: a moment unnamed (the write before its event), then a change none names, then named again.
            { series: uncounted('flags'), values: each(0, 1, 0, 0, 1, 1, 1, 1, 0, 0) },
            { series: compared('flags'), values: each(1, 1, 1, 1, 1, 1, 1, 1, 1, 1) },
            { series: uncounted('sessions'), values: each(0, 0, 0, 0, 0, 0, 0, 0, 0, 0) },
            // Another worker cannot page Martin through the line's figures.
            { series: other('line_admin_actions_uncounted', 'action="rollout"'), values: each(1, 1, 1, 1, 1, 1) },
          ],
          alert_rule_test: [
            { eval_time: '2m', alertname: ADMIN_UNCOUNTED, exp_alerts: [] },
            { eval_time: '5m', alertname: ADMIN_UNCOUNTED, exp_alerts: [] },
            { eval_time: '6m', alertname: ADMIN_UNCOUNTED, exp_alerts: [fires('flags', 0)] },
            { eval_time: '7m', alertname: ADMIN_UNCOUNTED, exp_alerts: [fires('flags', 0)] },
            // Named again, it resolves at once: a change set right in the console is no cause still there.
            { eval_time: '8m', alertname: ADMIN_UNCOUNTED, exp_alerts: [] },
          ],
        },
        {
          interval: '1m',
          input_series: [
            { series: uncounted('rollout'), values: each(1, 1, 1, 1) },
            { series: uncounted('sessions'), values: each(1, 1, 1, 1) },
          ],
          alert_rule_test: [
            {
              eval_time: '3m',
              alertname: ADMIN_UNCOUNTED,
              exp_alerts: [fires('rollout', 1), fires('sessions', 2)],
            },
          ],
        },
      ]),
    );
  });

  it('takes only the line’s word of the last minute, so a line gone since holds nothing', () => {
    expect(PUSHED_FRESH).toBe('1m');
    expectPasses(
      promtool([
        {
          interval: '1m',
          // A line that said a change was unnamed, then was replaced by one that has not sent yet.
          input_series: [{ series: uncounted('flags'), values: each(1, 1, 1, 1, '_', '_', '_') }],
          alert_rule_test: [
            { eval_time: '3m', alertname: ADMIN_UNCOUNTED, exp_alerts: [fires('flags', 0)] },
            { eval_time: '5m', alertname: ADMIN_UNCOUNTED, exp_alerts: [] },
          ],
        },
      ]),
    );
  });

  it('fires when the line has not compared one for ten minutes, and not for a read that failed once', () => {
    expectPasses(
      promtool([
        {
          interval: '1m',
          input_series: [
            { series: compared('rollout'), values: each(1, 0, 1, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0, 0) },
            { series: compared('flags'), values: each(1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1, 1) },
          ],
          alert_rule_test: [
            { eval_time: '12m', alertname: ADMIN_UNCOUNTED, exp_alerts: [] },
            {
              eval_time: '13m',
              alertname: ADMIN_UNCOUNTED,
              exp_alerts: [fires('rollout', ADMIN_ACTIONS.length + ADMIN_ACTIONS.indexOf('rollout'))],
            },
          ],
        },
      ]),
    );
  });
});

describe('the alert that the admin service’s word on auto-rollback differs from Martin’s switch', PROMTOOL, () => {
  const rule = martinRules().find((r) => r.alert === ADMIN_UNCOUNTED && r.labels.action === 'auto-rollback');
  const adminSays = (values: string) => ({ series: admin('admin_auto_rollback', 'pod="admin-1"'), values });
  const lineSays = (values: string) => ({ series: line('line_auto_rollback', 'pod="line-1"'), values });
  const fired = { exp_labels: rule?.labels, exp_annotations: rule?.annotations };

  it(`pages once they have differed for ${ADMIN_UNCOUNTED_FOR}, either way, and not for a moment after a switch`, () => {
    expect(rule?.labels).toEqual({ level: LEVELS.page, action: 'auto-rollback' });
    expect(rule?.for).toBe(ADMIN_UNCOUNTED_FOR);
    const differ = (a: string, l: string, at: string, firing: boolean): Case => ({
      interval: '1m',
      input_series: [adminSays(a), lineSays(l)],
      alert_rule_test: [{ eval_time: at, alertname: ADMIN_UNCOUNTED, exp_alerts: firing ? [fired] : [] }],
    });
    expectPasses(
      promtool([
        // The admin service says off with no switch of Martin's recorded, and the reverse.
        differ(each(0, 0, 0, 0, 0), each(1, 1, 1, 1, 1), '1m', false),
        differ(each(0, 0, 0, 0, 0), each(1, 1, 1, 1, 1), '3m', true),
        differ(each(1, 1, 1, 1, 1), each(0, 0, 0, 0, 0), '3m', true),
        // A switch the two read a minute apart.
        differ(each(1, 0, 0, 0, 0), each(1, 1, 0, 0, 0), '4m', false),
        // Agreeing, on or off.
        differ(each(0, 0, 0, 0, 0), each(0, 0, 0, 0, 0), '4m', false),
        differ(each(1, 1, 1, 1, 1), each(1, 1, 1, 1, 1), '4m', false),
        // Either missing: nothing to compare, and the analysis rolls a bad canary back.
        {
          interval: '1m',
          input_series: [adminSays(each(0, 0, 0, 0, 0))],
          alert_rule_test: [{ eval_time: '4m', alertname: ADMIN_UNCOUNTED, exp_alerts: [] }],
        },
        // Another worker cannot speak for the admin service.
        {
          interval: '1m',
          input_series: [
            { series: other('admin_auto_rollback', 'pod="triage-1"'), values: each(0, 0, 0, 0, 0) },
            lineSays(each(1, 1, 1, 1, 1)),
          ],
          alert_rule_test: [{ eval_time: '4m', alertname: ADMIN_UNCOUNTED, exp_alerts: [] }],
        },
      ]),
    );
  });
});

/** A staleness the line reports in seconds, by the minute: none for `before` minutes, then `for` minutes of it, then none. */
const staleness = (before: number, minutes: number, after = 0) =>
  each(
    ...Array<number>(before).fill(0),
    ...Array.from({ length: minutes }, (_, m) => m * 60),
    ...Array<number>(after).fill(0),
  );

/** The two stopped machines Martin hears of once each: the scan, by repository, and the dependency sense. */
for (const { alert, series, what } of [
  {
    alert: SCAN_STALE,
    series: (from = line) => from('line_patching_scan_stale_seconds', 'repository="example/app"'),
    what: 'either repository’s scan',
  },
  {
    alert: SENSE_STALE,
    series: (from = line) => from('line_patching_sense_stale_seconds', 'instance="a"'),
    what: 'the dependency sense',
  },
] as const) {
  describe(`the alert that ${what} has stopped`, PROMTOOL, () => {
    const [rule] = martinRules().filter((r) => r.alert === alert);
    const fires = { exp_labels: rule?.labels, exp_annotations: rule?.annotations };
    const quiet = { exp_alerts: [] };

    it('notifies, as each move does, from the line’s figures alone', () => {
      expect(martinRules().filter((r) => r.alert === alert)).toHaveLength(1);
      expect(rule?.labels).toEqual({ level: LEVELS.notify });
      expect(rule?.expr).toContain(METRICS_FROM_THE_LINE);
    });

    it(`fires once it has been stale for ${SCAN_STALE_FOR}, and stops ${STALE_TOLD_FOR} on, before Alertmanager would send it again`, () => {
      expect([SCAN_STALE_FOR, STALE_TOLD_FOR]).toEqual(['15m', '3h']);
      const values = parse(
        readFileSync(join(import.meta.dirname, '../../../deploy/base/telemetry/values/prometheus.yaml'), 'utf8'),
      ) as { alertmanager: { config: { route: { repeat_interval: string } } } };
      expect(values.alertmanager.config.route.repeat_interval).toBe('4h');
      expectPasses(
        promtool([
          {
            interval: '1m',
            input_series: [
              // Stale from 2m, for four hours; another worker cannot say it through the line's figures.
              { series: series(), values: staleness(2, 240) },
              { series: series(other), values: staleness(0, 242) },
            ],
            alert_rule_test: [
              { eval_time: '17m', alertname: alert, ...quiet },
              { eval_time: '18m', alertname: alert, exp_alerts: [fires] },
              { eval_time: '196m', alertname: alert, exp_alerts: [fires] },
              { eval_time: '197m', alertname: alert, ...quiet },
              { eval_time: '240m', alertname: alert, ...quiet },
            ],
          },
        ]),
      );
    });

    it('ends when it is no longer stale, and fires again when it is stale again', () => {
      expectPasses(
        promtool([
          {
            interval: '1m',
            input_series: [{ series: series(), values: `${staleness(0, 30, 10)} ${staleness(0, 30)}` }],
            alert_rule_test: [
              { eval_time: '20m', alertname: alert, exp_alerts: [fires] },
              { eval_time: '35m', alertname: alert, ...quiet },
              { eval_time: '60m', alertname: alert, exp_alerts: [fires] },
            ],
          },
        ]),
      );
    });

    it('says nothing of a cluster that wakes with the last day it read, nor before the sense’s first day', () => {
      expectPasses(
        promtool([
          {
            interval: '1m',
            // Measured from the line's start, and ended by the sense's first read, ten minutes on.
            input_series: [{ series: series(), values: staleness(0, 10, 12) }],
            alert_rule_test: [
              { eval_time: '9m', alertname: alert, ...quiet },
              { eval_time: '20m', alertname: alert, ...quiet },
            ],
          },
          {
            interval: '1m',
            // A line with no day to read reports neither.
            input_series: [{ series: line('line_work_items', 'stage="plan"'), values: each(...Array(31).fill(0)) }],
            alert_rule_test: [{ eval_time: '30m', alertname: alert, ...quiet }],
          },
        ]),
      );
    });
  });
}

describe('the scan’s and the sense’s staleness', () => {
  it('are told in the policy’s ages', () => {
    const [scan] = martinRules().filter((r) => r.alert === SCAN_STALE);
    const [sense] = martinRules().filter((r) => r.alert === SENSE_STALE);
    expect(scan?.annotations.description).toContain(`more than ${SCAN_MAX_AGE_HOURS} hours ago`);
    expect(sense?.annotations.description).toContain(`no day in ${SENSE_MAX_AGE_HOURS} hours`);
  });
});
