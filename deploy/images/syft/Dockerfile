# Syft's one pin. The dependency graph (vulnerabilities.yml's graph jobs) runs this image by version and digest, and so
# does build.yml's sbom job, which makes the SBOMs its sign job attests, each reading it from here, from this repository's checkout at
# the workflow's own commit; no workflow writes the version again (scripts/workflows.test.ts). Nothing builds this file.
# The daily scan lists its pin and the factory's App moves it, here rather than under .github/, where no pull request
# of the App's writes, so the move of this file is the whole change.
FROM ghcr.io/anchore/syft:v1.57.2@sha256:e97e20b6e6d1699c60296b66ab337941724f9bd06ac279d893eda89601fc4b2a
