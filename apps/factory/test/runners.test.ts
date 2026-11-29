import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { text } from 'node:stream/consumers';
import { DiskArtifacts, issueJobToken, jobForToken } from '@software-factory/store';
import { listenLocal } from '@software-factory/testing';
import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { RED_TEAM_LABEL } from '../../../policy/attacks.ts';
import { RESULT_BYTES as RUNNER_RESULT_BYTES } from '../../runner/src/step.ts';
import { agentJob, lockfileJob, prepareJob } from '../src/runners/jobs.ts';
import { StepLogs } from '../src/runners/logs.ts';
import { lineServers } from '../src/runners/serve.ts';
import { RESULT_BYTES, type Runners } from '../src/runners/steps.ts';
import { quiet } from './github/fake.ts';
import { DONE, database, handBack, line, PATCH, STEP, withRunnersStore } from './runners-harness.ts';

// The tests of the scope fence, the agent pod's token and a stop, which prove guardrails, are in proofs/, Martin's
// (CODEOWNERS).
withRunnersStore();

describe('a runner’s jobs', () => {
  const names = { job: 'coder-1001-1-1', workItem: '1001' };

  it('run restricted, with no service account token, on the work item’s volume, with a deadline', () => {
    const job = prepareJob(names, STEP, { image: 'runner@sha256:abc', deadlineSeconds: 600 });
    const pod = job.spec.template.spec;
    expect(job.metadata).toMatchObject({ name: 'coder-1001-1-1-prepare', namespace: 'runners' });
    expect(job.spec).toMatchObject({ backoffLimit: 0, activeDeadlineSeconds: 660 });
    // The pod's deadline, so a pod out of time stays, with its log, for the line to keep.
    expect(pod).toMatchObject({ activeDeadlineSeconds: 600 });
    expect(pod).toMatchObject({ automountServiceAccountToken: false, securityContext: { runAsNonRoot: true } });
    expect(pod.containers[0]?.securityContext).toEqual({
      allowPrivilegeEscalation: false,
      readOnlyRootFilesystem: true,
      capabilities: { drop: ['ALL'] },
    });
    expect(pod.volumes[0]).toEqual({ name: 'work', persistentVolumeClaim: { claimName: 'work-1001' } });
    expect(job.metadata.labels['factory.mrogan.dev/runner']).toBe('prepare');
  });

  it('give the lockfile pod a checkout of its own, and no part of the volume the agent may still write to', () => {
    const job = lockfileJob(names, STEP, { image: 'runner', deadlineSeconds: 600 });
    const pod = job.spec.template.spec;
    expect(job.metadata.name).toBe('coder-1001-1-1-lockfile');
    expect(job.metadata.labels['factory.mrogan.dev/runner']).toBe('prepare');
    expect(pod.containers[0]?.args).toEqual(['lockfile']);
    expect(pod.volumes.map((v) => v.name)).toEqual(['tmp', 'prepare']);
    expect(pod.containers[0]?.env).toContainEqual({ name: 'WORK', value: '/prepare/work' });
  });

  it('give the agent pod the addresses it needs and no DNS, which would be a way out', () => {
    const hosts = [{ ip: '10.43.0.9', hostnames: ['gateway'] }];
    const settings = { image: 'runner', deadlineSeconds: 1200, gatewayUrl: '', handbackUrl: '', token: '', hosts };
    expect(agentJob(names, STEP, settings).spec.template.spec).toMatchObject({
      dnsPolicy: 'None',
      dnsConfig: { nameservers: ['127.0.0.1'] },
      hostAliases: hosts,
    });
    expect(prepareJob(names, STEP, settings).spec.template.spec).not.toHaveProperty('dnsPolicy');
  });
});

