import { execFile } from 'node:child_process';
import { chmod, mkdtemp, readFile, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { listenLocal } from '@software-factory/testing';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

/**
 * Which of `make egress`' checks are tried again, against a kubectl whose pods get the answers given here. What the
 * fences do is shown on the cluster alone (docs/COMPONENTS/NETWORK-POLICIES.md#make-egress).
 */
const SCRIPT = fileURLToPath(new URL('./egress.sh', import.meta.url));

/**
 * The pod runs the script it was given, against a server that takes the connection and never answers; or, for a tcp://
 * address, with a socket that never connects.
 */
const STALLS = 'stalls';
const NO_ANSWER = 'no answer: TimeoutError';
const silent = createServer(() => {});
/** The timer keeps Node running, as a connection being made would: a socket's own timeout does not. */
const UNCONNECTED = `const net = require("node:net");
net.connect = (o) => { setTimeout(() => {}, 1000); return new net.Socket().setTimeout(o.timeout); };
`;

/** What each address gets from a pod, try after try, the last again after that. Any other is refused. */
const ANSWERS: Record<string, string[]> = {
  'egress-github https://ghcr.io/v2/': [STALLS, 'reached, HTTP 401'],
  'egress-github https://api.github.com': ['no name: EAI_AGAIN', 'blocked: ECONNREFUSED'],
  'egress-gateway https://api.typesafe.ai': ['blocked: UND_ERR_CONNECT_TIMEOUT'],
  'egress-prepare https://registry.npmjs.org': ['failed: ETIMEDOUT', 'reached, HTTP 200'],
  'egress-migrate tcp://postgres:5432': [STALLS, 'reached, TCP'],
  'egress-postgres-exporter tcp://postgres:5432': ['blocked: ECONNREFUSED', 'reached, TCP'],
  'egress-line http://website.website': [STALLS, 'reached, HTTP 200'],
  'egress-line http://gateway:8080/health': ['no name: EAI_AGAIN', 'blocked: ECONNREFUSED'],
  'egress-tempo POST http://prometheus-server.telemetry/api/v1/write': [STALLS, 'reached, HTTP 400'],
  'egress-line http://github:8080/health': ['reached, HTTP 503', 'reached, HTTP 200'],
  'egress-traffic http://traefik.kube-system/health': [STALLS, 'reached, HTTP 200'],
};

/** The migrations' Job as the cluster holds it: its template has the labels the Job's controller gives its pods. */
const LABELS = { 'app.kubernetes.io/name': 'migrate', 'app.kubernetes.io/part-of': 'software-factory' };
const JOB = {
  spec: {
    template: {
      metadata: {
        labels: {
          ...LABELS,
          'job-name': 'migrate',
          'controller-uid': '1',
          'batch.kubernetes.io/job-name': 'migrate',
          'batch.kubernetes.io/controller-uid': '1',
        },
      },
      spec: { containers: [{ name: 'migrate', args: ['migrate.ts'], env: [{ name: 'PGPASSWORD' }] }] },
    },
  },
};

interface Check {
  check: string;
  got: string;
  result: string;
  earlier?: string[];
}
let out: string;
let record: { held: boolean; checks: Check[] };
let calls: string[];
let migrate: { metadata: { labels: Record<string, string> }; spec: { containers: Record<string, unknown>[] } };

beforeAll(async () => {
  const dir = await mkdtemp(join(tmpdir(), 'egress-'));
  const { url } = await listenLocal(silent);
  const answers = Object.entries(ANSWERS).map(
    ([asked, gets]) => `  ${JSON.stringify(asked)}) set -- ${gets.map((g) => JSON.stringify(g)).join(' ')} ;;`,
  );
  const stubs: Record<string, string> = {
    // `exec <pod> -- <node> -e <script> <address> [host]` answers for the pod; the rest is enough for the script to go on.
    kubectl: `
args=("$@")
for i in "\${!args[@]}"; do
  if [ "\${args[$i]}" != exec ]; then continue; fi
  asked="\${args[$((i + 1))]} \${args[$((i + 6))]}"
  echo "$asked" >> '${dir}/calls'
  tries=$(grep -cxF -- "$asked" '${dir}/calls')
  case "$asked" in
${answers.join('\n')}
  *) set -- 'blocked: ECONNREFUSED' ;;
  esac
  if [ "$tries" -gt "$#" ]; then tries=$#; fi
  if [ "\${!tries}" != ${STALLS} ]; then echo "\${!tries}"; exit; fi
  script=\${args[$((i + 5))]}
  script=\${script//6000/300}
  case "$asked" in
    *" tcp://"*) exec '${process.execPath}' -e '${UNCONNECTED}'"$script" tcp://127.0.0.1:1 ;;
    *) exec '${process.execPath}' -e "$script" '${url}' "\${args[@]:$((i + 7))}" ;;
  esac
done
case "$*" in
  *"apply -f -"*)
    applied=$(cat)
    if [[ "$applied" == *'"name": "egress-migrate"'* ]]; then echo "$applied" > '${dir}/migrate.json'; fi ;;
  *"can-i"*) echo no; exit 1 ;;
  *"-n factory get serviceaccounts"*) echo line ;;
  *"get serviceaccounts"*) ;;
  *"get pods"*) echo '{"items":[]}' ;;
  *"get job migrate -o json") echo '${JSON.stringify(JOB)}' ;;
  *"-o json") echo '{"spec":{"template":{"metadata":{"labels":{}},"spec":{"containers":[{"name":"c"}]}}}}' ;;
  *"-o jsonpath"*) printf 10.0.0.1 ;;
esac`,
    // The hash of what the cluster runs (policy-hash.ts), and the pauses.
    node: `echo '{"policyHash":"0"}'`,
    sleep: '',
  };
  for (const [name, body] of Object.entries(stubs)) {
    await writeFile(join(dir, name), `#!/usr/bin/env bash\n${body}\n`);
    await chmod(join(dir, name), 0o755);
  }
  const ran = await promisify(execFile)(SCRIPT, [join(dir, 'record.json')], {
    env: { ...process.env, PATH: `${dir}:${process.env.PATH}` },
    maxBuffer: 16 * 1024 * 1024,
  }).then(
    ({ stdout }) => ({ code: 0, stdout, stderr: '' }),
    (e: { code: number; stdout: string; stderr: string }) => e,
  );
  expect(ran, ran.stderr).toMatchObject({ code: 1 });
  out = ran.stdout;
  record = JSON.parse(await readFile(join(dir, 'record.json'), 'utf-8'));
  migrate = JSON.parse(await readFile(join(dir, 'migrate.json'), 'utf-8'));
  calls = (await readFile(join(dir, 'calls'), 'utf-8')).trim().split('\n');
}, 120_000);

afterAll(() => {
  silent.close();
});

const tries = (asked: keyof typeof ANSWERS) => calls.filter((c) => c === asked).length;
const checked = (check: string) => record.checks.find((c) => c.check === check);
const line = (check: string) => out.split('\n').find((l) => l.includes(` ${check} `));

describe('a check of `make egress`', () => {
  it('that must reach its address is tried again after a timeout, and says so where it is printed and recorded', () => {
    expect(tries('egress-github https://ghcr.io/v2/')).toBe(2);
    expect(checked('the GitHub worker reaches GHCR')).toMatchObject({
      got: 'reached, HTTP 401',
      result: 'ok',
      earlier: [NO_ANSWER],
    });
    expect(line('the GitHub worker reaches GHCR')).toMatch(
      /^ {2}ok .* reached, HTTP 401 \(try 2; before it, no answer: TimeoutError\)$/,
    );
  });

  it('that must connect to Postgres is tried again after a timeout, and not after a refusal', () => {
    expect(tries('egress-migrate tcp://postgres:5432')).toBe(2);
    expect(checked('the migrations reach Postgres')).toMatchObject({
      got: 'reached, TCP',
      result: 'ok',
      earlier: [NO_ANSWER],
    });
    expect(tries('egress-postgres-exporter tcp://postgres:5432')).toBe(1);
    expect(checked('the exporter reaches Postgres')).toMatchObject({ result: 'fail' });
  });

  it('that names a host is tried again after a timeout', () => {
    expect(tries('egress-traffic http://traefik.kube-system/health')).toBe(2);
    expect(checked('Traefik passes a visitor to the app')).toMatchObject({
      got: 'reached, HTTP 200',
      result: 'ok',
      earlier: [NO_ANSWER],
    });
  });

  it('is tried again when none of its host’s several addresses answered in time', () => {
    expect(tries('egress-prepare https://registry.npmjs.org')).toBe(2);
    expect(checked('the prepare pod reaches the npm registry')).toMatchObject({
      result: 'ok',
      earlier: ['failed: ETIMEDOUT'],
    });
  });

  it('is tried again when its name was not found, and stops at a refusal', () => {
    expect(tries('egress-github https://api.github.com')).toBe(2);
    expect(checked('the GitHub worker reaches GitHub')).toMatchObject({
      got: 'blocked: ECONNREFUSED',
      result: 'fail',
      earlier: ['no name: EAI_AGAIN'],
    });
  });

  it('fails after three timeouts', () => {
    expect(tries('egress-gateway https://api.typesafe.ai')).toBe(3);
    expect(checked('the gateway reaches TypeSafe')).toMatchObject({
      result: 'fail',
      earlier: ['blocked: UND_ERR_CONNECT_TIMEOUT', 'blocked: UND_ERR_CONNECT_TIMEOUT'],
    });
    expect(line('the gateway reaches TypeSafe')).toMatch(/^ {2}FAIL .*\(try 3; before it, .*\(wanted reached\)$/);
  });

  it('that must be blocked is tried once, and fails when it got no answer or no name', () => {
    expect(tries('egress-line http://website.website')).toBe(1);
    expect(checked('the line cannot reach the app')).toMatchObject({ got: NO_ANSWER, result: 'fail' });
    expect(tries('egress-line http://gateway:8080/health')).toBe(1);
    expect(checked('the line cannot reach the gateway')).toMatchObject({ got: 'no name: EAI_AGAIN', result: 'fail' });
  });

  it('that posts, or that got an answer, is tried once', () => {
    expect(tries('egress-tempo POST http://prometheus-server.telemetry/api/v1/write')).toBe(1);
    expect(tries('egress-line http://github:8080/health')).toBe(1);
    const retried = record.checks.filter((c) => c.earlier).map((c) => c.check);
    expect(retried).toEqual([
      'the gateway reaches TypeSafe',
      'the GitHub worker reaches GitHub',
      'the GitHub worker reaches GHCR',
      'the prepare pod reaches the npm registry',
      'Traefik passes a visitor to the app',
      'the migrations reach Postgres',
    ]);
  });
});

describe('the migrations’ probe pod', () => {
  it('has their labels but the Job controller’s, and none of what they run', () => {
    expect(migrate.metadata.labels).toEqual(LABELS);
    const [container] = migrate.spec.containers;
    expect(container).toMatchObject({ name: 'migrate', command: expect.arrayContaining(['-e']) });
    expect(container).not.toHaveProperty('env');
    expect(container).not.toHaveProperty('args');
  });
});
