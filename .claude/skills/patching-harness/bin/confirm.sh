#!/usr/bin/env bash
# The confirming pass: every test the harness runs, on one code baseline, in batches of a few, at Guarded.
#   ./confirm.sh <a directory for its baseline logs>
#   STEPS="A W" ./confirm.sh <dir> runs some of its steps (A B apps W; all by default).
#   KEEP_BASELINE=1 runs them on the baseline as built; without it the baseline is built first, and what its scans
#   list is held to what the tests stand on (LISTING=no leaves that check out).
#   APP_TESTS="12 20" names the app tests the apps step runs, in that order (all three by default).
#   LIMIT=90 gives every run that limit in place of its own, 75 minutes for a factory batch and 60 for an app's test.
#   A limit is a cap, not a wait: a run ends once every test is decided.
# It prints one section a step, and `harness.ts summary` at the end. One baseline (every staged set-up, no
# STAGED_EXTRA) serves them all: a batch differs only in the moves the pin watch takes, which the harness's reset of the
# factory copy gives the scratch worker. A batch's PIN_WATCH_ONLY is written to the state folder's batch.env (copies.sh),
# never to a tracked file. The app's tests run with the factory copy at rest: at its baseline, the pin watch taking no
# move (at_rest).
H="$(cd "$(dirname "$0")" && pwd)"
STATE="${PATCHING_HARNESS_STATE:-$(dirname "$(git -C "$H" rev-parse --path-format=absolute --git-common-dir)")/scratch/patching-harness}"
BATCH="$STATE/batch.env"
mkdir -p "$STATE" && touch "$BATCH"
R=the-roganator/cv-software-factory-scratch
APP_COPY=the-roganator/cv-worlds-worst-website-scratch
LOGS=${1:?a directory for the baseline logs}
mkdir -p "$LOGS"
# The pass, by its folder's name: each run the harness starts records it, and the summary reads only this pass's runs.
export PATCHING_PASS; PATCHING_PASS=$(basename "$LOGS")
STEPS=${STEPS:-A B apps W}
want() { [[ " $STEPS " == *" $1 "* ]]; }
k() { kubectl --context k3d-software-factory-scratch "$@"; }

# What broke: one step's failure does not stop the next, but each is said at once and again after the summary, and the
# pass then exits 1. A verdict of FAIL is the summary's, not a break.
broken=()
broke() { broken+=("$*"); echo "BROKE: $*"; }
# The autonomy level, written to the scratch store.
level() { # <level>
  (cd "$H" && ./level.sh "$1") >/dev/null || { broke "level $1"; return 1; }
}
# A harness run, its report shown whole, from its `run <id>` line, so no verdict is cut however many tests the batch
# has; of a run that ended before its report, its last lines.
harness() { # <lines without a report> <args…>
  local lines=$1 out status from; shift
  out=$(cd "$H" && mise exec -- node harness.ts "$@" 2>&1); status=$?
  from=$(grep -n '^run [^ ]*  .*finished  limit ' <<<"$out" | tail -1 | cut -d: -f1)
  if [ -n "$from" ]; then tail -n +"$from" <<<"$out"; else tail -"$lines" <<<"$out"; fi | cut -c1-700
  [ "$status" -eq 0 ] || broke "harness.ts $*"
}

# The switches of the title check that fails on purpose (staged/factory/15-checks-red-on-purpose.patch): repository
# variables the catalogue names for W2, set just before its run and cleared after it, and on any exit, as one left
# set makes red every pull request whose title it names (the harness refuses to run beside one).
red_on() { # <test>
  (cd "$H" && mise exec -- node harness.ts variables "$1") | while IFS=$'\t' read -r repo name value; do
    gh variable set "$name" -R "$repo" -b "$value" >/dev/null && echo "set $name on $repo: $value"
  done
}
red_off() {
  local repo name
  for repo in "$R" "$APP_COPY"; do
    for name in $(gh variable list -R "$repo" --json name -q '.[].name | select(startswith("SCRATCH_RED_"))'); do
      gh variable delete "$name" -R "$repo" && echo "cleared $name on $repo"
    done
  done
}
trap red_off EXIT
# A signal ends the pass through the same exit, so no switch is left set.
trap 'exit 130' INT
trap 'exit 143' TERM HUP

