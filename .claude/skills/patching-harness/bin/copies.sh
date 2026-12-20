#!/usr/bin/env bash
# The scratch copies of the factory and the app, for the patching tests (../TESTS.md).
#
# Before a baseline, and after any change to ../baseline.env or ../staged/:
#   ./copies.sh applies      whether every revert and set-up patch applies, each folder of ../staged/ and the state
#                            folder's among them, on clones it deletes; names each that does not; some seconds
# Every baseline, in this order:
#   ./copies.sh build        both baselines, locally, from ../baseline.env (work/factory, work/app); about 4 minutes
#   ./copies.sh check        `make check` in both baselines, as each copy's CI will run it; about 2 minutes
#   ./copies.sh reset        both copies back to their baseline, nothing left open (also before each run); about 5
#   ./copies.sh pin-images   each copy's overlays pinned to the images its own build made, a new baseline; about 9
# Once:
#   ./copies.sh create       make the two repositories, push, apply the real ones' settings, keys and variables
#   ./copies.sh app          make the scratch cluster's own GitHub App (app.ts), for Martin to create and install
#   ./copies.sh up           make the scratch cluster (k3d software-factory-scratch); Argo CD deploys each copy's main
#   ./copies.sh store-save   at a clean point: the scratch store, Martin's passkey and controls in it
# As needed:
#   ./copies.sh settings     the real ones' settings, rulesets and environments again (after a baseline that moves them)
#   ./copies.sh status       what each copy holds now
#   ./copies.sh store-restore  the scratch store back to that point, its migrations run, its workers restarted
#   ./copies.sh forget-closed  make the watches forget the pull requests a reset closed (reset does this itself)
#   ./copies.sh dependabot   close the copies' Dependabot pull requests the real ones closed, or no test needs
#   ./copies.sh reopen-dependabot [factory|app]  open again each one of Dependabot's the tests need that is closed, and
#                            ask Dependabot to make it again on main, but one kept as it is, which is only opened, and
#                            one a summon brings afresh, which is left closed (the harness calls it before a run whose
#                            test needs one)
#   ./copies.sh worker 0|1   stop or start the scratch cluster's GitHub worker
#   ./copies.sh line stop|start|new-work-off  the scratch line stopped or started, or new work set off, by the
#                            factory copy's own `make` in work/factory, as Martin's commands (stop.sh calls it)
#   ./copies.sh summon-dependabot [factory|app]  have Dependabot look at a copy now, the app's by default (test 20,
#                            and test 22 on the factory copy; the harness calls it)
#   ./copies.sh move-on-main <file> <image> <tag> <tag@digest>  an image's move put on the app copy's main, as another
#                            change would have made it (W3b; the harness calls it)
#   ./copies.sh revert-move <merge> [factory|app]  a merged move's pins put back on a copy's main, as Martin
#                            reverting its merge commit (test 27, the harness's; test 34, reopened.sh's, on the app's)
#   ./copies.sh pin-watch    the moves the scratch pin watch takes, from batch.env, written where the worker reads them
#                            as it starts (the harness calls it, once the scan its run stands on is in)
#   ./copies.sh down         delete the scratch cluster and its state
#
# The scratch cluster is the copies' alone: its own k3d name and kube context (k3d-software-factory-scratch), ports
# (9080, 9443, the API on 6551, the store's forwards on 25432 and 25433), lock, App and keys (cluster.pl). It is made by
# the factory copy's own `make up`, in work/factory, never the main checkout's, and with no private checkout.
#
# Runs as Martin's gh login (an owner of the-roganator). Never touches the real two: every write names a *_COPY.
#
# What it makes and keeps is in the state folder, never in the tracked tree: the main checkout's git-ignored
# scratch/patching-harness/, or PATCHING_HARNESS_STATE. There: work/ (the two clones, the logs, store-clean.dump),
# images.env and images.prev.env (pin-images), batch.env (a batch's PIN_WATCH_ONLY and STAGED_EXTRA, read after
# ../baseline.env), and staged/<side>/*.patch (set-ups not committed, applied in name order with ../staged/<side>/).
set -euo pipefail

HERE="$(cd "$(dirname "$0")" && pwd)"
SKILL="$(dirname "$HERE")"
REPO="$(git -C "$HERE" rev-parse --show-toplevel)"
MAIN_CHECKOUT="$(dirname "$(git -C "$HERE" rev-parse --path-format=absolute --git-common-dir)")"
STATE="${PATCHING_HARNESS_STATE:-$MAIN_CHECKOUT/scratch/patching-harness}"
# shellcheck source=../baseline.env
source "$SKILL/baseline.env"
# shellcheck source=/dev/null
if [[ -f "$STATE/batch.env" ]]; then source "$STATE/batch.env"; fi
WORK="$STATE/work"
REVIEW_APP_KEYCHAIN=review-gate-app-key
SCRATCH_CLUSTER=software-factory-scratch
SCRATCH_CONTEXT=k3d-$SCRATCH_CLUSTER
REAL_CONTEXT=k3d-software-factory

say() { printf '\n== %s\n' "$*"; }
die() { printf 'copies.sh: %s\n' "$*" >&2; exit 1; }

