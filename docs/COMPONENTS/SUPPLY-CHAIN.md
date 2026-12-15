# Supply chain

Only the pipeline can produce deployable images. Part of the [GitHub plane](README.md#github-plane).

- **v1:** each public repository's `build.yml` builds, attests and signs its images, and three places check the signature.
- **Later:** SLSA provenance, a policy gate with conftest.

```mermaid
flowchart LR
  subgraph build ["build.yml on main"]
    push[Push images to GHCR] --> sbom[Make an SPDX SBOM per platform, by Syft]
    sbom --> attest[Attest each SBOM on the image's digest]
    attest --> sign[Sign each image by digest, keyless with cosign]
  end
  sign --> watch[Deploy watch proposes only a signed build]
  watch --> check[Deploy pull request's image builds check: signature and SBOM]
  check --> admit["Admission control admits only signed images,<br>and third-party ones named by digest"]
```

## Building and signing

Each public repository's `build.yml` pushes its images to GHCR from `main`. Then two jobs for each image, side by side:

1. `sbom` makes an SPDX SBOM of each platform with Syft, from Syft's image by the digest of its one pin, and keeps them as an artifact of the run. The job holds no permission, no registry login and no identity to sign with: the images are public, so Syft reads each as anyone does, by the digest its push job gave and never by a tag.
2. `sign`, the only job that may ask for the workflow's OIDC token, takes that artifact, attests each SBOM on the same digest as the workflow's, and signs the image by digest with cosign's keyless signing, signature last. It runs cosign and nothing else, and an image whose SBOMs were not made is not signed.

Fulcio certifies the workflow's identity for minutes, and the signature goes into Rekor, so there is no key to keep or steal.

Fulcio, Rekor and GHCR fail now and then and answer again soon after, so the jobs run each scan and each cosign call up to four times, 15, 30 and 60 seconds apart, each cosign try cut off after a minute. Every failure is tried again, as cosign's errors do not tell a brief one from a lasting one; four tries bound it. An image whose job still fails is in GHCR unsigned, and the deploy watch does not propose it until the job is run again. A try again can leave a second signature or SBOM by the same identity, which changes nothing: each place that checks accepts any one that verifies. The push jobs make each image's index in GHCR (`scripts/image-index.sh`), and a deploy pull request's `image builds` check reads its pins from GHCR and verifies them with `cosign verify`, each call tried the same way.

## Whose signature

The signature names the workflow, the repository and the ref. Only `build.yml` on `main` of the repository that builds the image is trusted, compared whole.

## Where it is checked

| Where | Checks |
|---|---|
| The deploy watch ([GitHub worker](GITHUB-WORKER.md#signatures)) | Proposes only a signed build |
| A deploy pull request's `image builds` check | Verifies the signature and the SBOM of each image it moves to, with `cosign` |
| [Admission control](ADMISSION-CONTROL.md) | Admits nothing else, but the third-party images it names by digest, in `factory`, `runners`, `red-team`, `website`, `scoreboard` and `flagd` |
