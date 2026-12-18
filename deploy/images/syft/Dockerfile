# Syft's one pin. The dependency graph (vulnerabilities.yml's graph jobs) runs this image by version and digest, and so
# does build.yml's sign job, which attests SBOMs with it, each reading it from here, from this repository's checkout at
# the workflow's own commit; no workflow writes the version again (scripts/workflows.test.ts). Nothing builds this file.
# Dependabot reads it (.github/dependabot.yml), here rather than under .github/, where its docker updates may not write,
# so its bump of this file is the whole change.
FROM ghcr.io/anchore/syft:v1.58.0@sha256:1be4f32a53fdf0e20751603b88a26853044648089a017cc5cad7f5778a9fda03
