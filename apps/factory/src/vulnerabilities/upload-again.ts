/**
 * Whether the scan's results want uploading again: code scanning can record an error on one category of an upload and
 * never process those after it, and the same file sent again is most often kept whole.
 *
 *     SARIF_ID=<the upload's id> node apps/factory/src/vulnerabilities/upload-again.ts
 *
 * The step's output `again` is `true` only on an error GitHub recorded. Anything else (kept whole, still missing a
 * category, an API that does not answer) uploads nothing more, and is alerts.ts's to judge (docs/COMPONENTS/SECURITY-SCANNING.md).
 */
import { appendFileSync } from 'node:fs';
import { setTimeout as sleep } from 'node:timers/promises';
import { type Api, OURS, realApi } from './alerts.ts';

/**
 * What upload-sarif exports for each category it has sent, refusing that category again in the same job. It reads an
 * empty one as unset.
 */
const SENT = 'CODEQL_UPLOAD_SARIF_';

/** The scan's categories GitHub recorded an error on, once there is one; none once all are kept, or after five minutes. */
export async function inError(api: Api, repository: string, upload: string, wait = () => sleep(30_000)) {
  for (let tries = 10; ; tries--) {
    const { body } = await api.get(`/repos/${repository}/code-scanning/analyses?sarif_id=${upload}&per_page=100`);
    const ours = (body as { category: string; error: string }[]).filter(({ category }) => OURS.includes(category));
    const errors = ours.filter(({ error }) => error);
    if (errors.length) return errors.map(({ category, error }) => `${category} (${error})`);
    if (OURS.every((name) => ours.some(({ category }) => category === name)) || tries === 1) return [];
    await wait();
  }
}

/** The lines for `GITHUB_ENV` that let upload-sarif send every category again. */
export const cleared = (env: NodeJS.ProcessEnv) =>
  Object.keys(env)
    .filter((name) => name.startsWith(SENT))
    .map((name) => `${name}=\n`)
    .join('');

export async function main(env = process.env, api = realApi(env.GH_TOKEN ?? ''), wait?: () => Promise<void>) {
  const { GH_TOKEN, SARIF_ID, GITHUB_REPOSITORY, GITHUB_OUTPUT, GITHUB_ENV } = env;
  if (!GH_TOKEN || !SARIF_ID || !GITHUB_REPOSITORY || !GITHUB_OUTPUT || !GITHUB_ENV) {
    console.error("Usage, in a workflow's step: GH_TOKEN=<token> SARIF_ID=<the upload's id> upload-again.ts");
    return 2;
  }
  try {
    const errors = await inError(api, GITHUB_REPOSITORY, SARIF_ID, wait);
    if (!errors.length) return 0;
    console.log(`::warning::Code scanning recorded an error on ${errors.join(', ')}: the results are uploaded again.`);
    appendFileSync(GITHUB_ENV, cleared(env));
    appendFileSync(GITHUB_OUTPUT, 'again=true\n');
  } catch (error) {
    console.log(`::warning::Whether to upload again could not be read: ${(error as Error).message}`);
  }
  return 0;
}

if (import.meta.main) process.exitCode = await main();
