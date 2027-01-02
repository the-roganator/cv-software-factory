#!/usr/bin/env bash
# Puts tools in /opt/factory-tools, and its bin on the job's PATH, for a job that holds a secret: each downloaded from
# where mise.lock says and kept only with the checksum it records, and none of them run. mise's action would run mise
# itself as the runner's user, who can read every secret of the job (scripts/sandbox.sh).
#
#     scripts/locked-tools.sh node [pnpm | cosign | crane | helm | kustomize | yq | mise | trivy]...
#
# mise is the release, with its checksum, that .devcontainer/Dockerfile installs; Trivy is the binary in the image
# deploy/images/trivy/Dockerfile pins by digest, copied out of it by Docker.
set -euo pipefail

root="$(cd "$(dirname "${BASH_SOURCE[0]}")/.." && pwd)"
tools=/opt/factory-tools
case "$(uname -m)" in
  x86_64) arch=x64 mise_sum=MISE_SHA256_AMD64 ;;
  aarch64) arch=arm64 mise_sum=MISE_SHA256_ARM64 ;;
  *) echo "locked-tools.sh: no tool is locked for $(uname -m)" >&2; exit 1 ;;
esac
platform="linux-$arch"
work="$(mktemp -d)"
trap 'rm -rf "$work"' EXIT
sudo -n install -d -o "$(id -u)" -g "$(id -g)" "$tools" "$tools/bin"

# A value of a tool's download for this platform, as mise.lock writes it.
locked() {
  awk -v section="[tools.$1.\"platforms.$platform\"]" -v key="$2" '
    /^\[/ { on = ($0 == section) }
    on && $1 == key && $2 == "=" { gsub(/"/, "", $3); print $3; exit }
  ' "$root/mise.lock"
}
argument() { sed -n "s/^ARG $1=//p" "$root/.devcontainer/Dockerfile"; }

fetch() {
  local name="$1" url="$2" sum="$3"
  if [[ "$url" != https://* || ! "$sum" =~ ^[0-9a-f]{64}$ ]]; then
    echo "::error::No download of $name with a checksum is locked for $platform." >&2
    exit 1
  fi
  curl --fail --silent --show-error --location --proto '=https' --proto-redir '=https' \
    --retry 5 --retry-all-errors --connect-timeout 20 --max-time 240 --output "$work/$name" "$url"
  echo "$sum  $work/$name" | sha256sum --check --strict --quiet
}

for name in "$@"; do
  rm -rf "${tools:?}/$name"
  mkdir "$tools/$name"
  case "$name" in
    mise)
      version="$(argument MISE_VERSION)"
      url="https://github.com/jdx/mise/releases/download/v$version/mise-v$version-$platform"
      fetch mise "$url" "$(argument "$mise_sum")"
      ;;
    trivy)
      image="$(sed -n 's/^FROM //p' "$root/deploy/images/trivy/Dockerfile")"
      if [[ ! "$image" =~ ^ghcr\.io/aquasecurity/trivy:[0-9.]+@sha256:[0-9a-f]{64}$ ]]; then
        echo "::error::deploy/images/trivy/Dockerfile pins no Trivy by digest." >&2
        exit 1
      fi
      url="$image"
      for wait in 15 45 90 ''; do
        if docker pull --quiet "$image" >/dev/null; then break; fi
        if [ -z "$wait" ]; then echo "::error::$image could not be pulled." >&2; exit 1; fi
        sleep "$wait"
      done
      container="$(docker create --pull never "$image")"
      docker cp --quiet "$container:/usr/local/bin/trivy" "$work/trivy"
      docker rm "$container" >/dev/null
      ;;
    *)
      url="$(locked "$name" url)"
      sum="$(locked "$name" checksum)"
      fetch "$name" "$url" "${sum#sha256:}"
      ;;
  esac
  case "$url" in
    *.tar.gz) tar --extract --gzip --no-same-owner --file "$work/$name" --directory "$tools/$name" ;;
    *) install -m 0755 "$work/$name" "$tools/$name/$name" ;;
  esac
  # The executable of its name nearest the archive's root.
  found="$(find "$tools/$name" -type f -name "$name" -perm -u+x | awk -F / '{ print NF, $0 }' | sort -n | head -n 1 | cut -d ' ' -f 2-)"
  if [ -z "$found" ]; then
    echo "::error::$url holds no executable $name." >&2
    exit 1
  fi
  ln -sfn "$found" "$tools/bin/$name"
  echo "$name, from $url"
done
chmod -R go+rX "$tools"
if [ -n "${GITHUB_PATH:-}" ]; then echo "$tools/bin" >> "$GITHUB_PATH"; fi
