/**
 * cosign, as the scan reads our images' SBOMs (scan.ts's `realTools().attestations`) and the review gate checks who
 * built an image (scripts/review-gate.ts's `cosignVerify`): `verify-attestation` and `verify`, keyless, against what
 * the world says is signed and attested of an image's index (`world.data.signed`). The image is resolved through the
 * world's registry, as cosign resolves it, so a registry that fails fails cosign too, with the registry's error and
 * never one that reads as "not signed" (review-gate.ts's `unsigned`); a signature that does not match is cosign's own
 * "no matching signatures", which does.
 */
import { createHash } from 'node:crypto';
import type { Signature } from '../model.ts';
import { parseReference } from '../oci.ts';
import type { World } from '../world.ts';
import type { ToolResult } from './crane.ts';
import { worldFetch } from './fetch.ts';
import { ociClient, RegistryError } from './oci-client.ts';

/** The issuer of every token GitHub Actions gives a job. */
export const ACTIONS_ISSUER = 'https://token.actions.githubusercontent.com';

/** The signature `build.yml` on main makes of an image of a repository's, at a commit. */
export function signerOnMain(repository: string, sha: string): Signature {
  return {
    identity: `https://github.com/${repository}/.github/workflows/build.yml@refs/heads/main`,
    issuer: ACTIONS_ISSUER,
    workflowRepository: repository,
    workflowRef: 'refs/heads/main',
    workflowSha: sha,
  };
}

/** cosign's predicate types by the names `--type` takes, as cosign maps them. */
const PREDICATE_TYPES: Readonly<Record<string, string>> = {
  spdxjson: 'https://spdx.dev/Document',
  spdx: 'https://spdx.dev/Document',
  cyclonedx: 'https://cyclonedx.org/bom',
  slsaprovenance: 'https://slsa.dev/provenance/v0.2',
  slsaprovenance1: 'https://slsa.dev/provenance/v1',
  custom: 'https://cosign.sigstore.dev/attestation/v1',
};

/** The flags each command takes here, by their long names. */
const FLAGS: Readonly<Record<string, readonly string[]>> = {
  verify: [
    'certificate-identity',
    'certificate-oidc-issuer',
    'certificate-github-workflow-repository',
    'certificate-github-workflow-ref',
    'certificate-github-workflow-sha',
  ],
  'verify-attestation': ['type', 'certificate-identity', 'certificate-oidc-issuer'],
};

const CHECKS = [
  'The following checks were performed on each of these signatures:',
  '  - The cosign claims were validated',
  '  - Existence of the claims in the transparency log was verified offline',
  '  - The code-signing certificate was verified using trusted certificate authority certificates',
].join('\n');

/** cosign's failure: its error, said twice as cosign's main says it, and code 1. */
const failed = (message: string): ToolResult => ({
  code: 1,
  stdout: Buffer.alloc(0),
  stderr: `Error: ${message}\nmain.go:74: error during command execution: ${message}\n`,
});

/** The command's flags (`--name value` or `--name=value`) and its one image, or what is wrong with them. */
function parse(command: string, args: string[]): { flags: Map<string, string>; image: string } | string {
  const known = FLAGS[command];
  if (!known) return `the simulation's cosign does not do \`cosign ${[command, ...args].join(' ')}\``;
  const flags = new Map<string, string>();
  const operands: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i] ?? '';
    if (!arg.startsWith('--')) {
      operands.push(arg);
      continue;
    }
    const [name = '', inline] = arg.slice(2).split(/=(.*)/s, 2);
    if (!known.includes(name)) return `the simulation's cosign takes no --${name} for ${command}`;
    const value = inline ?? args[++i];
    if (value === undefined) return `flag needs an argument: --${name}`;
    flags.set(name, value);
  }
  if (operands.length !== 1 || !operands[0]) return `accepts 1 arg(s), received ${operands.length}`;
  return { flags, image: operands[0] };
}

/** The repository an image reference names, as cosign writes it in a signature's `docker-reference`. */
const repositoryOf = (image: string) => {
  const at = image.indexOf('@');
  const named = at >= 0 ? image.slice(0, at) : image;
  const colon = named.lastIndexOf(':');
  return colon > named.lastIndexOf('/') ? named.slice(0, colon) : named;
};

