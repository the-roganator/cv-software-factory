/**
 * A repository's pre-receive and post-receive hook (`hooks.ts`): reads git's ref updates from its input and asks the
 * fake GitHub about them through the gateway, by the URL `https://github.com/_sim/<pre|post>-receive/<owner>/<name>`,
 * with the pusher's token and where git keeps the pushed objects until the push is accepted. It imports only Node's
 * built-ins: it runs in whatever process pushed.
 */
import { readFileSync } from 'node:fs';
import { basename, dirname } from 'node:path';

const which = process.argv[2] === 'post-receive' ? 'post' : 'pre';
const gateway = process.env.SIM_GATEWAY;
const updates = readFileSync(0, 'utf-8')
  .split('\n')
  .filter(Boolean)
  .map((line) => {
    const [before, after, ref] = line.split(' ');
    return { before, after, ref };
  });

if (!gateway) process.exit(0);

const dir = process.cwd();
const repo = `${basename(dirname(dir))}/${basename(dir).replace(/\.git$/, '')}`;
const objectEnv: Record<string, string> = {};
for (const name of ['GIT_OBJECT_DIRECTORY', 'GIT_ALTERNATE_OBJECT_DIRECTORIES', 'GIT_QUARANTINE_PATH']) {
  const value = process.env[name];
  if (value) objectEnv[name] = value;
}
const response = await fetch(gateway, {
  method: 'POST',
  headers: {
    'content-type': 'application/json',
    'x-sim-url': `https://github.com/_sim/${which}-receive/${repo}`,
    'x-sim-token': process.env.SIM_TOKEN ?? '',
  },
  body: JSON.stringify({
    token: process.env.SIM_GIT_TOKEN || process.env.GITHUB_TOKEN || process.env.GH_TOKEN || undefined,
    updates,
    objectEnv,
  }),
});
if (which === 'post') process.exit(0);
const answer = (await response
  .json()
  .catch(() => ({ ok: false, message: `the gateway answered ${response.status}` }))) as {
  ok: boolean;
  message: string;
};
if (!answer.ok) {
  for (const line of answer.message.split('\n')) process.stderr.write(`error: ${line}\n`);
  process.exit(1);
}
