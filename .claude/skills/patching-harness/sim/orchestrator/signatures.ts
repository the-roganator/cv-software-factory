/**
 * The simulation's check of an image's signature, in the worker's `Signatures` place (`github/signatures.ts`): an image
 * of ours is signed by `build.yml` on `main` when the simulation's own build made it from a push to `main`
 * (`build.ts`), and by nothing otherwise. There is no Sigstore here, and no key: what the real check proves (the
 * repository's workflow, on `main`, signed this digest), the simulation knows from having made the image.
 *
 * It refuses as the real one does, with the product's own `UnsignedError` (taken from the loaded product, so the
 * worker's `instanceof` holds): `unsigned` for an image nothing signed, `refused` for one signed by another signer
 * than the one asked, as a build on a branch is signed by the same workflow at another ref.
 */
import type { Signer } from '../../../../../apps/factory/src/github/signatures.ts';
import type { Product } from './product.ts';

/** What the simulation's build knows of an image it made: whether it signed it, and from which ref. */
export interface SignedBy {
  /** The ref whose `build.yml` signed it (`refs/heads/main`), or undefined if nothing did. */
  (image: string, digest: string): { repo: string; ref: string } | undefined;
}

/**
 * What the simulation's build signed, as `SignedBy`: an image `build.yml` made from a push to `main` of either
 * repository. The worker names an image as GHCR's path (`<owner>/<repository>/console`), the build as its full
 * reference (`ghcr.io/…`): either is read.
 */
export function signedByBuild(
  build: { builtOnMain(image: string, digest: string): boolean },
  repos: { factory: string; app: string },
): SignedBy {
  return (image, digest) => {
    const named = image.startsWith('ghcr.io/') ? image : `ghcr.io/${image}`;
    if (!build.builtOnMain(named, digest)) return undefined;
    const repo = [repos.factory, repos.app].find((r) => named === `ghcr.io/${r}` || named.startsWith(`ghcr.io/${r}/`));
    return repo ? { repo, ref: 'refs/heads/main' } : undefined;
  };
}

export class SimSignatures {
  readonly #signedBy: SignedBy;
  readonly #unsigned: Product['signatures']['UnsignedError'];
  readonly #pipeline: Product['signatures']['pipeline'];

  constructor(product: Pick<Product, 'signatures'>, signedBy: SignedBy) {
    this.#signedBy = signedBy;
    this.#unsigned = product.signatures.UnsignedError;
    this.#pipeline = product.signatures.pipeline;
  }

  async verify(image: string, digest: string, signer: Signer): Promise<void> {
    const signed = this.#signedBy(image, digest);
    if (!signed) throw new this.#unsigned('unsigned', `${image}@${digest} has no signature`);
    const by = this.#pipeline(signed.repo);
    // The identity names the workflow and the ref it ran at: main's, for a push to main.
    const identity = by.identity.replace(/@refs\/heads\/main$/, `@${signed.ref}`);
    if (by.issuer !== signer.issuer || identity !== signer.identity)
      throw new this.#unsigned(
        'refused',
        `${image}@${digest} has no signature by ${signer.identity} (it is signed by ${identity})`,
      );
  }
}
