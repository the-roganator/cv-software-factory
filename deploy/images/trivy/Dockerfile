# The vulnerability scanner every workflow runs, by version and digest: the image scan and lockfile scan gates
# (app-gates.yml) read it from here, from this repository's checkout at the workflow's own commit, and the lockfile scan
# here (check.yml) from the pull request's base, never from the change's. Nothing builds this file; the daily scan lists
# its pin and the factory's App moves it, which is why it lives outside .github/, where no pull request of the App's
# writes, and scripts/workflows.test.ts holds every use of Trivy to it.
# A change to it passes check.yml only if the image is signed, with GitHub's OIDC issuer, by Aqua's release workflow
# on the tag of the version pinned, named whole:
#   https://github.com/aquasecurity/trivy/.github/workflows/reusable-release.yaml@refs/tags/v<version>
FROM ghcr.io/aquasecurity/trivy:0.77.0@sha256:6c905f47039ccead7e05e9c452b9a880e02d5a410d7eb6b70fa71fd9f7f54a36
