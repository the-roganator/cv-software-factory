/**
 * How the scan starts Trivy: in its image, through Docker, or as the image's own binary, where a job that holds a
 * secret gives its tools no Docker (scripts/sandbox.sh). The arguments are one and the same, and so is the report.
 */
import { execFile } from 'node:child_process';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

/** Trivy as it is run: the image, in Docker, or, where there is no Docker, the image's own binary. */
export type Trivy = string | { binary: string };

/** Trivy as `--trivy` gives it, a path or a name on PATH, or the image pinned. */
export const trivyOf = (given: string | undefined, image: string): Trivy =>
  given ? { binary: given.includes('/') ? resolve(given) : given } : image;

const dockerConfig = () => process.env.DOCKER_CONFIG ?? join(process.env.HOME ?? '', '.docker');

/** Trivy in its image: the registries' credentials read-only, and its cache. */
const dockerRun = (cache: string, mounts: string[] = []) => [
  'run',
  '--rm',
  '-e',
  'DOCKER_CONFIG=/docker',
  '-v',
  `${dockerConfig()}:/docker:ro`,
  '-v',
  `${cache}:/cache`,
  ...mounts.flatMap((mount) => ['-v', mount]),
];

/**
 * One run of Trivy, its arguments naming `/cache`, `/out` and `/src` as the image has them. The binary is given the
 * folders themselves, and what the image gives it otherwise: an empty folder to start in, as its home too, so it reads
 * no configuration of its own there, and no variable but where to find the registries' credentials.
 */
export function trivyRun(
  trivy: Trivy,
  cache: string,
  args: string[],
  { out, src }: { out?: string; src?: string } = {},
) {
  const maxBuffer = 64 * 1024 * 1024;
  if (typeof trivy === 'string') {
    const mounts = [...(out ? [`${out}:/out`] : []), ...(src ? [`${src}:/src:ro`] : [])];
    return run('docker', [...dockerRun(cache, mounts), trivy, ...args], { maxBuffer });
  }
  const folders: Record<string, string | undefined> = { cache, out, src };
  // Only a path of the scan's own: what follows `--` is an image's reference, from the list.
  const end = args.includes('--') ? args.indexOf('--') : args.length;
  const real = args.map((arg, index) => {
    const [, name = '', rest = ''] = (index < end && /^\/(cache|out|src)(\/.*)?$/.exec(arg)) || [];
    const folder = folders[name];
    return folder ? `${folder}${rest}` : arg;
  });
  const env = { PATH: process.env.PATH ?? '', HOME: out ?? cache, DOCKER_CONFIG: dockerConfig() };
  return run(trivy.binary, real, { maxBuffer, cwd: out ?? cache, env });
}