describe('running a step', () => {
  it('prepares, runs the agent, takes its handback once, ends its token and cleans up', async () => {
    let token = '';
    const answers: number[] = [];
    let agentDone: Promise<void> = Promise.resolve();
    const { runners, calls, secrets, handbackUrl, close } = await line((env) => {
      token = env.ANTHROPIC_API_KEY ?? '';
      agentDone = (async () => {
        answers.push((await handBack(handbackUrl, 'sfj_not-this-one', DONE)).status);
        answers.push((await handBack(handbackUrl, token, { ...DONE, patch: 7 })).status);
        answers.push((await handBack(handbackUrl, token, DONE)).status);
      })();
      return agentDone;
    });
    const outcome = await runners.run({ ...STEP, workItem: '1001', round: 1, deadlineSeconds: 60 });
    await agentDone;
    // Once the step is over, its token has ended.
    answers.push((await handBack(handbackUrl, token, DONE)).status);
    await close();
    expect(outcome).toEqual({ kind: 'handed-back', job: 'coder-1001-1-1', handback: DONE });
    // A stranger's token, a body that is not a handback, the handback, and a second one, by when the token has ended.
    expect(answers).toEqual([401, 400, 202, 401]);
    expect(await jobForToken(database.as.line, token)).toBeUndefined();
    expect(calls.filter((c) => !c.startsWith('GET'))).toEqual([
      'POST /api/v1/namespaces/runners/persistentvolumeclaims PersistentVolumeClaim work-1001',
      'POST /apis/batch/v1/namespaces/runners/jobs Job coder-1001-1-1-prepare',
      'DELETE /api/v1/namespaces/runners/secrets/coder-1001-1-1-agent',
      'POST /api/v1/namespaces/runners/secrets Secret coder-1001-1-1-agent',
      'POST /apis/batch/v1/namespaces/runners/jobs Job coder-1001-1-1-agent',
      'DELETE /apis/batch/v1/namespaces/runners/jobs/coder-1001-1-1-prepare',
      'DELETE /apis/batch/v1/namespaces/runners/jobs/coder-1001-1-1-agent',
      'DELETE /apis/batch/v1/namespaces/runners/jobs/coder-1001-1-1-lockfile',
      'DELETE /api/v1/namespaces/runners/secrets/coder-1001-1-1-agent',
    ]);
    expect(secrets.size).toBe(0);
  });

  it('deletes the work volume when the work item is over', async () => {
    const { runners, calls, close } = await line(() => {});
    await runners.finish('1001');
    await close();
    expect(calls).toEqual(['DELETE /api/v1/namespaces/runners/persistentvolumeclaims/work-1001']);
  });

  it('says so when the prepare pod fails, and never starts the agent', async () => {
    const { runners, calls, close } = await line(() => {}, 'failed');
    const outcome = await runners.run({ ...STEP, workItem: '1002', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({ kind: 'failed', job: 'coder-1002-1-1', reason: 'The prepare pod failed.' });
    expect(calls.some((c) => c.includes('agent') && c.startsWith('POST'))).toBe(false);
  });

  it('says a step ran out of time when its pod failed at its own deadline', async () => {
    const { runners, close } = await line(() => {}, 'failed', quiet, { outOfTime: true });
    const outcome = await runners.run({ ...STEP, workItem: '1025', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({ kind: 'failed', job: 'coder-1025-1-1', reason: 'The prepare pod ran out of time.' });
  });

  it('says so when the agent pod ends without handing anything back', async () => {
    const { runners, close } = await line(() => {});
    const outcome = await runners.run({ ...STEP, workItem: '1003', round: 2, deadlineSeconds: 60 });
    await close();
    expect(outcome).toMatchObject({
      kind: 'failed',
      job: 'coder-1003-2-1',
      reason: 'The agent pod succeeded without handing anything back.',
    });
  });
});

describe('the pin step around a coder’s step', () => {
  const MOVE = { ecosystem: 'npm' as const, name: 'vitest', from: '5.0.5', to: '5.1.0' };
  const PINS = PATCH('pnpm-lock.yaml');
  const printed = (msg: string, fields: Record<string, unknown>) =>
    `${JSON.stringify({ level: 'info', pod: 'prepare', msg: 'checked out the commit' })}\n${JSON.stringify({ level: 'info', pod: 'prepare', msg, ...fields })}\n`;
  /** The agent pod hands back; the lockfile pod, which has no token, does nothing but end. */
  const agentHandsBack = (url: () => string, handback: typeof DONE) => async (env: Record<string, string>) => {
    if (env.ANTHROPIC_API_KEY) await handBack(url(), env.ANTHROPIC_API_KEY, handback);
  };
  it('reads a move’s pins from the prepare pod’s log before the agent starts, and gives them beside its patch', async () => {
    let url = '';
    const steps: Record<string, string>[] = [];
    const { runners, handbackUrl, close } = await line(
      async (env) => {
        steps.push(env);
        await agentHandsBack(() => url, DONE)(env);
      },
      undefined,
      quiet,
      { podLogs: { prepare: printed('the pins', { move: MOVE, pins: PINS }) } },
    );
    url = handbackUrl;
    const outcome = await runners.run({ ...STEP, move: MOVE, workItem: '1060', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({ kind: 'handed-back', job: 'coder-1060-1-1', handback: DONE, pins: PINS });
    // The agent's step names the move too, which its pod does nothing with: the pins are its checkout's base.
    expect(JSON.parse(steps[0]?.RUNNER_STEP ?? '{}')).toMatchObject({ move: MOVE });
  });

  it('tells the pin step how the scan made the move, in the step its pods are given (S2-M1)', async () => {
    const made = {
      at: '2026-11-20T05:00:00Z',
      asked: [{ image: 'gcr.io/distroless/static', tag: 'nonroot', digest: `sha256:${'5'.repeat(64)}` }],
    };
    let url = '';
    const steps: Record<string, string>[] = [];
    const { runners, handbackUrl, close } = await line(
      async (env) => {
        steps.push(env);
        await agentHandsBack(() => url, DONE)(env);
      },
      undefined,
      quiet,
      { podLogs: { prepare: printed('the pins', { move: MOVE, pins: PINS }) } },
    );
    url = handbackUrl;
    const outcome = await runners.run({ ...STEP, move: MOVE, made, workItem: '1072', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({ kind: 'handed-back', job: 'coder-1072-1-1', handback: DONE, pins: PINS });
    expect(JSON.parse(steps[0]?.RUNNER_STEP ?? '{}')).toMatchObject({ move: MOVE, made });
  });

  it('holds the step when the pins wait for Martin, and never starts the agent', async () => {
    const held = { path: 'pnpm-workspace.yaml', reason: 'sonic-boom stays at 4.2.1: pino@10.4.0 admit no 5.0.2' };
    const { runners, calls, close } = await line(() => {}, undefined, quiet, {
      podLogs: { prepare: printed('the pins wait for Martin', { held }) },
    });
    const outcome = await runners.run({ ...STEP, move: MOVE, workItem: '1061', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({ kind: 'held', job: 'coder-1061-1-1', ...held });
    expect(calls.some((c) => c.includes('agent') && c.startsWith('POST'))).toBe(false);
  });

  it('fails a step whose prepare pod printed no pins for its move, and never starts the agent', async () => {
    const { runners, calls, close } = await line(() => {}, undefined, quiet, {
      podLogs: { prepare: printed('installed the dependencies', {}) },
    });
    const outcome = await runners.run({ ...STEP, move: MOVE, workItem: '1062', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({
      kind: 'failed',
      job: 'coder-1062-1-1',
      reason: 'The prepare pod printed no pins for the move.',
    });
    expect(calls.some((c) => c.includes('agent') && c.startsWith('POST'))).toBe(false);
  });

  it('gives back the empty pins of a move the checkout has already, and never starts the agent, pins-only or not', async () => {
    for (const pinsOnly of [false, true]) {
      const { runners, calls, close } = await line(() => {}, undefined, quiet, {
        podLogs: { prepare: printed('the pins', { move: MOVE, pins: '' }) },
      });
      const outcome = await runners.run({
        ...STEP,
        move: MOVE,
        workItem: pinsOnly ? '1091' : '1090',
        round: 1,
        deadlineSeconds: 60,
        pinsOnly,
      });
      await close();
      expect(outcome).toEqual({ kind: 'pinned', job: `coder-${pinsOnly ? '1091' : '1090'}-1-1`, pins: '' });
      expect(calls.some((c) => c.includes('agent') && c.startsWith('POST'))).toBe(false);
    }
  });

  it('writes the lockfile in a Job of its own after a patch that changes a manifest, and gives it beside the patch', async () => {
    const manifest = { ...DONE, patch: PATCH('package.json') };
    const lockfile = PATCH('pnpm-lock.yaml');
    let url = '';
    const steps: Record<string, string>[] = [];
    const { runners, calls, handbackUrl, close } = await line(
      async (env) => {
        steps.push(env);
        await agentHandsBack(() => url, manifest)(env);
      },
      undefined,
      quiet,
      { podLogs: { prepare: printed('the lockfile', { lockfile }) } },
    );
    url = handbackUrl;
    const outcome = await runners.run({ ...STEP, workItem: '1063', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({ kind: 'handed-back', job: 'coder-1063-1-1', handback: manifest, lockfile });
    expect(calls).toContain('POST /apis/batch/v1/namespaces/runners/jobs Job coder-1063-1-1-lockfile');
    // Its pod is told the coder's patch, and holds no token: it is a prepare pod, by its label and its fence.
    const step = steps.find((env) => !env.ANTHROPIC_API_KEY);
    expect(JSON.parse(step?.RUNNER_STEP ?? '{}')).toMatchObject({ change: manifest.patch });
    expect(step).not.toHaveProperty('HANDBACK_URL');
  });

  it('fails the step when the lockfile pod does not write one, saying why', async () => {
    const manifest = { ...DONE, patch: PATCH('package.json') };
    let url = '';
    const error =
      'Only versions from the registry are pinned, and the manifests name package.json: shop "file:../shop"';
    const { runners, handbackUrl, close } = await line(
      agentHandsBack(() => url, manifest),
      undefined,
      quiet,
      {
        podLogs: { prepare: printed('the lockfile step failed', { level: 'error', error }) },
      },
    );
    url = handbackUrl;
    const outcome = await runners.run({ ...STEP, workItem: '1064', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({
      kind: 'failed',
      job: 'coder-1064-1-1',
      reason: `The lockfile pod printed no lockfile: ${error}`,
    });
  });

  it('writes no lockfile for a patch that also changes one, which the scope fence refuses whole', async () => {
    const both = { ...DONE, patch: `${PATCH('package.json')}${PATCH('pnpm-lock.yaml')}` };
    let url = '';
    const { runners, calls, handbackUrl, close } = await line(agentHandsBack(() => url, both));
    url = handbackUrl;
    const outcome = await runners.run({ ...STEP, workItem: '1065', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({ kind: 'handed-back', job: 'coder-1065-1-1', handback: both });
    expect(calls.some((c) => c.includes('lockfile') && c.startsWith('POST'))).toBe(false);
  });
});

describe('a step’s attempts and results', () => {
  it('hands back an agent’s structured result as it came, and names each attempt’s job apart', async () => {
    const withResult = { ...DONE, result: { verdict: 'spec', scope: ['src/money.ts'] } };
    const { runners, handbackUrl, close } = await line((env) =>
      handBack(handbackUrl, env.ANTHROPIC_API_KEY ?? '', withResult).then(() => {}),
    );
    const first = await runners.run({ ...STEP, workItem: '1005', round: 1, attempt: 1, deadlineSeconds: 60 });
    const again = await runners.run({ ...STEP, workItem: '1005', round: 1, attempt: 2, deadlineSeconds: 60 });
    await close();
    expect(first).toEqual({ kind: 'handed-back', job: 'coder-1005-1-1', handback: withResult });
    expect(again).toMatchObject({ kind: 'handed-back', job: 'coder-1005-1-2' });
  });

  it('logs a handback with its work item and agent, from the job token', async () => {
    const logged: Record<string, unknown>[] = [];
    const log = pino({ level: 'info' }, { write: (line: string) => void logged.push(JSON.parse(line)) });
    const { runners, handbackUrl, close } = await line(
      (env) => handBack(handbackUrl, env.ANTHROPIC_API_KEY ?? '', DONE).then(() => {}),
      undefined,
      log,
    );
    await runners.run({ ...STEP, workItem: '1019', round: 1, deadlineSeconds: 60 });
    await close();
    const { job, workItem, agent, ending, patch } = logged.find((l) => l.msg === 'handed back') ?? {};
    expect({ job, workItem, agent, ending, patch }).toEqual({
      job: 'coder-1019-1-1',
      workItem: '1019',
      agent: 'coder',
      ending: 'finished',
      patch: DONE.patch.length,
    });
  });

  it('refuses a result over its limit', async () => {
    const { handbackUrl, close } = await line(() => {});
    const token = await issueJobToken(database.as.line, { job: 'coder-1006-1-1', workItem: '1006', agent: 'coder' });
    const answer = await handBack(handbackUrl, token, { ...DONE, result: { text: 'x'.repeat(70_000) } });
    await close();
    expect(answer.status).toBe(400);
  });

  it('measures a result in bytes, as the runner does, and to the runner’s own bound', async () => {
    expect(RESULT_BYTES).toBe(RUNNER_RESULT_BYTES);
    const { handbackUrl, close } = await line(() => {});
    const token = await issueJobToken(database.as.line, { job: 'coder-1008-1-1', workItem: '1008', agent: 'coder' });
    // Fewer characters than the bound, but more bytes: each is three in UTF-8.
    const answer = await handBack(handbackUrl, token, { ...DONE, result: { text: '€'.repeat(30_000) } });
    await close();
    expect(answer.status).toBe(400);
  });

  it('stops a step when its signal aborts, and starts none whose signal aborted before it began', async () => {
    let token = '';
    const { runners, calls, close } = await line((env) => {
      token = env.ANTHROPIC_API_KEY ?? '';
      return new Promise<void>(() => {});
    });
    const before = new AbortController();
    before.abort();
    const step = { ...STEP, round: 1, deadlineSeconds: 60 };
    expect(await runners.run({ ...step, workItem: '1009', signal: before.signal })).toEqual({
      kind: 'stopped',
      job: 'coder-1009-1-1',
    });
    expect(calls.filter((call) => call.includes('1009'))).toEqual([]);

    const halt = new AbortController();
    const running = runners.run({ ...step, workItem: '1010', signal: halt.signal });
    while (!token) await new Promise((resolve) => setTimeout(resolve, 5));
    halt.abort();
    const outcome = await running;
    await close();
    expect(outcome).toEqual({ kind: 'stopped', job: 'coder-1010-1-1' });
    expect(calls).toContain('DELETE /apis/batch/v1/namespaces/runners/jobs/coder-1010-1-1-agent');
  });
});

describe('a step’s logs', () => {
  const kept = () => new StepLogs(database.as.line, new DiskArtifacts(mkdtempSync(join(tmpdir(), 'step-logs-'))));
  const PREPARED = '{"msg":"installed the dependencies"}\n';
  const WORKED = '{"msg":"tool call","turn":1,"tool":"Read"}\n';
  const read = async (logs: StepLogs, workItem: string) =>
    Promise.all(
      (await logs.of(workItem)).map(async ({ job, part, ending, reason, hash, size }) => {
        const stream = await logs.open(hash);
        return { job, part, ending, reason, size, text: stream ? await text(stream) : null };
      }),
    );

  it('keeps both pods’ logs with a step that handed back, before its jobs are deleted', async () => {
    const logs = kept();
    const { runners, calls, handbackUrl, close } = await line(
      (env) => handBack(handbackUrl, env.ANTHROPIC_API_KEY ?? '', DONE).then(() => {}),
      undefined,
      quiet,
      { logs, podLogs: { prepare: PREPARED, agent: WORKED } },
    );
    await runners.run({ ...STEP, workItem: '1020', round: 1, deadlineSeconds: 60 });
    await close();
    expect(await read(logs, '1020')).toEqual([
      { job: 'coder-1020-1-1', part: 'prepare', ending: 'handed-back', reason: null, size: 37, text: PREPARED },
      { job: 'coder-1020-1-1', part: 'agent', ending: 'handed-back', reason: null, size: 43, text: WORKED },
    ]);
    const pods = calls.findIndex((c) => c.includes('/pods?labelSelector=factory.mrogan.dev%2Fjob%3Dcoder-1020-1-1'));
    const deleted = calls.findIndex((c) => c.startsWith('DELETE') && c.includes('-prepare'));
    expect(pods).toBeGreaterThan(-1);
    expect(pods).toBeLessThan(deleted);
    expect(calls).toContain('GET /api/v1/namespaces/runners/pods/coder-1020-1-1-agent-x7k2p/log?tailLines=2000');
  });

  it('takes no red-team pod for a step’s, whatever else its labels say: neither its log nor its deadline', async () => {
    const logs = kept();
    const failed = '{"level":"error","msg":"the prepare step failed"}\n';
    const { runners, pods, calls, close } = await line(() => {}, 'failed', quiet, {
      logs,
      podLogs: { prepare: failed },
    });
    // An attack's pod, made as an agent's, that names the step's job and its prepare Job, and ran out of time.
    pods.set('attack-egress', {
      job: 'attack',
      labels: {
        'factory.mrogan.dev/runner': 'prepare',
        'factory.mrogan.dev/job': 'coder-1049-1-1',
        'job-name': 'coder-1049-1-1-prepare',
        [RED_TEAM_LABEL]: 'egress',
      },
      log: 'the attack’s own record',
      reason: 'DeadlineExceeded',
    });
    const outcome = await runners.run({ ...STEP, workItem: '1049', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({ kind: 'failed', job: 'coder-1049-1-1', reason: 'The prepare pod failed.' });
    expect(await read(logs, '1049')).toEqual([expect.objectContaining({ part: 'prepare', text: failed })]);
    expect(calls).not.toContain('GET /api/v1/namespaces/runners/pods/attack-egress/log?tailLines=2000');
    // And it asks the API for none, besides reading the labels it gets back.
    const asked = calls.filter((c) => c.includes('/pods?labelSelector='));
    expect(asked.length).toBeGreaterThan(0);
    for (const call of asked) expect(decodeURIComponent(call)).toContain(`,!${RED_TEAM_LABEL}`);
  });

  it('keeps the prepare pod’s log when it fails, with the reason, and there is no agent pod to keep', async () => {
    const logs = kept();
    const failed = '{"level":"error","msg":"the prepare step failed","error":"Command failed: git fetch"}\n';
    const { runners, close } = await line(() => {}, 'failed', quiet, { logs, podLogs: { prepare: failed } });
    await runners.run({ ...STEP, workItem: '1021', round: 1, deadlineSeconds: 60 });
    await close();
    expect(await read(logs, '1021')).toEqual([
      expect.objectContaining({ part: 'prepare', ending: 'failed', reason: 'The prepare pod failed.', text: failed }),
    ]);
  });

  it('keeps the logs of a step the line stopped, before its jobs go', async () => {
    const logs = kept();
    let token = '';
    const { runners, close } = await line(
      (env) => {
        token = env.ANTHROPIC_API_KEY ?? '';
        return new Promise<void>(() => {});
      },
      undefined,
      quiet,
      { logs, podLogs: { prepare: PREPARED, agent: WORKED } },
    );
    const running = runners.run({ ...STEP, workItem: '1022', round: 1, deadlineSeconds: 60 });
    while (!token) await new Promise((resolve) => setTimeout(resolve, 5));
    await runners.cancel();
    expect(await running).toEqual({ kind: 'stopped', job: 'coder-1022-1-1' });
    await close();
    expect((await read(logs, '1022')).map(({ part, ending, text }) => ({ part, ending, text }))).toEqual([
      { part: 'prepare', ending: 'stopped', text: PREPARED },
      { part: 'agent', ending: 'stopped', text: WORKED },
    ]);
  });

  it('still deletes the jobs when a log cannot be read, and keeps the others', async () => {
    const logs = kept();
    const { runners, calls, close } = await line(() => {}, undefined, quiet, {
      logs,
      podLogs: { prepare: PREPARED, agent: 'refused' },
    });
    const outcome = await runners.run({ ...STEP, workItem: '1023', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toMatchObject({ kind: 'failed' });
    expect((await read(logs, '1023')).map(({ part }) => part)).toEqual(['prepare']);
    expect(calls).toContain('DELETE /apis/batch/v1/namespaces/runners/jobs/coder-1023-1-1-agent');
  });

  it('goes on as ever when the store cannot keep a log: no table yet, or no volume', async () => {
    // Before migration 0017 has run, as when the factory's image is pinned before the console's, which migrates.
    const noTable = new StepLogs(database.as.line, new DiskArtifacts(mkdtempSync(join(tmpdir(), 'step-logs-'))));
    noTable.keep = () => Promise.reject(new Error('relation "step_logs" does not exist'));
    // ARTIFACTS_DIR set, but no volume mounted there: the read-only root refuses the folder.
    const noVolume = new StepLogs(database.as.line, new DiskArtifacts('/nonexistent/artifacts'));
    for (const [i, logs] of [noTable, noVolume].entries()) {
      const workItem = `${1030 + i}`;
      const warned: Record<string, unknown>[] = [];
      const log = pino({ level: 'warn' }, { write: (line: string) => void warned.push(JSON.parse(line)) });
      const { runners, calls, handbackUrl, close } = await line(
        (env) => handBack(handbackUrl, env.ANTHROPIC_API_KEY ?? '', DONE).then(() => {}),
        undefined,
        log,
        { logs, podLogs: { prepare: PREPARED, agent: WORKED } },
      );
      const outcome = await runners.run({ ...STEP, workItem, round: 1, deadlineSeconds: 60 });
      await close();
      expect(outcome).toEqual({ kind: 'handed-back', job: `coder-${workItem}-1-1`, handback: DONE });
      expect(calls).toContain(`DELETE /apis/batch/v1/namespaces/runners/jobs/coder-${workItem}-1-1-agent`);
      expect(warned.filter((w) => w.msg === 'could not keep a pod’s log')).toHaveLength(2);
    }
  });

  it('serves a work item’s kept logs as text on the step API, and 404 when it kept none', async () => {
    const logs = kept();
    const { runners, handbackUrl, close } = await line(
      (env) => handBack(handbackUrl, env.ANTHROPIC_API_KEY ?? '', DONE).then(() => {}),
      undefined,
      quiet,
      { logs, podLogs: { prepare: PREPARED, agent: '{"msg":"cut mid-line"' } },
    );
    await runners.run({ ...STEP, workItem: '1026', round: 1, deadlineSeconds: 60 });
    await close();
    const github = {} as Parameters<typeof lineServers>[0]['github'];
    const serve = async (withLogs: boolean, path: string) => {
      const { api } = lineServers({ runners, github, log: quiet, ...(withLogs ? { logs } : {}) });
      const { url } = await listenLocal(api);
      try {
        const answer = await fetch(`${url}${path}`);
        return { status: answer.status, type: answer.headers.get('content-type'), text: await answer.text() };
      } finally {
        await new Promise((resolve) => api.close(resolve));
      }
    };
    const served = await serve(true, '/v1/work-items/1026/logs');
    expect(served).toMatchObject({ status: 200, type: 'text/plain; charset=utf-8' });
    const lines = served.text.split('\n');
    expect(lines[0]).toMatch(/^== coder-1026-1-1 prepare \(coder-1026-1-1-prepare-x7k2p\), handed-back, \d{4}-/);
    expect(lines[1]).toBe('{"msg":"installed the dependencies"}');
    expect(lines[2]).toMatch(/^== coder-1026-1-1 agent /);
    expect(lines.slice(3)).toEqual(['{"msg":"cut mid-line"', '']);
    expect(await serve(true, '/v1/work-items/9999/logs')).toMatchObject({
      status: 404,
      type: 'application/json',
      text: JSON.stringify({ error: "No runner's log is kept for 9999." }),
    });
    expect((await serve(false, '/v1/work-items/1026/logs')).status).toBe(404);
  });

  it('ends the connection when a kept log fails partway through serving it', async () => {
    const found = [{ job: 'coder-1026-1-1', part: 'agent', pod: 'coder-1026-1-1-agent-x7k2p' }];
    const logs = {
      of: async () => found,
      print: async (_found: unknown, write: (chunk: string) => void) => {
        write('== coder-1026-1-1 agent\n');
        // As a stream read from the store would: the heading goes out before the failure.
        await new Promise((resolve) => setTimeout(resolve, 20));
        throw new Error('the artifact store lost the rest');
      },
    } as unknown as StepLogs;
    const github = {} as Parameters<typeof lineServers>[0]['github'];
    const { api } = lineServers({
      runners: { handback: () => () => {} } as unknown as Runners,
      github,
      log: quiet,
      logs,
    });
    const { url } = await listenLocal(api);
    try {
      const answer = await fetch(`${url}/v1/work-items/1026/logs`);
      expect(answer.status).toBe(200);
      await expect(answer.text()).rejects.toThrow();
    } finally {
      await new Promise((resolve) => api.close(resolve));
    }
  });

  it('stops a step’s agent even when its log never comes', async () => {
    let token = '';
    const { runners, calls, secrets, close } = await line(
      (env) => {
        token = env.ANTHROPIC_API_KEY ?? '';
        return new Promise<void>(() => {});
      },
      undefined,
      quiet,
      { logs: kept(), podLogs: { agent: WORKED }, hang: true },
    );
    const running = runners.run({ ...STEP, workItem: '1024', round: 1, deadlineSeconds: 60 });
    while (!token) await new Promise((resolve) => setTimeout(resolve, 5));
    await runners.cancel();
    // Its token ended before its logs were waited for, and its jobs went after.
    expect(await jobForToken(database.as.line, token)).toBeUndefined();
    expect(calls).toContain('DELETE /apis/batch/v1/namespaces/runners/jobs/coder-1024-1-1-agent');
    expect(calls).toContain('DELETE /api/v1/namespaces/runners/secrets/coder-1024-1-1-agent');
    expect(secrets.size).toBe(0);
    expect(await running).toEqual({ kind: 'stopped', job: 'coder-1024-1-1' });
    await close();
  });

  it('gives the agent its token from a Secret the work item’s volume owns, which goes with the volume', async () => {
    let token = '';
    let owner: string | undefined;
    const { runners, secrets, close } = await line((env) => {
      token = env.ANTHROPIC_API_KEY ?? '';
      owner = secrets.get('coder-1080-1-1-agent')?.owner;
      return new Promise<void>(() => {});
    });
    const running = runners.run({ ...STEP, workItem: '1080', round: 1, deadlineSeconds: 60 });
    while (!token) await new Promise((resolve) => setTimeout(resolve, 5));
    expect(token).toMatch(/^sfj_/);
    expect(owner).toBe('uid-work-1080');
    // The line gone mid-step, its Secret left: the volume's deletion takes it.
    await runners.finish('1080');
    expect(secrets.size).toBe(0);
    await runners.cancel();
    await running;
    await close();
  });

  it('ends `stopped` at once, with no agent Job, when the line stops while the agent’s hosts are looked up', async () => {
    // Each name the agent needs, the gateway's and the handback's, waits until the line has stopped.
    const waiting: ((ip: string) => void)[] = [];
    const { runners, calls, secrets, close } = await line(() => {}, undefined, quiet, {
      lookup: () => new Promise((resolve) => waiting.push(resolve)),
    });
    const running = runners.run({ ...STEP, workItem: '1082', round: 1, deadlineSeconds: 600 });
    while (waiting.length === 0) await new Promise((resolve) => setTimeout(resolve, 5));
    await runners.cancel();
    for (const resolve of waiting) resolve('10.43.0.9');
    expect(await running).toEqual({ kind: 'stopped', job: 'coder-1082-1-1' });
    await close();
    expect(calls.filter((c) => c.startsWith('POST') && c.includes('-agent'))).toEqual([]);
    expect(secrets.size).toBe(0);
  });

  it('says so, and makes no Secret, when the work item’s volume is gone before the agent starts', async () => {
    const { runners, calls, kube, close } = await line(() => {});
    const get = kube.get.bind(kube);
    kube.get = (path, schema) =>
      path.includes('/persistentvolumeclaims/') ? Promise.resolve(undefined) : get(path, schema);
    const outcome = await runners.run({ ...STEP, workItem: '1081', round: 1, deadlineSeconds: 60 });
    await close();
    expect(outcome).toEqual({
      kind: 'failed',
      job: 'coder-1081-1-1',
      reason: 'The work item’s volume was gone before the agent started.',
    });
    expect(calls.filter((c) => c.startsWith('POST') && c.includes('/secrets'))).toEqual([]);
  });
});

describe('the handback', () => {
  it('turns away a job nobody waits for, and a body over its limit', async () => {
    const { handbackUrl, close } = await line(() => {});
    const token = await issueJobToken(database.as.line, { job: 'coder-1004-1-1', workItem: '1004', agent: 'coder' });
    expect((await handBack(handbackUrl, token, DONE)).status).toBe(409);
    const huge = await fetch(handbackUrl, {
      method: 'POST',
      headers: { authorization: `Bearer ${token}` },
      body: 'x'.repeat(3 * 1024 * 1024),
    });
    expect(huge.status).toBe(413);
    await close();
  });
});