export async function cosign(world: World, args: string[]): Promise<ToolResult> {
  const [command = '', ...rest] = args;
  const parsed = parse(command, rest);
  if (typeof parsed === 'string') return failed(parsed);
  const { flags, image } = parsed;
  const identity = flags.get('certificate-identity');
  const issuer = flags.get('certificate-oidc-issuer');
  if (!identity)
    return failed(
      '--certificate-identity or --certificate-identity-regexp is required for verification in keyless mode',
    );
  if (!issuer)
    return failed(
      '--certificate-oidc-issuer or --certificate-oidc-issuer-regexp is required for verification in keyless mode',
    );

  // The image's index digest, from its registry: a digest given is the registry's still to answer for its signatures.
  const ref = parseReference(image);
  const client = ociClient(worldFetch(world));
  let digest: string;
  try {
    if (ref.digest) {
      await client.reach(image);
      digest = ref.digest;
    } else digest = (await client.manifest(image, 'HEAD')).digest;
  } catch (error) {
    if (error instanceof RegistryError) return failed(error.message);
    throw error;
  }
  const warning = ref.digest
    ? ''
    : `WARNING: Image reference ${image} uses a tag, not a digest, to identify the image to verify.\n    This can lead you to verify a different image than you intended.\n`;
  const signed = world.data.signed[digest];
  const verified = `${warning}\nVerification for ${image} --\n${CHECKS}\n`;

  if (command === 'verify-attestation') {
    const type = flags.get('type') ?? 'custom';
    const predicateType = PREDICATE_TYPES[type] ?? type;
    const bySigner = (signed?.attestations ?? []).filter(
      (each) => each.signer.identity === identity && each.signer.issuer === issuer,
    );
    if (!signed?.attestations.length) return failed('no matching attestations: no attestations found');
    if (!bySigner.length)
      return failed(
        `no matching attestations: ${mismatch(
          signed.attestations.map((a) => a.signer),
          identity,
          issuer,
        )}`,
      );
    const matching = bySigner.filter((each) => each.predicateType === predicateType);
    if (!matching.length)
      return failed(
        `none of the attestations matched the predicate type: ${type}, found: ${[...new Set(bySigner.map((a) => a.predicateType))].join(',')}`,
      );
    const lines: string[] = [];
    for (const attestation of matching) {
      const predicate = world.blobs.json(attestation.predicate);
      if (predicate === undefined) throw new Error(`the world holds no predicate ${attestation.predicate}`);
      const statement = {
        _type: 'https://in-toto.io/Statement/v0.1',
        predicateType: attestation.predicateType,
        subject: [{ name: repositoryOf(image), digest: { sha256: digest.replace(/^sha256:/, '') } }],
        predicate,
      };
      const payload = Buffer.from(JSON.stringify(statement), 'utf-8').toString('base64');
      lines.push(
        JSON.stringify({
          payloadType: 'application/vnd.in-toto+json',
          payload,
          signatures: [{ keyid: '', sig: createHash('sha256').update(payload).digest('base64') }],
        }),
      );
    }
    return { code: 0, stdout: Buffer.from(`${lines.join('\n')}\n`, 'utf-8'), stderr: verified };
  }

  // verify: a signature whose certificate holds every claim asked of it.
  const signatures = signed?.signatures ?? [];
  if (!signatures.length) return failed('no matching signatures: no signatures found');
  const claims: [keyof Signature, string | undefined, string][] = [
    ['workflowRepository', flags.get('certificate-github-workflow-repository'), 'GitHub Workflow Repository'],
    ['workflowRef', flags.get('certificate-github-workflow-ref'), 'GitHub Workflow Ref'],
    ['workflowSha', flags.get('certificate-github-workflow-sha'), 'GitHub Workflow SHA'],
  ];
  const reasons: string[] = [];
  const matching = signatures.filter((signature) => {
    if (signature.identity !== identity || signature.issuer !== issuer) {
      reasons.push(mismatch([signature], identity, issuer));
      return false;
    }
    for (const [field, wanted, words] of claims)
      if (wanted !== undefined && signature[field] !== wanted) {
        reasons.push(`expected ${words} not found in certificate`);
        return false;
      }
    return true;
  });
  if (!matching.length) return failed(`no matching signatures: \n${[...new Set(reasons)].join('\n')}`);
  const payloads = matching.map((signature) => ({
    critical: {
      identity: { 'docker-reference': repositoryOf(image) },
      image: { 'docker-manifest-digest': digest },
      type: 'cosign container image signature',
    },
    optional: {
      '1.3.6.1.4.1.57264.1.1': signature.issuer,
      Issuer: signature.issuer,
      Subject: signature.identity,
      ...(signature.workflowRepository ? { githubWorkflowRepository: signature.workflowRepository } : {}),
      ...(signature.workflowRef ? { githubWorkflowRef: signature.workflowRef } : {}),
      ...(signature.workflowSha ? { githubWorkflowSha: signature.workflowSha } : {}),
    },
  }));
  return { code: 0, stdout: Buffer.from(`${JSON.stringify(payloads)}\n`, 'utf-8'), stderr: verified };
}

/** cosign's words for certificates none of which is the identity and issuer asked for. */
function mismatch(signers: readonly Signature[], identity: string, issuer: string): string {
  const subjects = [...new Set(signers.map((each) => each.identity))].join(' ');
  const issuers = [...new Set(signers.map((each) => each.issuer))];
  if (!issuers.includes(issuer))
    return `none of the expected identities matched what was in the certificate, got subjects [${subjects}] with issuer ${issuers.join(' ')}`;
  return `none of the expected identities matched what was in the certificate, got subjects [${subjects}] with issuer ${issuer}, expected ${identity}`;
}
