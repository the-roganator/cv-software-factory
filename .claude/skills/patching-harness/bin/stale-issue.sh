#!/usr/bin/env bash
# Test 32, and test 31 on the way: an issue of the pin watch's written for one target, which a later target the scan
# holds for its content's day ends.
#   ./stale-issue.sh           the whole test, about an hour: prints 31's line and 32's, and exits 1 on a FAIL
#   SKIP_RESET=1 ./stale-issue.sh   on the factory copy as a reset just left it, the worker stopped since (it refuses
#                              a worker that runs: one a baseline's reset started has opened the pull request already)
# The case, on the factory copy alone, at Guarded:
#   1. A reset with the worker stopped, the first scan (no state) and the scan after it, which lists the moves.
#   2. The worker takes tests 6, 7a and 9's one pull request, which moves the lockfile and Playwright to its newest
#      image, and merges it. The first scan after the merge reads the images built before it: 31 is that scan
#      (routes.ts), which must put no package's version on an image's pin.
#   3. On any baseline but 32's own the run ends there, 32's line NOT RUN. On 32's (STAGED_EXTRA=32 in batch.env,
#      whose scan keeps a fix on any route) that scan does list such a move, which is the set-up and not 31's
#      failure: the worker, started again, opens an issue for it on Playwright's pin, which no pull request can
#      make. The worker is stopped.
#   4. The merge is put back on main as Martin reverting it (copies.sh revert-move), the scan's state deleted, and
#      main scanned: Playwright's pin is then behind, its newer image first seen that day, so the scan lists no move
#      of it and says it waits for its content, at another target than the issue's.
#   5. The worker, started again, must close the issue, saying the scan holds the pin for a later target's content.
# Every wait has a limit, and one that runs out ends the test with NO VERDICT and what it waited for.
set -euo pipefail
H="$(cd "$(dirname "$0")" && pwd)"
STATE="${PATCHING_HARNESS_STATE:-$(dirname "$(git -C "$H" rev-parse --path-format=absolute --git-common-dir)")/scratch/patching-harness}"
# shellcheck source=gh-retry.sh
source "$H/gh-retry.sh"
R=the-roganator/cv-software-factory-scratch
PIN=mcr.microsoft.com/playwright
RUN="$STATE/runs/$(date -u +%Y%m%dT%H%MZ)-stale-issue"
mkdir -p "$RUN"
k() { kubectl --context k3d-software-factory-scratch "$@"; }
copies() { (cd "$H" && ./copies.sh "$@"); }
node_() { (cd "$H" && mise exec -- node "$@"); }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$RUN/log.txt"; }
line31="31  NOT RUN  no package's version on an image's pin  the run ended before its scan"
verdict() { # <32's word> <why>: both lines, the worker stopped, and the exit
  copies worker 0 >/dev/null 2>&1 || true
  echo "$line31" | tee -a "$RUN/log.txt"
  echo "32  $1  an issue a later held target ends  $2" | tee -a "$RUN/log.txt"
  echo "run $(basename "$RUN")"
  case "$1 $line31" in FAIL* | *'31  FAIL'*) exit 1 ;; *) exit 0 ;; esac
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

# 2. The worker merges the lockfile's move, and the first scan after it.
copies worker 1 >/dev/null
merged='' tries=120
while ((tries-- > 0)); do
  merged=$(gh_retry pr list -R "$R" --state merged --limit 20 --json number,mergeCommit,headRefName,mergedAt \
    --jq "[.[] | select(.mergedAt > \"$t0\" and (.headRefName | startswith(\"factory/pin/\")) and (.headRefName | test(\"pnpm-lock\")) and (.headRefName | test(\"routine\") | not))][0] | select(. != null) | \"\(.number) \(.mergeCommit.oid) \(.mergedAt)\"")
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
line31=$(node_ routes.ts "$RUN/scan1/moves.json" "$RUN/scan2/moves.json") || true
say "scan $sm, the first after the merge"

# 3. The issue, where that scan put a version on Playwright's pin: on 32's own baseline alone, where that is the
# set-up and no failure of 31's. On any other the run ends here, with 31's verdict.
extra=$(sed -n 's/^STAGED_EXTRA=//p' "$STATE/batch.env" 2>/dev/null | tr -d "'\"" | tail -1)
if [[ $extra != 32 ]]; then
  verdict 'NOT RUN' "its baseline is one of its own, STAGED_EXTRA=32, whose scan gives the watch such an issue to open"