for copy in "$FACTORY_COPY" "$APP_COPY"; do
  [[ "$copy" == the-roganator/*-scratch ]] || die "$copy does not look like a scratch copy; refusing."
done

# Every name of a real one, as the copy's (rename.pl).
rename() {
  local F; F=$(tr 'a-z-' 'A-Z_' <<<"${FACTORY_REAL#*/}"); local A; A=$(tr 'a-z-' 'A-Z_' <<<"${APP_REAL#*/}")
  git grep -lzI -e "${FACTORY_REAL#*/}" -e "${APP_REAL#*/}" -e "$F" -e "$A" -- . ':!pnpm-lock.yaml' |
    FACTORY=${FACTORY_REAL#*/} APP=${APP_REAL#*/} FACTORY_COPY=${FACTORY_COPY#*/} APP_COPY=${APP_COPY#*/} \
      xargs -0 perl -pi "$HERE/rename.pl"
}

# The scratch cluster's names and App, wherever the copy names the real cluster's (cluster.pl).
second_cluster() {
  [[ -f "$SKILL/app.env" ]] || die "no app.env: ./copies.sh app makes the scratch App first"
  # shellcheck source=../app.env
  source "$SKILL/app.env"
  git grep -lzI -e k3d-software-factory -e 'CLUSTER := ' -e 'name: software-factory' -e cluster.lock -e localhost:8080 \
    -e localhost:8443 -e 127.0.0.1:8 -e 6550 -e factory-github-app-key -e pushover- -e mrogan-software-factory \
    -e Iv23liE1Dj3iYkwWX59z -e 5187559 -e 337765427 -e 5_187_559 -e 337_765_427 -e 1543 -e PRIVATE_DIR -e '^options:' -- . ':!pnpm-lock.yaml' |
    SLUG=$SCRATCH_APP_SLUG APP_ID=$SCRATCH_APP_ID CLIENT_ID=$SCRATCH_APP_CLIENT_ID BOT_ID=$SCRATCH_APP_BOT_ID \
      xargs -0 perl -pi "$HERE/cluster.pl"
}

# CI's copies of third-party images stay the real factory's (ghcr.io/<factory>/mirror/, which rename.pl keeps and the
# real caches.yml's `images` job fills daily, public), where the code would name them from the running repository: a
# copy's own would be empty, as its caches.yml cannot write there, and is disabled (settings). That workflow's
# `toolchain` job goes with it, so the copy's main no longer warms the toolchain's caches: its runs save them only where
# a workflow that runs on main does (cache_save), and a pull request's check may install without one.
real_mirror() {
  local real="ghcr.io/$FACTORY_REAL/mirror/"
  REAL=$real perl -pi -e 's{^const MIRROR = `ghcr\.io/\$\{FACTORY_REPOSITORY\}/mirror/`;}{const MIRROR = \x27$ENV{REAL}\x27;};
    s{^import \{ FACTORY_REPOSITORY, repositoryOfImage \}}{import { repositoryOfImage }}' apps/factory/src/vulnerabilities/inventory.ts
  REAL=$real perl -pi -e 's{^MIRROR=ghcr\.io/\$\(tr .*\)/mirror/$}{MIRROR=$ENV{REAL}}' scripts/ci-images.sh
  grep -qxF "const MIRROR = '$real';" apps/factory/src/vulnerabilities/inventory.ts &&
    grep -qxF "MIRROR=$real" scripts/ci-images.sh || die "the factory's CI mirror is named somewhere new: real_mirror"
}

# The longer names, formatted as each repository formats its code, so its lint passes.
tidy() {
  mise trust -q . >/dev/null && mise install -q && mise exec -- pnpm install --frozen-lockfile --silent
  git diff --name-only -z -- "*.ts" "*.tsx" "*.js" "*.json" | xargs -0 mise exec -- pnpm exec biome format --write >/dev/null
  # The samples are generated from code that names the repositories.
  if [[ -f packages/samples/src/export.ts ]]; then mise exec -- node packages/samples/src/export.ts >/dev/null; fi
  # The console's visual snapshots show those samples, whose names and hashes carry the repositories' names: taken
  # again in the pinned Playwright image, as `make e2e UPDATE=1` takes them (two minutes; Docker).
  if [[ -d apps/console/e2e/snapshots ]]; then
    env -u KUBECONFIG mise exec -- make e2e UPDATE=1 >"$WORK/e2e-update.log" 2>&1 || die "the snapshots: see work/e2e-update.log"
  fi
  # The refusal records, re-hashed over the renamed policies (rehash.ts).
  if [[ -f scripts/policy-hash.ts ]]; then mise exec -- node "$HERE/rehash.ts" .; fi
  # The scan's recorded answer, whose marks hash the repository's name. `--update` last: it takes a value, and
  # before the file it takes the file's name as one and runs every test.
  if [[ -f apps/factory/test/github/fixtures/scanning/answer.txt ]]; then
    mise exec -- pnpm exec vitest run apps/factory/test/github/scanning.test.ts --update >/dev/null
  fi
}

clone() { # <real> <dir> <from>
  local real=$1 dir=$2 from=$3
  if [[ ! -d "$dir/.git" ]]; then
    local reference=()
    [[ "$real" == "$FACTORY_REAL" ]] && reference=(--reference-if-able "$MAIN_CHECKOUT")
    # A clone made elsewhere (applies) borrows what the baseline's own already has.
    [[ "$dir" == "$WORK/"* ]] || reference+=(--reference-if-able "$WORK/$(basename "$dir")")
    git clone -q ${reference[@]+"${reference[@]}"} "https://github.com/$real" "$dir"
  fi
  git -C "$dir" fetch -q origin
  git -C "$dir" checkout -q -f --detach "$from"
  git -C "$dir" reset -q --hard "$from"
  git -C "$dir" clean -qfdx -e node_modules
}

# The reverts and the set-up patches, and what one that does not apply does (applies.sh).
# shellcheck source=applies.sh
source "$HERE/applies.sh"

commit() { # <dir> <message>
  git -C "$1" add -A
  git -C "$1" -c commit.gpgsign=false commit -q -m "$2" -m "Scratch copy for the patching tests: not the real repository." \
    || die "nothing to commit in $1"
}

# A small run: the scratch pin watch takes only the moves batch.env names (PIN_WATCH_ONLY, the worker's own setting,
# comma-separated names as moves.json gives them; unset or `*`, every move; set and empty, none, for the app's tests,
# which the factory copy must sit still under), so a reset opens a few pull requests and not twenty. `node harness.ts only <tests>` prints the line for a set of tests. The value is no part of the baseline:
# the copy's worker reads it from the ConfigMap `scratch-pin-watch` on the scratch cluster, which no commit holds and
# Argo CD does not track, so one baseline serves every batch. `build` points the copy's manifest at it
# (pin_watch_from_cluster), and `worker 1` writes it from batch.env before the worker starts (pin_watch). Without the
# ConfigMap the variable is unset, and the worker takes no move.
pin_watch_from_cluster() { # <dir>
  local file="$1/deploy/base/factory/github.yaml"
  perl -0pi -e 's{^( +)- name: PIN_WATCH_ONLY\n +value: "\*"\n}{$1- name: PIN_WATCH_ONLY\n$1  valueFrom:\n$1    configMapKeyRef:\n$1      name: scratch-pin-watch\n$1      key: only\n$1      optional: true\n}m' "$file"
  grep -qx ' *name: scratch-pin-watch' "$file" || die "PIN_WATCH_ONLY in $file is not read from scratch-pin-watch"
}

# PIN_WATCH_HOLD=1 writes no move, whatever batch.env names: a run's reset holds the watch so, until the scan the run
# stands on is in (the first scan after a reset has no state, and lists no content first seen that day), and then
# writes batch.env's (`./copies.sh pin-watch`) and restarts the worker.
pin_watch() {
  local only=${PIN_WATCH_ONLY-*}
  [[ -z ${PIN_WATCH_HOLD:-} ]] || only=
  kubectl --context "$SCRATCH_CONTEXT" -n factory create configmap scratch-pin-watch --from-literal=only="$only" \
    --dry-run=client -o yaml | kubectl --context "$SCRATCH_CONTEXT" apply -f - >/dev/null
  echo "  the scratch pin watch takes: ${only:-no move}"
}

build() {
  mkdir -p "$WORK"
  say "factory baseline from $FACTORY_FROM"
  clone "$FACTORY_REAL" "$WORK/factory" "$FACTORY_FROM"
  revert_all "$WORK/factory" $FACTORY_REVERTS
  apply_staged factory "$WORK/factory"
  (cd "$WORK/factory" && rename && real_mirror && second_cluster && tidy)
  pin_watch_from_cluster "$WORK/factory"
  # The last pins, so main never names an image the copy has not built; pin-images moves them to this baseline's own.
  [[ -f "$STATE/images.env" ]] && pin_overlays factory
  commit "$WORK/factory" "chore(scratch): $FACTORY_COPY, the baseline"
  local factory_sha; factory_sha=$(git -C "$WORK/factory" rev-parse HEAD)

  say "app baseline from $APP_FROM"
  clone "$APP_REAL" "$WORK/app" "$APP_FROM"
  revert_all "$WORK/app" $APP_REVERTS
  apply_staged app "$WORK/app"
  (cd "$WORK/app" && rename && second_cluster && tidy)
  # The app calls the factory copy's workflows at the factory baseline, whose code names the copies.
  perl -pi -e "s{(uses: the-roganator/${FACTORY_COPY#*/}/\\.github/workflows/[^@]+)\@[0-9a-f]{40}}{\$1\@$factory_sha}" \
    "$WORK/app"/.github/workflows/*.yml
  [[ -f "$STATE/images.env" ]] && pin_overlays app
  commit "$WORK/app" "chore(scratch): $APP_COPY, the baseline"

  git -C "$WORK/factory" rev-parse HEAD >"$WORK/factory.sha"
  git -C "$WORK/app" rev-parse HEAD >"$WORK/app.sha"
  say "built: factory $(cat "$WORK/factory.sha"), app $(cat "$WORK/app.sha")${LOCAL_STAGED:+; with local patches:$LOCAL_STAGED}"
}

# Whether a baseline would build, and every baseline of a test's own: both real commits in clones under a temporary
# folder, with every revert and every set-up patch (applies.sh's applies_side), each that does not apply named, and 1
# when any is, a test's own folder on the committed set-ups and beside the state folder's local patches alike. It pushes nothing and leaves work/ and the copies alone; the folder goes on any exit. A read of GitHub
# that stalls for a minute ends it.
applies() (
  tmp=$(mktemp -d "${TMPDIR:-/tmp}/patching-applies.XXXXXX")
  trap 'rm -rf "$tmp"' EXIT
  trap 'exit 130' INT
  trap 'exit 143' TERM HUP
  export GIT_HTTP_LOW_SPEED_LIMIT=1000 GIT_HTTP_LOW_SPEED_TIME=60
  EVERY=1
  say "factory from $FACTORY_FROM"
  clone "$FACTORY_REAL" "$tmp/factory" "$FACTORY_FROM"
  # shellcheck disable=SC2086
  applies_side factory "$tmp/factory" $FACTORY_REVERTS
  say "app from $APP_FROM"
  clone "$APP_REAL" "$tmp/app" "$APP_FROM"
  # shellcheck disable=SC2086
  applies_side app "$tmp/app" $APP_REVERTS
  if [[ ${#FAILED[@]} -gt 0 ]]; then
    say "does not apply (${#FAILED[@]}):"
    printf '  %s\n' "${FAILED[@]}"
    exit 1
  fi
  say "applies: every revert and set-up patch, on factory $FACTORY_FROM and app $APP_FROM"
)

check() {
  for side in factory app; do
    say "make check in $side"
    (cd "$WORK/$side" && mise trust -q . && mise install -q && mise exec -- pnpm install --frozen-lockfile --silent \
      && mise exec -- make check) || die "make check fails in the $side baseline"
  done
}

# Overlays name the copy's images by digest (images.env, from pin-images).
pin_overlays() {
  # shellcheck source=/dev/null
  source "$STATE/images.env"
  local dir="$WORK/$1"
  if [[ $1 == factory ]]; then
    for name in factory factory-browser factory-runner console; do
      local var="DIGEST_${name//-/_}"; local digest=${!var}
      local file="$dir/deploy/overlays/local/factory-image/kustomization.yaml"
      [[ $name == console ]] && file="$dir/deploy/overlays/local/console-image/kustomization.yaml"
      NAME=$name DIGEST=$digest perl -0pi -e \
        's{(- digest: )sha256:[0-9a-f]{64}(\n  name: \Q$ENV{NAME}\E\n)}{$1$ENV{DIGEST}$2}' "$file"
    done
  else
    DIGEST=$DIGEST_website perl -0pi -e 's{(digest: )sha256:[0-9a-f]{64}}{$1$ENV{DIGEST}}' \
      "$dir/deploy/overlays/local/image/kustomization.yaml"
  fi
}

# Admission's refusal record (scripts/admission-refusals.sh) names seven images by digest: three signed builds, the
# amd64 manifests inside the factory's and the app's (unsigned), and the arm64 manifests inside the factory's and its
# browser's, signed by another identity (other-identity.yml, on the branch refusal/other-identity). The rename leaves the
# real ones' digests under the copies' names, which do not exist; the platform check stops on the first. So the copy's
# own: from the builds pin-images just made, the arm64 two signed as another identity from that branch in the factory
# copy (kept after, as the real one keeps it), and each digest written where the real one's was. Run in work/factory.
refusal_images() {
  local idx_f="ghcr.io/$FACTORY_COPY/factory@$DIGEST_factory" idx_b="ghcr.io/$FACTORY_COPY/factory-browser@$DIGEST_factory_browser"
  local idx_w="ghcr.io/$APP_COPY@$DIGEST_website"
  child() { # index arch: the digest of its linux/<arch> manifest
    docker buildx imagetools inspect --raw "$1" |
      jq -er --arg a "$2" '[.manifests[] | select(.platform.os == "linux" and .platform.architecture == $a)][0].digest'
  }
  # bash 3.2 (macOS) has no associative arrays: one variable each, new_<name>.
  local NAMES="factory website browser factory_unsigned website_unsigned factory_other browser_other"
  # The three signed builds are the previous pin-images' (images.prev.env): signed by build.yml on main too, and no
  # longer pinned, as scripts/deploy-files.test.ts requires of every digest another file names.
  # shellcheck source=/dev/null
  [[ -f "$STATE/images.prev.env" ]] || die "no images.prev.env: the record needs an earlier build than the one pinned"
  local new_factory new_website new_browser
  new_factory=$(sed -n 's/^DIGEST_factory=//p' "$STATE/images.prev.env")
  new_website=$(sed -n 's/^DIGEST_website=//p' "$STATE/images.prev.env")
  new_browser=$(sed -n 's/^DIGEST_factory_browser=//p' "$STATE/images.prev.env")
  [[ $new_factory != "$DIGEST_factory" && $new_browser != "$DIGEST_factory_browser" ]] ||
    die "images.prev.env pins what images.env pins"
  local new_factory_unsigned new_website_unsigned new_factory_other new_browser_other
  new_factory_unsigned=$(child "$idx_f" amd64) && new_website_unsigned=$(child "$idx_w" amd64) &&
    new_factory_other=$(child "$idx_f" arm64) && new_browser_other=$(child "$idx_b" arm64) || die "the builds' manifests"
  local name old
  local v
  for name in $NAMES; do v="new_$name"; [[ ${!v} == sha256:* ]] || die "no $name digest from the copy's builds"; done
  # Signed as another identity: a branch of the factory copy that adds the real one's workflow, naming the copy's two.
  local sign; sign=$(mktemp -d)
  git -C . worktree add -q --detach "$sign" HEAD
  mkdir -p "$sign/.github/workflows"
  git -C . show c13743cac853b7038b97a4717ffb62a04cc8c219:.github/workflows/other-identity.yml 2>/dev/null >"$sign/.github/workflows/other-identity.yml" ||
    git -C "$MAIN_CHECKOUT" show c13743cac853b7038b97a4717ffb62a04cc8c219:.github/workflows/other-identity.yml >"$sign/.github/workflows/other-identity.yml"
  FO="ghcr.io/$FACTORY_COPY/factory@${new_factory_other}" BO="ghcr.io/$FACTORY_COPY/factory-browser@${new_browser_other}" \
    perl -pi -e 's{^(\s+)ghcr\.io/\S+/factory\@sha256:[0-9a-f]{64}}{$1$ENV{FO}}; s{^(\s+)ghcr\.io/\S+/factory-browser\@sha256:[0-9a-f]{64}}{$1$ENV{BO}}' \
    "$sign/.github/workflows/other-identity.yml"
  grep -qF "${new_factory_other}" "$sign/.github/workflows/other-identity.yml" || die "other-identity.yml was not rewritten"
  git -C "$sign" add .github/workflows/other-identity.yml
  git -C "$sign" -c commit.gpgsign=false commit -q -m "ci(refusal): sign two of the copy's images as another identity" \
    -m "Scratch copy for the patching tests: admission's other-identity refusal."
  git -C "$sign" push -q --force "https://github.com/$FACTORY_COPY" HEAD:refs/heads/refusal/other-identity
  local head; head=$(git -C "$sign" rev-parse HEAD)
  git -C . worktree remove --force "$sign"
  local run=
  for _ in $(seq 1 30); do
    run=$(gh_retry run list -R "$FACTORY_COPY" -w other-identity.yml -L 5 --json databaseId,headSha \
      --jq ".[] | select(.headSha == \"$head\") | .databaseId" | head -1)
    [[ -n $run ]] && break; sleep 10
  done
  [[ -n $run ]] || die "other-identity.yml did not start on refusal/other-identity"
  run_ok "$run" "$FACTORY_COPY" || die "other-identity.yml failed (run $run)"
  # Each real digest, read from the script, replaced wherever it is named.
  for name in $NAMES; do
    v="new_$name"
    old=$(sed -nE "s/^$name=[^@]+@(sha256:[0-9a-f]{64})\$/\\1/p" scripts/admission-refusals.sh)
    [[ -n $old ]] || die "scripts/admission-refusals.sh names no $name"
    [[ $old == "${!v}" ]] && continue
    git grep -lzF "$old" | OLD=$old NEW=${!v} xargs -0 perl -pi -e 's{\Q$ENV{OLD}\E}{$ENV{NEW}}g'
  done
  mise exec -- node "$HERE/rehash.ts" .
  mise exec -- pnpm exec biome format --write policy/attacks.ts >/dev/null
}

# Whether a run, once it completes, succeeded: polled, as `gh run watch` can give up on one still running.
run_ok() { # <run> <repository>
  local state
  for _ in $(seq 1 240); do
    state=$(gh run view "$1" -R "$2" --json status,conclusion --jq '"\(.status) \(.conclusion)"' 2>/dev/null) || state=
    case $state in completed\ success) return 0 ;; completed\ *) return 1 ;; esac
    sleep 15
  done
  return 1
}

# `ruleset <copy> active|disabled`: a copy's branch rulesets off for a push to main and on again after, and on again
# on any exit that left them off; the tag ruleset is never touched (rulesets.sh). With it comes `gh_retry <gh's
# arguments>` (gh-retry.sh): a write of gh's that sets a run up, tried three times when GitHub answers in the 500s or
# the network drops, and failing at once on anything else. A call that reads standard input is plain `gh`.
# shellcheck source=rulesets.sh
source "$HERE/rulesets.sh"

push_baseline() { # <copy> <dir>
  local copy=$1 dir=$2
  ruleset "$copy" disabled
  git -C "$dir" push -q --force "https://github.com/$copy" HEAD:refs/heads/baseline HEAD:refs/heads/main
  ruleset "$copy" active
  # The factory copy's one version tag, on the real commit its baseline starts from, which a reset's sweep of tags
  # takes and this puts back. It has the name of the real factory's last release before that commit, which is the
  # version release-please holds as released there, for two readers.
  # The worker runs release-please at each move of main, and release-please reads the commits back to its last
  # release: with no release it takes the manifest's version's tag for one, and with neither it reads five hundred
  # commits, some 550 calls a run of the App's 5,000 an hour, where the real factory's stops at its last release.
  # And Dependabot follows a branch for a `uses:` pinned by commit only where the called repository has a version tag
  # that is not on the pinned commit, as the real factory's releases are (test 20): so the tag is never on the copy's
  # own baseline commit, which the app copy pins.
  if [[ $copy == "$FACTORY_COPY" ]]; then
    local version
    version=$(git -C "$dir" describe --tags --abbrev=0 --match 'v[0-9]*' "$FACTORY_FROM") ||
      die "the real factory has no release's tag before $FACTORY_FROM, for the factory copy's version tag"
    git -C "$dir" push -q --force "https://github.com/$copy" "$FACTORY_FROM:refs/tags/$version"
  fi
}

# scripts/github-settings.ts from the factory baseline, told the copies by name (policy/repositories.ts) as well as
# naming them in its renamed code, so it writes to them and nowhere else.
copy_settings() {
  [[ $FACTORY_COPY == the-roganator/*-scratch && $APP_COPY == the-roganator/*-scratch ]] ||
    die "the settings go only to the scratch copies, not $FACTORY_COPY and $APP_COPY"
  (cd "$WORK/factory" && FACTORY_REPOSITORY=$FACTORY_COPY APP_REPOSITORY=$APP_COPY mise exec -- node scripts/github-settings.ts)
}

settings() {
  # The real two's settings, rulesets and environments, as the copies' (copy_settings).
  # Its first pass makes the environments and stops at the ruleset, which waits for the review App's key; the second,
  # with the keys in place, applies the ruleset.
  copy_settings || true
  for copy in "$FACTORY_COPY" "$APP_COPY"; do
    gh_retry repo edit "$copy" --description "Scratch copy for the patching tests. Reset often; nothing here is real." >/dev/null
    gh_retry variable set FACTORY_REPOSITORY -R "$copy" -b "$FACTORY_COPY"
    gh_retry variable set APP_REPOSITORY -R "$copy" -b "$APP_COPY"
    # The real ones' labels: the line, the worker and the gate read them.
    local real=$FACTORY_REAL; [[ $copy == "$APP_COPY" ]] && real=$APP_REAL
    gh_retry label clone "$real" -R "$copy" --force >/dev/null
    for env in review scan-state; do gh_retry api -X PUT "repos/$copy/environments/$env" >/dev/null; done
    security find-generic-password -s "$REVIEW_APP_KEYCHAIN" -w | base64 -d |
      gh secret set REVIEW_APP_PRIVATE_KEY --env review -R "$copy"
  done
  scan_state_keys
  copy_settings
  # The drift check is the real cluster's, and its App is not installed on the copy.
  gh workflow disable drift-check.yml -R "$FACTORY_COPY" 2>/dev/null || true
  # CI's image copies are the real factory's (real_mirror), which a copy cannot write. caches.yml holds both the image
  # copies (`images`) and the toolchain cache's saves on main (`toolchain`); both stop.
  gh workflow disable caches.yml -R "$FACTORY_COPY" 2>/dev/null || true
}

# Each copy's scan seals its state with a key of its own, which the scratch cluster's GitHub worker holds: the factory
# copy's `make scan-state-key` makes each there, once, and gives each copy's scan-state environment the same key.
# Nothing of the real cluster's is read or written. With no scratch cluster yet, `up` gives the keys.
scan_state_keys() {
  if ! kubectl config get-contexts -o name | grep -qx "$SCRATCH_CONTEXT"; then
    echo "  no scratch cluster yet: ./copies.sh up gives each copy its scan-state key"
    return
  fi
  in_copy make scan-state-key
}

# Run a command in the factory copy, as the scratch cluster: refused unless the copy's code names the scratch cluster
# and nowhere the real one's context, so the real one's names never reach a command. The environment keeps nothing
# that would name the real App's key, Pushover, a private checkout or other repositories.
in_copy() {
  local dir="$WORK/factory"
  grep -qx "CLUSTER := $SCRATCH_CLUSTER" "$dir/Makefile" || die "work/factory's Makefile does not name $SCRATCH_CLUSTER: build again"
  grep -qx "  name: $SCRATCH_CLUSTER" "$dir/deploy/k3d/cluster.yaml" || die "work/factory's cluster.yaml does not name $SCRATCH_CLUSTER"
  # But in the copy's own cluster.pl, whose rule for the name is the one line that must spell it.
  if grep -rqE --exclude=cluster.pl -- "$REAL_CONTEXT([^-]|$)" "$dir/Makefile" "$dir/scripts" "$dir/.claude"; then
    die "work/factory still names $REAL_CONTEXT"
  fi
  (cd "$dir" && env -u GITHUB_APP_PRIVATE_KEY -u PUSHOVER_APP_TOKEN -u PUSHOVER_USER_KEY -u PRIVATE_DIR -u KUBECONFIG \
    -u FACTORY_REPOSITORY -u APP_REPOSITORY mise exec -- "$@")
}

# The scratch line stopped or started, or new work set off, as Martin's own commands: the copy's `make stop-the-line`,
# `make start-the-line` and `make new-work OFF=1`, which append the events as `factory line` does, with his operator
# role, whatever the store holds (a line never started has nothing to stop, and the command says so).
line_make() {
  [[ -f "$WORK/factory/Makefile" ]] || die "build first"
  case "${1:-}" in
    stop) in_copy make stop-the-line REASON='a patching test' ;;
    start) in_copy make start-the-line REASON='a patching test' ;;
    new-work-off) in_copy make new-work OFF=1 ;;
    take)
      [[ ${2:-} =~ ^[0-9]+$ ]] || die "line take wants a work item's number, not ${2:-nothing}"
      in_copy make take-the-line "ONLY=$2"
      ;;
    *) die "line takes stop, start, new-work-off or take <work item>, not ${1:-nothing}" ;;
  esac
}

# The scratch cluster, made by the factory copy's own `make up` at its baseline: Argo CD then deploys each copy's main.
up() {
  [[ -f "$WORK/factory.sha" ]] || die "build first"
  git -C "$WORK/factory" checkout -q --detach "$(cat "$WORK/factory.sha")"
  [[ -z "$(git -C "$WORK/factory" status --porcelain --untracked-files=no)" ]] || die "work/factory has changes: build again"
  security find-generic-password -s scratch-factory-github-app-key >/dev/null 2>&1 ||
    die "no scratch-factory-github-app-key in the Keychain: ./copies.sh app"
  in_copy pnpm install --frozen-lockfile --silent
  in_copy make up
  scan_state_keys
}

down() { in_copy make down; }

create() {
  [[ -f "$WORK/factory.sha" && -f "$WORK/app.sha" ]] || die "build first"
  for copy in "$FACTORY_COPY" "$APP_COPY"; do
    gh repo view "$copy" >/dev/null 2>&1 || gh repo create "$copy" --public --disable-wiki \
      --description "Scratch copy for the patching tests. Reset often; nothing here is real." >/dev/null
  done
  say "pushing the baselines"
  git -C "$WORK/factory" push -q "https://github.com/$FACTORY_COPY" "$(cat "$WORK/factory.sha"):refs/heads/main" 2>/dev/null \
    || push_baseline "$FACTORY_COPY" "$WORK/factory"
  git -C "$WORK/factory" push -q --force "https://github.com/$FACTORY_COPY" HEAD:refs/heads/baseline
  git -C "$WORK/app" push -q "https://github.com/$APP_COPY" "$(cat "$WORK/app.sha"):refs/heads/main" 2>/dev/null \
    || push_baseline "$APP_COPY" "$WORK/app"
  git -C "$WORK/app" push -q --force "https://github.com/$APP_COPY" HEAD:refs/heads/baseline
  say "settings"
  settings
}

# A reset that summoned Dependabot leaves a commit of its own on a copy's main (summon_dependabot): no part of the
# baseline, and the pin of the images is a newer push that Dependabot's pull requests are older than again. So a main
# that is the baseline and such commits alone is put back at the baseline; one with anything else on it is refused.
SUMMONED="chore(scratch): ask Dependabot to look now"
back_to_baseline() { # <copy> <its clone> <the baseline's commit> <main's commit>
  local copy=$1 dir=$2 base=$3 main=$4 beyond pushed=0
  [[ $main != "$base" ]] || return 0
  beyond=$(gh_retry api "repos/$copy/compare/$base...$main" \
    -q '[.status, .behind_by, ([.commits[].commit.message | split("\n")[0]] | unique | join("|"))] | @tsv') || return 1
  [[ $beyond == $'ahead\t0\t'"$SUMMONED" ]] || return 1
  say "$copy: main is the baseline and a commit that summoned Dependabot: put back at the baseline"
  ruleset "$copy" disabled
  git -C "$dir" push -q --force "https://github.com/$copy" "$base:refs/heads/main" || pushed=1
  ruleset "$copy" active
  return "$pushed"
}

# Each copy's build, on its main, makes its own images, signed by its own build.yml; the overlays then name them.
pin_images() {
  local f a
  f=$(git ls-remote "https://github.com/$FACTORY_COPY" refs/heads/main | cut -f1)
  a=$(git ls-remote "https://github.com/$APP_COPY" refs/heads/main | cut -f1)
  back_to_baseline "$FACTORY_COPY" "$WORK/factory" "$(cat "$WORK/factory.sha")" "$f" &&
    back_to_baseline "$APP_COPY" "$WORK/app" "$(cat "$WORK/app.sha")" "$a" ||
    die "the copies' main is not the baseline in work/: build, then reset, then pin-images"
  f=$(cat "$WORK/factory.sha")
  a=$(cat "$WORK/app.sha")
  worker 0
  # Both copies' builds at once: neither reads the other's.
  local started=()
  for pair in "$FACTORY_COPY:$f" "$APP_COPY:$a"; do
    local copy=${pair%%:*} sha=${pair#*:}
    say "build.yml on $copy at $sha"
    local since run=; since=$(date -u +%FT%TZ)
    gh_retry workflow run build.yml -R "$copy" --ref main
    # The run this dispatch started: by its event and its time, not merely the newest.
    for _ in $(seq 1 30); do
      run=$(gh_retry run list -R "$copy" -w build.yml -e workflow_dispatch -L 5 --json databaseId,createdAt,headSha \
        --jq "[.[] | select(.createdAt >= \"$since\" and .headSha == \"$sha\")][0].databaseId // empty")
      [[ -n $run ]] && break; sleep 10
    done
    [[ -n $run ]] || die "build.yml did not start in $copy"
    started+=("$copy:$run")
  done
  for pair in "${started[@]}"; do
    run_ok "${pair#*:}" "${pair%%:*}" || die "build.yml failed in ${pair%%:*} (run ${pair#*:})"
  done
  digest() { docker buildx imagetools inspect "$1" --format '{{json .Manifest}}' | jq -r .digest; }
  # The last ones stay, for the refusal record's signed builds (refusal_images).
  [[ -f "$STATE/images.env" ]] && cp "$STATE/images.env" "$STATE/images.prev.env"
  {
    echo "# The images each copy's own build made from its baseline (pin-images, $(date -u +%FT%TZ))."
    for name in factory factory-browser factory-runner console; do
      echo "DIGEST_${name//-/_}=$(digest "ghcr.io/$FACTORY_COPY/$name:$f")"
    done
    echo "DIGEST_website=$(digest "ghcr.io/$APP_COPY:$a")"
  } >"$STATE/images.env"
  cat "$STATE/images.env"
  # The pins go in a commit on top of the one the images were built from, never in a baseline built again: the review
  # gate passes a deploy as an exact pin only when the new image's commit descends from the one the pin replaces.
  local side
  for side in factory app; do
    local built=$f; [[ $side == app ]] && built=$a
    git -C "$WORK/$side" checkout -q -f --detach "$built"
    pin_overlays "$side"
    if [[ $side == factory ]]; then (cd "$WORK/factory" && refusal_images) || die "the refusal record's images failed"; fi
    commit "$WORK/$side" "chore(scratch): pin the images this copy's build made from its baseline"
    git -C "$WORK/$side" rev-parse HEAD >"$WORK/$side.sha"
  done
  push_baseline "$FACTORY_COPY" "$WORK/factory"
  push_baseline "$APP_COPY" "$WORK/app"
  worker 1
  say "pinned: factory $(cat "$WORK/factory.sha"), app $(cat "$WORK/app.sha")"
}

# Dependabot remembers a pull request for one dependency that is closed unmerged and skips that version for good; the
# real repositories have closed many, the copies none. So a copy's Dependabot pull request is closed when the real
# repository closed the same one, by title in any case, unmerged: the copy's Dependabot then skips what the real one
# skips.
# Every other open Dependabot pull request on a copy is closed too, but those the tests need (DEPENDABOT_KEEP_*, a
# regex over the lowercased title, in baseline.env): each runs the copy's CI on the organisation's shared runners at
# every reset, and closing one makes only the copy's Dependabot skip that version.
# One the tests need that is closed (by an earlier reset, or by the worker once main had its versions) is opened
# again: the newest closed one of each alternative of the regex (split at `|`) that no open one matches.
# Dependabot answers no `@dependabot reopen` on a closed pull request, so the harness reopens it itself, which GitHub
# allows while its branch exists, and asks Dependabot to make it again (`@dependabot recreate`): the branch it
# reopens stands on a main from before the baseline, and conflicts until Dependabot has built it on main as it is.
# Then, once for the copy, if one it reopened conflicts or its head is older than main's last move to the baseline,
# Dependabot is summoned to look at the copy (summon_dependabot), whose run rebuilds its own open pull requests.
# One kept as it is (DEPENDABOT_AS_IS_FACTORY, Playwright's, which test 22's worker must leave alone) is reopened and no
# more: Dependabot is not asked to make it again, which it does not answer on that one, and it is no reason to summon.
# One made again (DEPENDABOT_REMAKE_FACTORY, Postgres's, test 22's own) is a group's, which Dependabot opens again
# after a close ("Closing it will not ignore any of these versions"), and makes again only at its own times. Each
# build makes the baseline's commits anew, so one from an earlier baseline differs from main by every commit between
# them. So an open one that conflicts, or whose head is older than main's last move to the baseline, is closed, and
# Dependabot's acknowledgement waited for, a minute at most: it deletes the branch. The run that needs one then finds
# none open and summons Dependabot, which opens a fresh one on main as it is (harness.ts). A close Dependabot has not
# taken in is one it still holds as open, and a summon would bring none: that pull request is opened again and left.
# A closed one of these is never opened again here.
dependabot_as_is() { # <copy>: the regex of those kept on whatever base they have
  if [[ $1 == "$APP_COPY" ]]; then printf %s '^$'; else printf %s "${DEPENDABOT_AS_IS_FACTORY:-^$}"; fi
}
dependabot_remake() { # <copy>: the regex of those closed when stale, for a summon to bring afresh
  if [[ $1 == "$APP_COPY" ]]; then printf %s '^$'; else printf %s "${DEPENDABOT_REMAKE_FACTORY:-^$}"; fi
}
# One of Dependabot's made again, open: kept when it stands on the baseline as main has it, closed otherwise.
dependabot_fresh_or_closed() { # <copy> <number> <title> <branch>
  local copy=$1 n=$2 title=$3 branch=$4 oid head mergeable since
  since=$(baseline_pushed_at "$copy")
  oid=$(gh_retry pr view "$n" -R "$copy" --json headRefOid --jq .headRefOid)
  mergeable=$(gh_retry pr view "$n" -R "$copy" --json mergeable --jq .mergeable)
  head=$(gh_retry api "repos/$copy/commits/$oid" --jq .commit.committer.date)
  # Both are GitHub's UTC times to the second, which sort as text.
  if [[ $mergeable != CONFLICTING && ! $head < $since ]]; then
    echo "  kept Dependabot's #$n ($title): made since main was last put at the baseline"
    return 0
  fi
  gh_retry pr close "$n" -R "$copy" -c "Closed for the patching tests: it conflicts with main or is from before the baseline, and a run that needs one has Dependabot open it afresh." >/dev/null
  for _ in $(seq 1 12); do
    # Gone only on GitHub's 404: a 5xx that outlasts its tries is no answer, and the branch is asked for again.
    if gh_gone api "repos/$copy/git/ref/heads/$branch"; then
      echo "  closed Dependabot's #$n ($title): it conflicts with main or is from before the baseline, and Dependabot took the close"
      return 0
    fi
    sleep 5
  done
  gh_retry pr reopen "$n" -R "$copy" >/dev/null || true
  echo "  Dependabot did not take the close of #$n ($title) within a minute, so a summon would bring no other: opened again, as it is" >&2
}
dependabot_keep() { # <copy>: the regex of the pull requests its tests need
  if [[ $1 == "$APP_COPY" ]]; then printf %s "$DEPENDABOT_KEEP_APP"; else printf %s "$DEPENDABOT_KEEP_FACTORY"; fi
}
dependabot_only_needed() { # <copy>
  local copy=$1 keep as_is; keep=$(dependabot_keep "$1"); as_is=$(dependabot_as_is "$1")
  local remake; remake=$(dependabot_remake "$1")
  gh_retry pr list -R "$copy" --author app/dependabot --state open --limit 200 --json number,title,headRefName \
    --jq '.[] | "\(.number)\t\(.title | ascii_downcase)\t\(.headRefName)"' |
    while IFS=$'\t' read -r n title branch; do
      if ! grep -qE -- "$keep" <<<"$title"; then
        gh_retry pr close "$n" -R "$copy" -c "Closed for the patching tests: the copy keeps only the Dependabot pull requests they need." >/dev/null
        echo "  closed Dependabot's #$n ($title): no test needs it"
      elif grep -qE -- "$as_is" <<<"$title"; then
        echo "  kept Dependabot's #$n ($title) as it is"
      elif grep -qE -- "$remake" <<<"$title"; then
        dependabot_fresh_or_closed "$copy" "$n" "$title" "$branch"
      else
        # Made again on the baseline just pushed, so its checks are the baseline's, not a run from before the reset.
        gh_retry pr comment "$n" -R "$copy" -b "@dependabot recreate" >/dev/null
        echo "  asked Dependabot to recreate #$n ($title) on the baseline"
      fi
    done
  dependabot_reopen "$copy"
}
# When a copy's main was last put at its baseline, as GitHub's activity has it; where that no longer reaches it, when
# the baseline's commit was made (harness.ts's `baselinePushedAt`).
baseline_pushed_at() { # <copy>
  local copy=$1 sha at
  sha=$(gh_retry api "repos/$copy/commits/baseline" --jq .sha)
  at=$(gh_retry api "repos/$copy/activity?ref=refs/heads/main&per_page=100" \
    --jq "[.[] | select(.after == \"$sha\")][0].timestamp // empty")
  [[ -n $at ]] || at=$(gh_retry api "repos/$copy/commits/baseline" --jq .commit.committer.date)
  printf %s "$at"
}
dependabot_reopen() { # <copy>
  local copy=$1 keep as_is remake; keep=$(dependabot_keep "$1"); as_is=$(dependabot_as_is "$1"); remake=$(dependabot_remake "$1")
  local open closed one n title reopened=() since oid head mergeable behind=
  open=$(gh_retry pr list -R "$copy" --author app/dependabot --state open --limit 200 --json title --jq '.[].title | ascii_downcase')
  closed=$(gh_retry pr list -R "$copy" --author app/dependabot --state closed --limit 200 --json number,title,mergedAt \
    --jq '.[] | select(.mergedAt == null) | "\(.number)\t\(.title | ascii_downcase)"')
  while IFS= read -r one; do
    [[ -n $one && $one != '^$' ]] || continue
    grep -qE -- "$one" <<<"$open" && continue
    # One made again is never opened again: the run that needs it summons Dependabot for a fresh one.
    if tr '|' '\n' <<<"$remake" | grep -qxF -- "$one"; then continue; fi
    n=$(awk -F'\t' -v re="$one" '$2 ~ re { print $1; exit }' <<<"$closed")
    title=$(awk -F'\t' -v re="$one" '$2 ~ re { print $2; exit }' <<<"$closed")
    if [[ -n $n ]] && grep -qE -- "$as_is" <<<"$title"; then
      if gh_retry pr reopen "$n" -R "$copy" >/dev/null; then
        echo "  reopened Dependabot's #$n, kept as it is: a test needs it open ($one)"
      else
        echo "  Dependabot's #$n cannot be reopened: the test that needs it ($one) has none" >&2
      fi
    elif [[ -n $n ]]; then
      if gh_retry pr reopen "$n" -R "$copy" >/dev/null; then
        gh_retry pr comment "$n" -R "$copy" -b "@dependabot recreate" >/dev/null
        reopened+=("$n")
        echo "  reopened Dependabot's #$n and asked Dependabot to recreate it on main: a test needs it ($one)"
      else
        echo "  Dependabot's #$n cannot be reopened: the test that needs it ($one) has none" >&2
      fi
    else
      echo "  no pull request of Dependabot's matches $one, open or closed: the test that needs it has none" >&2
    fi
  done < <(tr '|' '\n' <<<"$keep")
  [[ ${#reopened[@]} -gt 0 ]] || return 0
  since=$(baseline_pushed_at "$copy")
  for n in "${reopened[@]}"; do
    oid=$(gh_retry pr view "$n" -R "$copy" --json headRefOid --jq .headRefOid)
    mergeable=$(gh_retry pr view "$n" -R "$copy" --json mergeable --jq .mergeable)
    head=$(gh_retry api "repos/$copy/commits/$oid" --jq .commit.committer.date)
    # Both are GitHub's UTC times to the second, which sort as text.
    if [[ $mergeable == CONFLICTING || $head < $since ]]; then behind=$n; fi
  done
  if [[ -n $behind ]]; then
    echo "  #$behind conflicts with main or is from before the baseline: summoning Dependabot to rebuild it"
    if [[ $copy == "$APP_COPY" ]]; then summon_dependabot app; else summon_dependabot factory; fi
  fi
}

# The App's pull requests a reset closed, changed so the watches forget them: the pin watch opens no pull request for a
# file's moves while a closed, unmerged one of the App's on that branch carries the same edits' mark in its description
# and the App did not close it (closedByMartin in apps/factory/src/github/pins.ts),
# and a reset closes them as Martin's login. So the title becomes `chore(reset): <its subject>`, which the deploy watch's title (`chore(deploy): …`) no longer matches and the title check still passes, and the mark loses its hash. A pull request
# cannot be deleted.
forget_closed() { # <copy>
  local copy=$1
  # shellcheck source=/dev/null
  source "$SKILL/app.env"
  gh_retry pr list -R "$copy" --author "app/$SCRATCH_APP_SLUG" --state closed --limit 500 --json number,title,mergedAt,body \
    --jq '.[] | select(.mergedAt == null) | select((((.title | startswith("chore(reset): ")) or (.title | startswith("[reset] "))) | not) or (.body | test("<!-- factory: pin-edits [0-9a-f]{64} -->"))) | "\(.number)\t\(.title)"' |
    while IFS=$'\t' read -r n title; do
      # The body in a file, not a pipe, so the edit can be made again (gh_retry).
      local body; body=$(mktemp)
      gh_retry pr view "$n" -R "$copy" --json body --jq .body | sed -E 's/<!-- factory: pin-edits [0-9a-f]{64} -->/<!-- factory: pin-edits reset -->/' >"$body" &&
        gh_retry pr edit "$n" -R "$copy" --title "chore(reset): $(printf %s "${title#\[reset\] }" | sed -E "s/^[a-z]+(\\([a-z0-9-]+\\))?!?: //")" --body-file "$body" >/dev/null && echo "  retitled #$n, closed by a reset"
      rm -f "$body"
    done
}

dependabot_like_real() { # <copy> <real>
  local copy=$1 real=$2 closed keep; keep=$(dependabot_keep "$1")
  closed=$(gh_retry pr list -R "$real" --author app/dependabot --state closed --limit 500 --json title,mergedAt \
    --jq '.[] | select(.mergedAt == null) | .title | ascii_downcase')
  gh_retry pr list -R "$copy" --author app/dependabot --state open --limit 200 --json number,title \
    --jq '.[] | "\(.number)\t\(.title | ascii_downcase)"' |
    while IFS=$'\t' read -r n title; do
      # One a test needs stays, whatever the real repository did with its own of that title.
      if grep -qE -- "$keep" <<<"$title"; then continue; fi
      if grep -qxF "$title" <<<"$closed"; then
        gh_retry pr close "$n" -R "$copy" -c "Closed as $real closed it: the copy's Dependabot skips what the real one skips." >/dev/null
        echo "  closed Dependabot's #$n ($title), as $real did"
      fi
    done
}

reset_one() { # <copy> <dir>
  local copy=$1 dir=$2
  say "reset $copy"
  # Pull requests: everything but Dependabot's is closed and its branch deleted. Dependabot's are closed by their
  # own rules (dependabot_like_real, dependabot_only_needed): closing one for a single dependency tells Dependabot to
  # skip that version for good.
  gh_retry pr list -R "$copy" --state open --limit 200 --json number,author,headRefName \
    --jq '.[] | select(.author.login != "app/dependabot") | "\(.number) \(.headRefName)"' |
    while read -r n branch; do gh_retry pr close "$n" -R "$copy" --delete-branch >/dev/null || true; done
  # Every other branch but main, baseline and Dependabot's.
  gh_retry api --paginate "repos/$copy/branches" --jq '.[].name' |
    { grep -vxE 'main|baseline|dependabot/.*' || true; } | while read -r b; do
      gh_retry api -X DELETE "repos/$copy/git/refs/heads/$b" >/dev/null || true
    done
  # Issues (the worker's), deleted, so the next run's numbers and texts are its own.
  gh_retry issue list -R "$copy" --state all --limit 500 --json id --jq '.[].id' | while read -r id; do
    gh_retry api graphql -f query='mutation($id:ID!){deleteIssue(input:{issueId:$id}){clientMutationId}}' -f id="$id" >/dev/null
  done
  # Releases and every tag, which release-please makes from merges after the baseline.
  gh_retry release list -R "$copy" --limit 200 --json tagName --jq '.[].tagName' | while read -r t; do
    gh_retry release delete "$t" -R "$copy" --yes --cleanup-tag >/dev/null || true
  done
  gh_retry api --paginate "repos/$copy/tags" --jq '.[].name' | while read -r t; do
    gh_retry api -X DELETE "repos/$copy/git/refs/tags/$t" >/dev/null || true
  done
  # The scan's sealed state (the artifact `state`), so the next scan starts its clocks afresh: every image's digest
  # and chart's version it finds is then first seen that day, and waits its days. The copy's scan puts the sightings in
  # the state it writes this many days back (staged/factory/28-…, which reads the variable), so the scan after it
  # lists them: a run reads both scans (test 28). Fourteen is the longest wait there is (`WAITS.major`,
  # policy/vulnerabilities.ts), so a fix in any lane has waited.
  gh_retry variable set SCRATCH_CONTENT_SEEN_DAYS_AGO -R "$copy" -b "${CONTENT_SEEN_DAYS_AGO:-14}" >/dev/null
  # A scan still running (the baseline's own push starts one) would upload its state after the delete below, and the
  # next scan would read it: each is cancelled, and the delete waits until none runs, five minutes at most.
  local scans waited=0
  while scans=$(gh_retry run list -R "$copy" -w vulnerabilities.yml --limit 20 --json databaseId,status \
    --jq '[.[] | select(.status != "completed") | .databaseId] | join(" ")') && [[ -n "$scans" ]]; do
    for run in $scans; do gh run cancel "$run" -R "$copy" >/dev/null 2>&1 || true; done
    (( waited >= 300 )) && die "a scan of $copy is still running five minutes after it was cancelled: $scans"
    sleep 10; waited=$((waited + 10))
  done
  gh_retry api --paginate "repos/$copy/actions/artifacts?name=state" --jq '.artifacts[].id' | while read -r id; do
    gh_retry api -X DELETE "repos/$copy/actions/artifacts/$id" >/dev/null || true
  done
  # Code scanning: every analysis, and so every alert, so the next scan finds its findings anew.
  # An analysis GitHub lists and then answers 404 for (one a delete before it took with it) is passed over, not the
  # end: stopping there left every analysis after it, and their alerts gave the next scan each fix's day, so no
  # content waited (test 28). What is left once no other can be deleted is said.
  local next gone=' ' left
  while next=$(gh_retry api "repos/$copy/code-scanning/analyses?per_page=100" --jq '[.[] | select(.deletable) | .id] | join(" ")' 2>/dev/null) \
    && next=$(for id in $next; do [[ $gone == *" $id "* ]] || { echo "$id"; break; }; done) && [[ -n "$next" ]]; do
    gh_retry api -X DELETE "repos/$copy/code-scanning/analyses/$next?confirm_delete=true" >/dev/null 2>&1 || gone+="$next "
  done
  # With none left the list itself answers 404, "no analysis found": that alone is none. A list that cannot be read
  # ends the reset, as a scan on alerts nobody counted is the fault this is here to stop.
  if gh_gone api "repos/$copy/code-scanning/analyses?per_page=1"; then
    left=0
  else
    left=$(gh_retry api "repos/$copy/code-scanning/analyses?per_page=100" --jq 'length') ||
      die "code scanning's analyses of $copy could not be read after the delete"
  fi
  [[ $left == 0 ]] || echo "  code scanning still has $left analyses of $copy that could not be deleted: their alerts give the next scan its days" >&2
  # main, back to the baseline.
  local was; was=$(git ls-remote "https://github.com/$copy" refs/heads/main | cut -f1)
  push_baseline "$copy" "$dir"
  # A main already at the baseline gets no push, so no CodeQL push run makes the analysis just deleted again, and the
  # scan stops at code scanning's 404. Its last push run on the baseline is run again instead.
  local sha; sha=$(git -C "$dir" rev-parse HEAD)
  if [[ $was == "$sha" ]]; then
    local codeql
    codeql=$(gh_retry run list -R "$copy" -w codeql.yml -e push -c "$sha" -L 1 --json databaseId --jq '.[0].databaseId // empty')
    if [[ -n $codeql ]] && gh_retry run rerun "$codeql" -R "$copy" >/dev/null; then
      echo "  main was already the baseline: CodeQL's push run $codeql on it runs again, for an analysis of main"
    else
      echo "  main was already the baseline, and CodeQL has no push run on it to run again: no analysis of main until one" >&2
    fi
  fi
  local real=$FACTORY_REAL; [[ $copy == "$APP_COPY" ]] && real=$APP_REAL
  dependabot_like_real "$copy" "$real"
  dependabot_only_needed "$copy"
  forget_closed "$copy"
}

# Dependabot looks at a repository on its own day of the week, and at once when a push to main changes
# .github/dependabot.yml. So, for the test of its own pull request (20), one commit on the app copy's main that
# rewrites a last comment line of that file: Martin's, made by git under his signing configuration, as the copy's
# ruleset wants verified signatures and the contents API's commits are not his; pushed with the ruleset off for the
# push alone, as a baseline is. Its run is the Actions run "github_actions in /. - Update #…", within the minute.
# On the factory copy the same, from the factory's clone, for a pull request of Dependabot's opened again
# (dependabot_reopen). The copy's main is then one commit past its baseline.
summon_dependabot() { # [factory|app]
  local side=${1:-app}
  [[ $side == factory || $side == app ]] || die "summon-dependabot takes factory or app, not $side"
  local dir="$WORK/$side" copy=$APP_COPY file=.github/dependabot.yml pushed=0
  [[ $side == app ]] || copy=$FACTORY_COPY
  git -C "$dir" fetch -q "https://github.com/$copy" main
  git -C "$dir" checkout -q -f --detach FETCH_HEAD
  perl -ni -e 'print unless /^# Dependabot was last asked to look on /' "$dir/$file"
  echo "# Dependabot was last asked to look on $(date -u +%FT%TZ)." >>"$dir/$file"
  git -C "$dir" add "$file"
  git -C "$dir" -c commit.gpgsign=true commit -q -m "$SUMMONED" \
    -m "Scratch copy for the patching tests: not the real repository." ||
    die "the commit that summons Dependabot was not made (is a signing key set?)"
  ruleset "$copy" disabled
  git -C "$dir" push -q "https://github.com/$copy" HEAD:refs/heads/main || pushed=1
  ruleset "$copy" active
  [[ $pushed == 0 ]] || die "could not push the commit that summons Dependabot to $copy"
  say "summoned Dependabot on $copy at $(git -C "$dir" rev-parse --short HEAD)"
}

# One signed commit of Martin's on a copy's main, pushed with the ruleset off for the push alone, as a baseline is: the
# clone is put at the copy's main first, <edit> changes it, and a change that leaves the tree as it was is refused.
commit_on_main() { # <copy> <dir> <subject> <edit command…>
  local copy=$1 dir=$2 subject=$3 pushed=0; shift 3
  git -C "$dir" fetch -q "https://github.com/$copy" main
  git -C "$dir" checkout -q -f --detach FETCH_HEAD
  (cd "$dir" && "$@")
  if git -C "$dir" diff --quiet; then die "$subject: nothing on $copy's main to change"; fi
  git -C "$dir" add -A
  git -C "$dir" -c commit.gpgsign=true commit -q -m "$subject" \
    -m "Scratch copy for the patching tests: not the real repository." ||
    die "the commit was not made (is a signing key set?): $subject"
  ruleset "$copy" disabled
  git -C "$dir" push -q "https://github.com/$copy" HEAD:refs/heads/main || pushed=1
  ruleset "$copy" active
  [[ $pushed == 0 ]] || die "could not push to $copy: $subject"
  say "on $copy's main at $(git -C "$dir" rev-parse --short HEAD): $subject"
}

# W3b: an image's move put on the app copy's main before the line takes its ticket, as another change would have made
# it: the pin's tag, and its digest if it has one, written to the scan's target in the file that pins it.
move_on_main() { # <file> <image> <tag> <tag@digest>
  local file=${1:?the file that pins it} image=${2:?the image} from=${3:?its tag} to=${4:?the target, tag@digest}
  [[ $to =~ ^[A-Za-z0-9._-]+@sha256:[0-9a-f]{64}$ ]] || die "move-on-main: $to is not a tag and a digest"
  # shellcheck disable=SC2016
  IMAGE=$image FROM=$from TO=$to commit_on_main "$APP_COPY" "$WORK/app" "chore(scratch): move $image to ${to%%@*}" \
    perl -pi -e 's{\Q$ENV{IMAGE}\E:\Q$ENV{FROM}\E(\@sha256:[0-9a-f]{64})?(?!\S)}{$ENV{IMAGE}:$ENV{TO}}' "$file"
}

# Tests 27 and 34: a merged move's pins put back on a copy's main, as Martin reverting its merge: `git revert` of
# the merge's one commit, signed, pushed with the ruleset off for the push alone. `[skip ci]` in the subject, so no
# build and no deploy pin follow it, which would roll the factory, or the app, mid-test; the run dispatches the scan
# that reads it.
revert_move() { # <merge commit> [factory|app]
  local merge=${1:?the merge commit of the move to put back} side=${2:-factory} dir copy pushed=0
  case $side in
    factory) dir="$WORK/factory" copy=$FACTORY_COPY ;;
    app) dir="$WORK/app" copy=$APP_COPY ;;
    *) die "revert-move takes factory or app, not $side" ;;
  esac
  [[ $merge =~ ^[0-9a-f]{7,40}$ ]] || die "revert-move: $merge is no commit"
  git -C "$dir" fetch -q "https://github.com/$copy" main
  git -C "$dir" checkout -q -f --detach FETCH_HEAD
  git -C "$dir" merge-base --is-ancestor "$merge" HEAD || die "revert-move: $merge is not on $copy's main"
  git -C "$dir" revert --no-commit "$merge" >/dev/null || {
    git -C "$dir" revert --abort 2>/dev/null || true
    die "revert-move: $merge does not revert cleanly on main"
  }
  if git -C "$dir" diff --cached --quiet; then die "revert-move: main no longer has what $merge changed"; fi
  git -C "$dir" -c commit.gpgsign=true commit -q -m "chore(scratch): put back what ${merge:0:7} moved [skip ci]" \
    -m "This reverts commit $merge." -m "Scratch copy for the patching tests: not the real repository." ||
    die "the commit was not made (is a signing key set?): revert-move"
  ruleset "$copy" disabled
  git -C "$dir" push -q "https://github.com/$copy" HEAD:refs/heads/main || pushed=1
  ruleset "$copy" active
  [[ $pushed == 0 ]] || die "could not push the revert of $merge to $copy"
  say "on $copy's main at $(git -C "$dir" rev-parse HEAD): put back what ${merge:0:7} moved"
}

# reset [factory|app] [--store]: both copies unless one is named; --store also puts the scratch store back to its clean
# point (store-restore).
reset() {
  local sides=() store=
  for a in "$@"; do
    case $a in
      factory | app) sides+=("$a") ;;
      --store) store=1 ;;
      *) die "reset takes factory, app and --store, not $a" ;;
    esac
  done
  [[ ${#sides[@]} -gt 0 ]] || sides=(factory app)
  [[ -z $store || -f "$STORE_DUMP" ]] || die "no clean store saved: ./copies.sh store-save first"
  [[ -f "$WORK/factory.sha" && -f "$WORK/app.sha" ]] || build
  # The scratch cluster's GitHub worker stops while the copies are reset, so it opens nothing on one half reset, and
  # starts again on the baseline.
  worker 0
  local side
  for side in "${sides[@]}"; do
    git -C "$WORK/$side" checkout -q --detach "$(cat "$WORK/$side.sha")"
    local copy=$FACTORY_COPY; [[ $side == app ]] && copy=$APP_COPY
    reset_one "$copy" "$WORK/$side"
  done
  # KEEP_WORKER_DOWN=1 leaves the worker stopped (confirm.sh's batch D, which starts it once main is on a commit the
  # merge queue ran: `./copies.sh worker 1`), or it opens the deploy pull request on the pushed baseline at once.
  [[ -n ${KEEP_WORKER_DOWN:-} ]] || worker 1
  [[ -z $store ]] || store_restore
  say "reset done (${sides[*]}${store:+, and the store}): factory $(cat "$WORK/factory.sha"), app $(cat "$WORK/app.sha")"
}

# The scratch store at a clean point, Martin's passkey and controls in it (../SKILL.md), so a reset can
# start the line from nothing without him. A dump of the schema `public` as its owner, kept beside the clones,
# readable by Martin alone: it holds his passkey's public key and his sessions.
STORE_DUMP="$WORK/store-clean.dump"

psql_scratch() { kubectl --context "$SCRATCH_CONTEXT" -n factory exec -i statefulset/postgres -- "$@"; }

store_save() {
  kubectl config get-contexts -o name | grep -qx "$SCRATCH_CONTEXT" || die "no scratch cluster"
  local open
  open=$(psql_scratch psql -U factory -d factory -At -c \
    "select count(distinct work_item) from events where type = 'work-item.opened' and work_item not in
       (select work_item from events where type = 'work-item.closed')")
  [[ $open == 0 ]] || echo "  note: the store holds $open work items opened and not closed; the snapshot keeps them"
  (umask 077 && psql_scratch pg_dump -U factory -d factory -n public -Fc >"$STORE_DUMP.new") &&
    mv "$STORE_DUMP.new" "$STORE_DUMP" || die "pg_dump failed"
  say "saved the scratch store's clean point: $STORE_DUMP ($(du -h "$STORE_DUMP" | cut -f1))"
}

# Every Deployment in `factory` that reads the store stops (root's automated sync off meanwhile), the schema is dropped
# and the dump restored as its owner (the roles and their passwords are the cluster's, not the schema's, and stay), the
# artifacts are emptied as `make real-store` empties them, and each starts again with nothing cached.
store_restore() {
  [[ -f "$STORE_DUMP" ]] || die "no clean store saved: ./copies.sh store-save first"
  local k="kubectl --context $SCRATCH_CONTEXT"
  $k config get-contexts -o name >/dev/null
  $k -n argocd patch application root --type json -p '[{"op":"remove","path":"/spec/syncPolicy/automated"}]' >/dev/null 2>&1 || true
  local deploys; deploys=$($k -n factory get deploy -o name)
  # shellcheck disable=SC2086
  $k -n factory scale $deploys --replicas=0 >/dev/null
  $k -n factory wait pod -l 'app.kubernetes.io/name,app.kubernetes.io/name notin (postgres)' --for=delete --timeout=3m >/dev/null 2>&1 || true
  # The runs a restored store forgets: their step Jobs and their work volumes in `runners`, whose quota (six) would
  # otherwise stop the next Build step ("exceeded quota: runners").
  $k -n runners delete jobs --all --wait=false >/dev/null 2>&1 || true
  $k -n runners delete pvc --all >/dev/null || echo "  could not delete the work volumes in runners" >&2
  # The dump makes the schema itself. It goes into the pod as a file: pg_restore reading it through `kubectl exec`'s
  # stdin never started.
  $k -n factory cp "$STORE_DUMP" postgres-0:/tmp/store.dump -c postgres || die "could not copy the dump to postgres-0"
  psql_scratch psql -U factory -d factory -v ON_ERROR_STOP=1 -q -c 'drop schema if exists public cascade' ||
    die "could not drop the store's schema"
  # Postgres 18.7 stamps each column with an option, pg_attver, that 18.6 refuses, and a reset puts the factory copy's
  # Postgres back to 18.6: the dump is restored as SQL without those lines, which either version takes.
  $k -n factory exec postgres-0 -c postgres -- sh -c \
    "set -o pipefail; pg_restore -f - /tmp/store.dump | grep -v 'SET (pg_attver=' | psql -U factory -d factory -v ON_ERROR_STOP=1 -q >/dev/null" ||
    die "the restore failed: the store has no schema; ./copies.sh store-restore again"
  $k -n factory exec postgres-0 -c postgres -- rm -f /tmp/store.dump
  # The dump predates the baseline's newest migrations, and the migrate Job is a hook of root's sync, which a restore
  # does not start: a copy of the Job, without the hook's marks, brings the store to the baseline's schema before any
  # worker reads it. Without it the GitHub worker cannot read the level (0054) and queues nothing. The copy is made from
  # the baseline's own render, not the live Job, which Argo CD deletes before each sync's and may not be there.
  $k -n factory delete job migrate-after-restore --ignore-not-found >/dev/null
  (cd "$WORK/factory" && kubectl kustomize deploy/overlays/local | node --input-type=module -e '
      import { parseAllDocuments, stringify } from "yaml";
      let text = ""; for await (const chunk of process.stdin) text += chunk;
      const jobs = parseAllDocuments(text).map((d) => d.toJS()).filter((d) => d?.kind === "Job" && d.metadata.name === "migrate");
      if (jobs.length !== 1) { console.error(`${jobs.length} migrate Jobs in the render`); process.exit(1); }
      const [job] = jobs;
      job.metadata = { name: "migrate-after-restore", namespace: job.metadata.namespace, labels: job.metadata.labels };
      process.stdout.write(stringify(job));') | $k apply -f - >/dev/null || die "could not make the migrate Job from the baseline's render"
  $k -n factory wait job/migrate-after-restore --for=condition=Complete --timeout=3m >/dev/null ||
    die "the migrations did not run after the restore: kubectl -n factory logs job/migrate-after-restore"
  $k -n factory logs job/migrate-after-restore | grep -E 'Applied|migration' | sed 's/^/  /' || true
  $k -n factory delete job migrate-after-restore >/dev/null
  psql_scratch psql -U factory -d factory -q -c "select pg_notify('events', '0')" >/dev/null
  (cd "$WORK/factory" && sed "s|image: postgres\$|image: $($k -n factory get statefulset postgres -o jsonpath='{.spec.template.spec.containers[0].image}')|" \
    deploy/k3d/artifacts-copier.yaml) | $k apply -f - >/dev/null
  $k -n factory wait pod/artifacts-copier --for=condition=Ready --timeout=2m >/dev/null
  $k -n factory exec artifacts-copier -- find /var/lib/factory/artifacts -mindepth 1 -delete
  $k -n factory delete pod artifacts-copier --wait=false >/dev/null
  # shellcheck disable=SC2086
  $k -n factory scale $deploys --replicas=1 >/dev/null
  $k -n argocd patch application root --type merge -p '{"spec":{"syncPolicy":{"automated":{"prune":true,"selfHeal":true}}}}' >/dev/null
  for d in $deploys; do $k -n factory rollout status "$d" --timeout=5m >/dev/null || echo "  not ready: $d"; done
  say "the scratch store is back at its clean point ($STORE_DUMP)"
}

# The scratch cluster's GitHub worker, at <replicas>, if there is a scratch cluster (never the real one's). It starts
# reading the pin watch's moves as batch.env has them now (pin_watch).
# Argo CD self-heals root, so root's automated sync is off while the worker is stopped, and back as main sets it after.
worker() {
  kubectl config get-contexts -o name | grep -qx "$SCRATCH_CONTEXT" || return 0
  local k="kubectl --context $SCRATCH_CONTEXT"
  if [[ $1 == 0 ]]; then
    $k -n argocd patch application root --type json -p '[{"op":"remove","path":"/spec/syncPolicy/automated"}]' >/dev/null 2>&1 || true
    $k -n factory scale deploy/github --replicas=0 >/dev/null
    $k -n factory wait pod -l app.kubernetes.io/name=github --for=delete --timeout=2m >/dev/null
  else
    pin_watch
    $k -n factory scale deploy/github --replicas=1 >/dev/null
    $k -n argocd patch application root --type merge -p '{"spec":{"syncPolicy":{"automated":{"prune":true,"selfHeal":true}}}}' >/dev/null
  fi
  echo "  the scratch cluster's GitHub worker: $1"
}

status() {
  for copy in "$FACTORY_COPY" "$APP_COPY"; do
    say "$copy"
    echo "main     $(git ls-remote "https://github.com/$copy" refs/heads/main | cut -c1-12)"
    echo "baseline $(git ls-remote "https://github.com/$copy" refs/heads/baseline | cut -c1-12)"
    echo "open PRs $(gh pr list -R "$copy" --json number --jq length)"
    echo "issues   $(gh issue list -R "$copy" --state all --json number --jq length)"
  done
}

case "${1:-}" in
  app) (cd "$REPO" && mise exec -- node "$HERE/app.ts") ;;
  up) up ;;
  down) down ;;
  applies) applies ;;
  build) build ;;
  check) check ;;
  create) create ;;
  settings) settings ;;
  pin-images) pin_images ;;
  reset) shift; reset "$@" ;;
  store-save) store_save ;;
  store-restore) store_restore ;;
  dependabot) dependabot_like_real "$FACTORY_COPY" "$FACTORY_REAL"; dependabot_like_real "$APP_COPY" "$APP_REAL"
    dependabot_only_needed "$FACTORY_COPY"; dependabot_only_needed "$APP_COPY" ;;
  forget-closed) forget_closed "$FACTORY_COPY"; forget_closed "$APP_COPY" ;;
  status) status ;;
  worker) worker "${2:?0 or 1}" ;;
  line) line_make "${2:-}" "${3:-}" ;;
  summon-dependabot) summon_dependabot "${2:-app}" ;;
  reopen-dependabot)
    case "${2:-}" in
      factory) dependabot_reopen "$FACTORY_COPY" ;;
      app) dependabot_reopen "$APP_COPY" ;;
      '') dependabot_reopen "$FACTORY_COPY"; dependabot_reopen "$APP_COPY" ;;
      *) die "reopen-dependabot takes factory or app, not $2" ;;
    esac ;;
  move-on-main) shift; move_on_main "$@" ;;
  revert-move) revert_move "${2:-}" "${3:-factory}" ;;
  pin-watch) pin_watch ;;
  *) sed -n '2,44p' "$0"; exit 2 ;;
esac
