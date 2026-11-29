/**
 * Proves `ci:one-gateway` (policy/guardrails.ts, spec 6 guardrail 6), with credentials.test.ts and
 * runner-fences.test.ts: the agent pod a runner starts holds its job token, never a model's key, and calls the gateway.
 * Martin's (CODEOWNERS), as every file here is: a change to what they assert is a change to the proof.
 */
import { describe, expect, it } from 'vitest';
import { agentJob, agentSecret, prepareJob } from '../../src/runners/jobs.ts';
import { STEP } from '../runners-harness.ts';

type Env = { name: string; value?: string; valueFrom?: unknown }[];
const byName = (env: Env | undefined) => Object.fromEntries((env ?? []).map((e) => [e.name, e]));

describe('a runner’s jobs', () => {
  const names = { job: 'coder-1001-1-1', workItem: '1001' };
  const settings = {
    image: 'runner',
    deadlineSeconds: 1200,
    gatewayUrl: 'http://gateway',
    handbackUrl: 'http://line/v1/handback',
    hosts: [{ ip: '10.43.0.9', hostnames: ['gateway'] }],
  };

  it('give only the agent pod its job token, from the step’s Secret, the gateway and the handback', () => {
    const job = agentJob(names, STEP, settings);
    const agentEnv = byName(job.spec.template.spec.containers[0]?.env);
    const prepareEnv = byName(prepareJob(names, STEP, settings).spec.template.spec.containers[0]?.env);
    expect(agentEnv).toMatchObject({
      ANTHROPIC_BASE_URL: { value: 'http://gateway' },
      ANTHROPIC_API_KEY: { valueFrom: { secretKeyRef: { name: 'coder-1001-1-1-agent', key: 'token' } } },
      HANDBACK_URL: { value: 'http://line/v1/handback' },
    });
    expect(agentEnv.ANTHROPIC_API_KEY).not.toHaveProperty('value');
    expect(prepareEnv).not.toHaveProperty('ANTHROPIC_API_KEY');
    expect(JSON.parse(agentEnv.RUNNER_STEP?.value ?? '{}')).toEqual(STEP);
  });

  it('keep the token in the step’s Secret, owned by the work item’s volume, and never in a Job’s spec', () => {
    const secret = agentSecret(names, 'sfj_x', { name: 'work-1001', uid: 'u-1' });
    expect(secret.metadata).toMatchObject({
      name: 'coder-1001-1-1-agent',
      namespace: 'runners',
      ownerReferences: [{ apiVersion: 'v1', kind: 'PersistentVolumeClaim', name: 'work-1001', uid: 'u-1' }],
    });
    expect(secret).toMatchObject({ immutable: true, stringData: { token: 'sfj_x' } });
    expect(Object.keys(secret.stringData)).toEqual(['token']);
    // The Job is made with no token at all: nothing the line passes it could put one in its spec.
    expect(JSON.stringify(agentJob(names, STEP, settings))).not.toContain('sfj_');
  });
});