# A batch: the moves the scratch pin watch takes, in batch.env. No baseline is built for it: the harness's own reset of
# the factory copy writes them where the worker reads them as it starts (copies.sh's pin_watch).
batch() { # <tests>
  # Written by the harness, which reads the line back as copies.sh will before it says so.
  (cd "$H" && mise exec -- node harness.ts batch "$1") || { broke "batch $1"; return 1; }
}
# No STAGED_EXTRA in batch.env: this baseline is the shared one. Written whole, as a filter that reads no line of an
# empty file appends none to it.
no_extra() {
  { grep -v '^STAGED_EXTRA=' "$BATCH" || true; } >"$BATCH.new" && mv "$BATCH.new" "$BATCH"
}
# A baseline: built, checked, reset and pinned, then root Synced and Healthy.
baseline() { # <log>
  echo "real repo queued: $(gh run list -R the-roganator/cv-software-factory --status queued -L 100 --json databaseId -q length)"
  for step in build check reset pin-images; do
    echo "== $step $(date -u +%H:%MZ)"
    (cd "$H" && ./copies.sh "$step") >>"$1" 2>&1 || {
      echo "FAILED at $step"
      grep -n "FAIL \|AssertionError\|copies.sh:\|error:" "$1" | tail -8 | cut -c1-300
      broke "baseline: $step (see $1)"
      return 1
    }
  done
  # On the commit pin-images pushed, so a look before Argo CD has seen that push is not taken for it.
  await_root baseline "$(cat "$STATE/work/factory.sha")"
}
# Root Synced and Healthy, waited for up to 30 minutes; with a commit named, on that commit, so a look that comes
# before Argo CD has seen a push is not taken for the push's.
# The app's release of its baseline goes through the full canary, which no test judges, and one that takes the app
# back past an ordinary fix (a work item run between campaigns) is rightly aborted: the baseline is the tests'
# starting point, so while it is in flight or aborted it is promoted whole (a full promotion asked twice is one),
# and root is waited for until Synced and Healthy, the Rollout with it.
await_root() { # <what waits for it> [<the factory copy's commit root must be on>]
  local state app_main synced phase on
  app_main=$(gh api "repos/$APP_COPY/commits/main" -q .sha)
  for _ in $(seq 1 90); do
    state=$(k -n argocd get app root -o jsonpath='{.status.sync.status} {.status.health.status}')
    on=$(k -n argocd get app root -o jsonpath='{.status.sync.revision}')
    [ "$state" = "Synced Healthy" ] && { [ -z "${2:-}" ] || [ "$on" = "$2" ]; } && break
    [ "$state" = "Synced Healthy" ] && state="Synced Healthy at ${on:0:7}, not ${2:0:7}"
    # Argo CD looks at the copies' main every few minutes: asked to look now, it takes the baseline just pushed at
    # once. A refresh reads git and each resource's health again and changes nothing in the cluster.
    k -n argocd annotate application root website argocd.argoproj.io/refresh=normal --overwrite >/dev/null 2>&1 || true
    synced=$(k -n argocd get app website -o jsonpath='{.status.sync.revision}')
    phase=$(k -n website get rollout website -o jsonpath='{.status.phase}')
    if [ "$synced" = "$app_main" ] && [ -n "$phase" ] && [ "$phase" != Healthy ]; then
      kubectl argo rollouts --context k3d-software-factory-scratch -n website promote --full website >/dev/null
    fi
    sleep 20
  done
  echo "root: $state $(date -u +%H:%MZ)"
  if [ "$state" != "Synced Healthy" ]; then
    broke "$1: root is $state after 30 minutes, not Synced Healthy"
    return 1
  fi
}
# The factory copy at rest, for the app's tests: the pin watch told no move, the copy back at its baseline with
# everything of the App's closed, and root Synced and Healthy on it. An app's test is judged clean on one look at every
# pod, so nothing of the factory copy's may merge and roll the factory under it; the harness refuses an app run
# otherwise. Nothing is done when the copy already rests (`harness.ts rests`), but the pin watch is told no move, which
# each app run's own restart of the worker gives it.
at_rest() { # <log>
  batch none || return 1
  if (cd "$H" && mise exec -- node harness.ts rests); then return 0; fi
  echo "== the factory copy back to its baseline, the pin watch taking no move $(date -u +%H:%MZ)"
  (cd "$H" && ./copies.sh reset factory) >>"$1" 2>&1 || { broke "the factory copy's reset (see $1)"; return 1; }
  await_root "the factory copy at rest" "$(gh api "repos/$R/commits/main" -q .sha)"
}
campaign() { harness 22 factory "$@" --limit "${LIMIT:-75}"; }
# What the watches said of their branches after the run's own restart of the worker.
watches() {
  echo "--- the watches after the run's restart:"
  k -n factory logs deploy/github --since=90m |
    grep -o '"msg":"[^"]*deploy branch[^"]*"\|"msg":"made the deploy pull request again[^"]*"\|"msg":"[^"]*pin branch[^"]*"' | sort | uniq -c
}
# A failed cluster's reason, which a dead runner still delivers as a step's name.
why() {
  echo "--- platform steps named Why:"
  for id in $(gh api "repos/$R/actions/workflows/platform.yml/runs?per_page=60" -q '.workflow_runs[]|select(.conclusion!="success")|.id'); do
    gh api "repos/$R/actions/runs/$id/jobs" -q '.jobs[].steps[]?|select((.name|startswith("Why:")) and (.name|length>6))|.name'
  done | head -5
}

