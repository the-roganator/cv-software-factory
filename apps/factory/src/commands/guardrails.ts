/**
 * `factory guardrails`: takes every proof a guardrail has outside an attack, and records each as `guardrail.proved`
 * (docs/COMPONENTS/GUARDRAILS.md#the-command). `make guardrails` runs it, from a clean checkout of `main` on the Mac.
 *
 *     factory guardrails [--only <proof>]... [--no-record]
 *
 * `--only` takes those proofs alone (repeat it for more). `--no-record` takes them and records nothing, so it runs from
 * any checkout: for trying a proof, never for its record. The store is the one `PGHOST` and the rest name, as the
 * proofs' role (`factory_proofs`), and `KUBE_CONTEXT` names the cluster (`k3d-software-factory` by default).
 */
export const USAGE = '  factory guardrails [--only <proof>]... [--no-record]';

export async function run(args: string[]): Promise<number> {
  // Loaded only when it runs: it imports the repository's `scripts/`, which the factory's image leaves out.
  const { run } = await import('../guardrails/command.ts');
  return run(args);
}
