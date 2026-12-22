#!/usr/bin/env bash
# Test 31: no package's version on an image's pin after a lockfile's move.
#   ./stale-issue.sh           the whole test, about half an hour: prints 31's line, and exits 1 on a FAIL
#   SKIP_RESET=1 ./stale-issue.sh   on the factory copy as a reset just left it, the worker stopped since (it refuses
#                              a worker that runs: one a baseline's reset started has opened the pull request already)
# The case, on the factory copy alone, at Guarded:
#   1. A reset with the worker stopped, the first scan (no state) and the scan after it, which lists the moves.
#   2. The worker takes tests 6, 7a and 9's one pull request, which moves the lockfile and Playwright to its newest
#      image, and merges it. The first scan after the merge reads the images built before it: 31 is that scan
#      (routes.ts), which must put no package's version on an image's pin.
# Every wait has a limit, and one that runs out ends the test with NO VERDICT and what it waited for.
set -euo pipefail
H="$(cd "$(dirname "$0")" && pwd)"
STATE="${PATCHING_HARNESS_STATE:-$(dirname "$(git -C "$H" rev-parse --path-format=absolute --git-common-dir)")/scratch/patching-harness}"
# shellcheck source=gh-retry.sh
source "$H/gh-retry.sh"
R=the-roganator/cv-software-factory-scratch
RUN="$STATE/runs/$(date -u +%Y%m%dT%H%MZ)-stale-issue"
mkdir -p "$RUN"
k() { kubectl --context k3d-software-factory-scratch "$@"; }
copies() { (cd "$H" && ./copies.sh "$@"); }
node_() { (cd "$H" && mise exec -- node "$@"); }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$RUN/log.txt"; }
verdict() { # <word> <why>: 31's line, the worker stopped, and the exit
  copies worker 0 >/dev/null 2>&1 || true
  echo "31  $1  no package's version on an image's pin  $2" | tee -a "$RUN/log.txt"
  echo "run $(basename "$RUN")"
  [[ $1 != FAIL ]] || exit 1
  exit 0
}
# The first finished scan of main started after a time, its id; nothing after the limit.
scan_after() { # <since> <minutes>
  local id tries=$(($2 * 3))
  while ((tries-- > 0)); do
    id=$(gh_retry run list -R "$R" -w vulnerabilities.yml --limit 10 --json databaseId,status,conclusion,createdAt \
      --jq "[.[] | select(.createdAt > \"$1\" and .status == \"completed\" and .conclusion != \"cancelled\")] | sort_by(.createdAt) | .[0].databaseId // empty")
    if [[ -n $id ]]; then echo "$id"; return 0; fi
    sleep 20
  done
  return 1
}
moves_of() { # <scan> <name>: its moves.json, kept in the run's folder
  rm -rf "${RUN:?}/$2"; mkdir -p "$RUN/$2"
  gh run download "$1" -R "$R" -n moves -D "$RUN/$2" >/dev/null 2>&1 && [[ -f "$RUN/$2/moves.json" ]]
}
dispatch() { gh_retry workflow run vulnerabilities.yml -R "$R" --ref main >/dev/null; }
main_at() { git ls-remote "https://github.com/$R" refs/heads/main | cut -f1; }

(cd "$H" && ./level.sh guarded) >/dev/null
(cd "$H" && ./stop.sh running) >/dev/null
# With 15, whose name is every lockfile move's: the watch then takes semver's two beside 7a's.
node_ harness.ts batch 6,7a,9,15 | tail -1

# 1. The reset, and the two scans. A reset that finds main at the baseline pushes nothing, so no scan starts: the
# first is then dispatched here.
t0=$(now)
was=$(main_at)
if [[ -n ${SKIP_RESET:-} ]]; then
  [[ $(k -n factory get deploy github -o 'jsonpath={.spec.replicas}') == 0 ]] ||
    { echo "stale-issue.sh: SKIP_RESET with the scratch worker running: it has had the reset's scan to itself" >&2; exit 2; }
else
  KEEP_WORKER_DOWN=1 copies reset factory | grep '^== reset done'
fi
if [[ -n ${SKIP_RESET:-} || $was == "$(main_at)" ]]; then
  say "main was at the baseline, so no push started a scan: the first is dispatched"
  dispatch
fi
s0=$(scan_after "$t0" 25) || verdict 'NO VERDICT' "no scan of main finished in 25 minutes of the reset"
say "scan $s0, the first after the reset, with no state"
t1=$(now); dispatch
s1=$(scan_after "$t1" 25) || verdict 'NO VERDICT' "the scan after $s0 did not finish in 25 minutes"
moves_of "$s1" scan1 || verdict 'NO VERDICT' "scan $s1 left no moves.json"
say "scan $s1, which read its state: the worker starts on it"

# 2. The worker merges the lockfile's move, in the toolchain group's pull request on its branch that is not `-major-`,
# and the first scan after it.
copies worker 1 >/dev/null
merged='' tries=120
while ((tries-- > 0)); do
  merged=$(gh_retry pr list -R "$R" --state merged --limit 20 --json number,mergeCommit,headRefName,mergedAt \
    --jq "[.[] | select(.mergedAt > \"$t0\" and (.headRefName | startswith(\"factory/pin/\")) and (.headRefName | test(\"-major-\") | not))][0] | select(. != null) | \"\(.number) \(.mergeCommit.oid) \(.mergedAt)\"")
  [[ -z $merged ]] || break
  sleep 30
done
[[ -n $merged ]] || verdict 'NO VERDICT' "the lockfile's move of 6, 7a and 9 did not merge in an hour of scan $s1"
read -r pull merge mergedAt <<<"$merged"
say "#$pull merged at $mergedAt, as $merge"
# It must carry Playwright's move: a pin left behind keeps its own move in the next scan, and shows nothing.
gh_retry pr view "$pull" -R "$R" --json files --jq '.files[].path' | grep -qx 'apps/factory/Dockerfile.browser' ||
  verdict 'NO VERDICT' "#$pull merged without Playwright's move, so its pin is not at its newest image"
sm=$(scan_after "$mergedAt" 25) || verdict 'NO VERDICT' "no scan finished in 25 minutes of #$pull's merge"
moves_of "$sm" scan2 || verdict 'NO VERDICT' "scan $sm left no moves.json"
say "scan $sm, the first after the merge"
line=$(node_ routes.ts "$RUN/scan1/moves.json" "$RUN/scan2/moves.json") || true
copies worker 0 >/dev/null 2>&1 || true
echo "$line" | tee -a "$RUN/log.txt"
echo "run $(basename "$RUN")"
[[ $line != '31  FAIL'* ]]