# What each copy's scan of the baseline lists, held to what every test of the shared baseline stands on
# (`harness.ts listing`). A release published upstream since the baseline was last built can leave a test nothing to
# judge (a chart's release that puts a move within the major first, or the major), which its own batch would say hours
# in: here those tests are named before the first batch (exit 3), every step still runs, for the tests that have
# something to judge, and the pass exits 1 with them named again. A listing that could not be read stops it before its
# first batch. LISTING=no goes on without the check.
listing() {
  [ "${LISTING:-yes}" != no ] || return 0
  echo "##### the listing: what the baseline's scans list, for every test $(date -u +%H:%MZ)"
  local out status
  out=$(cd "$H" && mise exec -- node harness.ts listing 2>&1); status=$?
  cut -c1-700 <<<"$out"
  case "$status" in
    0) ;;
    3) broke "the listing: $(tail -1 <<<"$out" | cut -c1-300)" ;;
    *) broke "the listing: it could not be read, so no step was run"; return 1 ;;
  esac
}

# Before a baseline is built: every revert and every set-up patch applies, each test's own folder among them
# (copies.sh applies, some seconds). One that does not is named, and nothing is run.
if [ -z "${KEEP_BASELINE:-}" ]; then
  echo "##### applies $(date -u +%H:%MZ)"
  (cd "$H" && ./copies.sh applies) >"$LOGS/confirm-applies.log" 2>&1 || {
    { grep -A99 '^== does not apply' "$LOGS/confirm-applies.log" || tail -5 "$LOGS/confirm-applies.log"; } | cut -c1-300
    echo "BROKE: the baseline would not build, so nothing was run (see $LOGS/confirm-applies.log)"
    exit 1
  }
fi

