/**
 * The hooks every repository of the fake carries, so a `git push` from a process (a workflow's step, a scenario's
 * checkout) meets GitHub's rules as a push to GitHub would: the pre-receive hook asks the fake, through the
 * simulation's gateway, whether each ref update is allowed for the token the pusher holds, and refuses it in GitHub's
 * words if not; the post-receive hook tells the fake the push happened, so it is said as a `push` event at once.
 *
 * The pusher's token is `SIM_GIT_TOKEN`, else `GITHUB_TOKEN`, else `GH_TOKEN`, from the environment `git push` runs
 * in. A push with no gateway in its environment is the simulation's own process writing (a scenario seeding a
 * repository), which the fake notices with `sync()`; a push with a gateway and no token is refused.
 */
import { chmodSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The hook's program: Node, with nothing but its built-ins, run by the shell script git calls. */
export const HOOK = join(import.meta.dirname, 'hook.ts');

export function installHooks(dir: string): void {
  for (const name of ['pre-receive', 'post-receive']) {
    const path = join(dir, 'hooks', name);
    writeFileSync(path, `#!/bin/sh\nexec node ${JSON.stringify(HOOK)} ${name}\n`);
    chmodSync(path, 0o755);
  }
}