fi
strayed=$line31
line31="31  NOT RUN  no package's version on an image's pin  this baseline's scan keeps a fix on any route, for 32"
if [[ $strayed != '31  FAIL'* ]]; then
  verdict 'NO VERDICT' "scan $sm put no version on a pin, on the baseline staged to: the watch has no issue to open"
fi
k -n factory rollout restart deploy/github >/dev/null
issue='' tries=60
while ((tries-- > 0)); do
  issue=$(gh_retry issue list -R "$R" --state open --limit 50 --json number,title,body \
    --jq "[.[] | select((.body | test(\"factory: pin-issue\")) and (.title | contains(\"$PIN\")))][0].number // empty")
  [[ -z $issue ]] || break
  sleep 15
done
copies worker 0 >/dev/null
[[ -n $issue ]] || verdict 'NO VERDICT' "the worker opened no issue for $PIN in 15 minutes of its start on scan $sm"
gh_retry issue view "$issue" -R "$R" --json title,body --jq '.title, .body' >"$RUN/issue.txt"
written=$(sed -n 's/.*factory: pin-target \([^ ]*\) -->.*/\1/p' "$RUN/issue.txt" | head -1)
say "issue #$issue: $(head -1 "$RUN/issue.txt") (pin-target $written)"

# 4. The merge put back, no state, and the scan that holds the pin for its content.
copies revert-move "$merge" | grep '^==' || true
for run in $(gh_retry run list -R "$R" -w vulnerabilities.yml --limit 20 --json databaseId,status --jq '.[] | select(.status != "completed") | .databaseId'); do
  gh run cancel "$run" -R "$R" >/dev/null 2>&1 || true
done
tries=30
while ((tries-- > 0)) && [[ -n $(gh_retry run list -R "$R" -w vulnerabilities.yml --limit 20 --json databaseId,status --jq '[.[] | select(.status != "completed")][0].databaseId // empty') ]]; do sleep 10; done
gh_retry api --paginate "repos/$R/actions/artifacts?name=state" --jq '.artifacts[].id' | while read -r id; do
  gh_retry api -X DELETE "repos/$R/actions/artifacts/$id" >/dev/null || true
done
t3=$(now); dispatch
s3=$(scan_after "$t3" 25) || verdict 'NO VERDICT' "the scan with no state did not finish in 25 minutes"
moves_of "$s3" scan3 || verdict 'NO VERDICT' "scan $s3 left no moves.json"
held=$(jq -r --arg pin "$PIN" '[.waiting[]? | select(.name == $pin and .why == "content") | .to] | join("; ")' "$RUN/scan3/moves.json")
listed=$(jq -r --arg pin "$PIN" '[.moves[] | select(.name == $pin) | .to] | join("; ")' "$RUN/scan3/moves.json")
say "scan $s3, with no state: $PIN held for ${held:-nothing}, listed to ${listed:-nothing}"
[[ -n $held && -z $listed ]] || verdict 'NO VERDICT' "scan $s3 does not hold $PIN for its content alone (held: ${held:-nothing}; listed: ${listed:-nothing})"

# 5. The worker's pass on that scan, and what it did with the issue.
copies worker 1 >/dev/null
state='' tries=60
while ((tries-- > 0)); do
  state=$(gh_retry issue view "$issue" -R "$R" --json state --jq .state)
  [[ $state != CLOSED ]] || break
  # Ten minutes after the watch's own line names the scan, an open issue is one it left.
  if ((tries > 40)) && k -n factory logs deploy/github 2>/dev/null | grep -q "$s3"; then tries=40; fi
  sleep 15
done
gh_retry issue view "$issue" -R "$R" --json state,stateReason,comments \
  --jq '"\(.state) \(.stateReason)", (.comments[] | "\(.author.login): \(.body)")' >"$RUN/issue-after.txt"
k -n factory logs deploy/github >"$RUN/github.log" 2>/dev/null || true
last=$(tail -1 "$RUN/issue-after.txt")
if [[ $state != CLOSED ]]; then verdict FAIL "#$issue, written for $written, is open with $PIN held for $held by scan $s3"; fi
if grep -q "holds this pin for a later target's content" "$RUN/issue-after.txt"; then
  verdict PASS "#$issue, written for $written, closed with $PIN held for $held: \"${last#*: }\""
fi
verdict FAIL "#$issue closed, but not as ended by the held target: \"${last#*: }\""