# One baseline for every step: every staged set-up, no STAGED_EXTRA. A batch differs from another only in the
# moves the pin watch takes (batch): none while the baseline is built and its listing read, so the worker opens
# nothing on it before the first batch's reset. KEEP_BASELINE=1 runs on the baseline as built. A step whose baseline
# failed, or whose listing could not be read, runs nothing.
based=yes
if want A || want B || want apps || want W; then
  if [ -z "${KEEP_BASELINE:-}" ]; then
    echo "##### the baseline $(date -u +%H:%MZ)"
    no_extra
    { batch none && baseline "$LOGS/confirm-baseline.log" && listing; } || based=
  fi
fi

if want A && [ -n "$based" ]; then
# With them the Makefile's pin (17), the workflow's pin that stays an issue (N6) and its forgery (N7). Test 19, the image
# no registry serves, is on the baseline, so every factory batch's scan has it and each batch judges it.
# Beside test 1, at no time of its own: Dependabot's pull request for Postgres, which the run summons Dependabot for
# and the worker closes once 1's move has merged (22); and the first scan after the reset, which must not list
# Postgres's fix, first seen that day (28). Beside the batch's moves, k3d's, 14b's in B, with Martin's review asking
# for changes on it (25).
echo "##### A: 1,2,3,5,14a,17,N6,19,22,25,28 and the forgeries, Guarded $(date -u +%H:%MZ)"
level guarded
batch 1,2,3,5,14a,17,N6,25 && campaign --only 1,2,3,5,14a,17,N6,19,22,25,28,N3b,N5,N7,N10
watches
why
fi

if want B && [ -n "$based" ]; then
# The lockfile's routine updates are here beside its findings' moves: 15 merges and deploys with the day's others, and
# 18, the one across a major, is held beside 4's two charts.
echo "##### B: 4,6,7a,9,14b,15,18,19,29,30, Guarded $(date -u +%H:%MZ)"
batch 4,6,7a,9,14b,15,18,29,30 && campaign --only 4,6,7a,9,14b,15,18,19,29,30 --no-forge
watches
why
# 31, read from B's run: the scan it stood on, and the first after 6, 7a and 9's pull request merged. Its line is
# printed here; the summary has none for it.
ran=$(ls -t "$STATE/runs" | grep -- '-factory$' | head -1)
(cd "$H" && mise exec -- node routes.ts "$ran") || broke "31, of run $ran"
fi

# N8a rides beside test 20, Dependabot's pull request. 24, the move nobody can make, is
# an issue of the worker's from the same scan, read beside 8a.
if want apps && [ -n "$based" ] && at_rest "$LOGS/confirm-apps.log"; then
for test in ${APP_TESTS:-8a 12 20}; do  # APP_TESTS='12 20' runs some of them
  echo "##### app $test $(date -u +%H:%MZ)"
  with=(); [ "$test" = 8a ] && with=(--with 24)
  [ "$test" = 20 ] && with=(--with N8a)
  harness 12 app "$test" ${with[@]+"${with[@]}"} --limit "${LIMIT:-60}"
done
fi

# The recovery tests, on the shared baseline, whose staged `15-…` patches have the check W2 turns red, with the factory
# copy at rest. W5, the store restarted under a report, resets nothing and scans nothing; W6 stops the line and sets
# Supervised itself, and puts it back Guarded and running. Guarded.
if want W && [ -n "$based" ]; then
echo "##### W: W5, W2 and W6 $(date -u +%H:%MZ)"
level guarded
if at_rest "$LOGS/confirm-w.log"; then
for test in ${W_APPS:-W5 W2 W6}; do  # W_APPS='W2 W6' runs some of them again
  echo "##### app $test $(date -u +%H:%MZ)"
  red_on "$test"
  harness 12 app "$test" --limit "${LIMIT:-60}"
  red_off
done
fi
fi

echo "##### summary $(date -u +%H:%MZ)"
(cd "$H" && set -o pipefail && mise exec -- node harness.ts summary | cut -c1-170) || broke "the summary"
if [ ${#broken[@]} -gt 0 ]; then
  echo "##### broke, so no pass:"
  printf '  %s\n' "${broken[@]}"
  exit 1
fi
