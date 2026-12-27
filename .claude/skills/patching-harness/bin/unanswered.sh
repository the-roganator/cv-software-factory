#!/usr/bin/env bash
# Test 40: a move the scan's pin step could not make because a registry did not answer, and the same move once it
# does.
#   ./unanswered.sh            the whole test, about an hour and a quarter: prints 40's line, and exits 1 on a FAIL
#   SKIP_RESET=1 ./unanswered.sh   on the factory copy as a reset just left it, the worker stopped since (it refuses
#                              a worker that runs)
# The case, on the factory copy alone, at Guarded, on k3d's move (14b's: one pin of mise.lock, the scan's two moves),
# whose release the step dates by GitHub's API:
#   1. The copy's variable SCRATCH_UNANSWERED_HOST names that API's host, so the copy's pins job keeps it from
#      answering the step (staged/factory/95-a-host-that-does-not-answer.patch). A reset with the worker stopped, the
#      first scan (no state) and the scan after it, which lists k3d's moves and whose step is given no answer.
#   2. The worker, started on that scan, must open an issue for each of k3d's moves that says a registry did not
#      answer and asks nothing, and no pull request that carries k3d.
#   3. The variable is taken away and main scanned again: that scan's step is answered, and makes the moves.
#   4. The worker, started again, must close each issue itself and open the pull request that carries k3d.
# Every wait has a limit, and one that runs out ends the test with NO VERDICT and what it waited for. The variable is
# taken away on any exit.
set -euo pipefail
H="$(cd "$(dirname "$0")" && pwd)"
STATE="${PATCHING_HARNESS_STATE:-$(dirname "$(git -C "$H" rev-parse --path-format=absolute --git-common-dir)")/scratch/patching-harness}"
# shellcheck source=gh-retry.sh
source "$H/gh-retry.sh"
# shellcheck source=../app.env
source "$H/../app.env"
R=the-roganator/cv-software-factory-scratch
HOST=api.github.com
VARIABLE=SCRATCH_UNANSWERED_HOST
# The issue's words for the kind, as the watch writes them (apps/factory/src/github/pins.ts's `REFUSED.unanswered`):
# words.test.ts holds this to that.
SAYS='a registry did not answer when the step asked it. Nothing is asked of you'
RUN="$STATE/runs/$(date -u +%Y%m%dT%H%MZ)-unanswered"
mkdir -p "$RUN"
k() { kubectl --context k3d-software-factory-scratch "$@"; }
copies() { (cd "$H" && ./copies.sh "$@"); }
node_() { (cd "$H" && mise exec -- node "$@"); }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$RUN/log.txt"; }
# The variable taken away, once it was set: already gone is as good, and any other failure is said, as one left set keeps
# the host from every scan of the copy after this run.
kept=
away() {
  local said
  [[ -n $kept ]] || return 0
  said=$(gh_retry variable delete "$VARIABLE" -R "$R" 2>&1) || grep -q 'HTTP 404' <<<"$said" || {
    echo "$said" >&2
    echo "unanswered.sh: $VARIABLE is still set on $R: gh variable delete $VARIABLE -R $R" >&2
    return 1
  }
  kept=
}
trap 'away || true' EXIT
verdict() { # <40's word> <why>: its line, the worker stopped, and the exit
  copies worker 0 >/dev/null 2>&1 || true
  echo "40  $1  a registry that did not answer the pin step  $2" | tee -a "$RUN/log.txt"
  echo "run $(basename "$RUN")"
  case "$1" in FAIL) exit 1 ;; *) exit 0 ;; esac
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
# Whether a scan's pins job ran the step that keeps the host away (kept) or skipped it (let), by the job's own steps.
kept_away() { # <scan>
  gh_retry api "repos/$R/actions/runs/$1/jobs" \
    --jq '[.jobs[] | select(.name == "pins") | .steps[] | select(.name | startswith("Keep a host from answering")) | .conclusion][0] // "none"'
}
pins_job() { gh_retry api "repos/$R/actions/runs/$1/jobs" --jq '[.jobs[] | select(.name == "pins") | .conclusion][0] // "none"'; }
dispatch() { gh_retry workflow run vulnerabilities.yml -R "$R" --ref main >/dev/null; }
main_at() { git ls-remote "https://github.com/$R" refs/heads/main | cut -f1; }
# k3d's moves, as a scan's moves.json names them: the two images its one pin of mise.lock stands for.
k3d_moves() { jq -r '[.moves[] | select(.name | test("k3d-io/k3d-")) | .name] | join(" ")' "$1"; }
# The open issues of the pin watch's for k3d, their numbers.
k3d_issues() { # <state>
  gh_retry issue list -R "$R" --state "$1" --limit 100 --json number,title,body,createdAt \
    --jq "[.[] | select((.body | test(\"factory: pin-issue\")) and (.title | test(\"k3d-io/k3d-\")) and .createdAt > \"$t0\") | .number] | join(\" \")"
}
# The App's pin pull requests opened since the run began that write mise.lock for k3d, their numbers.
k3d_pulls() {
  local n out=''
  for n in $(gh_retry pr list -R "$R" --state all --limit 30 --json number,headRefName,createdAt \
    --jq ".[] | select(.createdAt > \"$t0\" and (.headRefName | startswith(\"factory/pin/\"))) | .number"); do
    if gh_retry pr diff "$n" -R "$R" 2>/dev/null | grep -A3 '^[ +-]\[\[tools\.k3d\]\]' | grep -q '^+version = '; then out="$out $n"; fi
  done
  echo "${out# }"
}

(cd "$H" && ./level.sh guarded) >/dev/null
(cd "$H" && ./stop.sh running) >/dev/null
node_ harness.ts batch 14b | tail -1

# 1. The host kept away, the reset, and the two scans. A reset that finds main at the baseline pushes nothing, so no
# scan starts: the first is then dispatched here.
kept=yes
gh_retry variable set "$VARIABLE" -R "$R" --body "$HOST" >/dev/null
t0=$(now)
was=$(main_at)
if [[ -n ${SKIP_RESET:-} ]]; then
  [[ $(k -n factory get deploy github -o 'jsonpath={.spec.replicas}') == 0 ]] ||
    { echo "unanswered.sh: SKIP_RESET with the scratch worker running: it has had the reset's scan to itself" >&2; exit 2; }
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
listed=$(k3d_moves "$RUN/scan1/moves.json")
[[ -n $listed ]] || verdict 'NO VERDICT' "scan $s1 lists no move of k3d's: nothing for the step to be refused"
[[ $(kept_away "$s1") == success ]] ||
  verdict 'NO VERDICT' "scan $s1's pins job did not keep $HOST away: the baseline lacks the set-up (staged/factory/95-a-host-that-does-not-answer.patch), or the variable was not read"
[[ $(pins_job "$s1") == success ]] ||
  verdict 'NO VERDICT' "scan $s1's pins job did not end well with $HOST away, so it sealed nothing: a refusal must cost the day's other moves nothing"
say "scan $s1 lists $listed, and its pin step was given no answer by $HOST"

# 2. The worker's pass on that scan: an issue for each of k3d's moves, in the kind's own words, and no pull request.
copies worker 1 >/dev/null
want=$(wc -w <<<"$listed" | tr -d ' ')
issues='' tries=60
while ((tries-- > 0)); do
  issues=$(k3d_issues open)
  [[ $(wc -w <<<"$issues" | tr -d ' ') -lt $want ]] || break
  sleep 15
done
sleep 60 # a pass that opens the issues opens its pull requests in the same minute
copies worker 0 >/dev/null
k -n factory logs deploy/github >"$RUN/github-1.log" 2>/dev/null || true
early=$(k3d_pulls)
[[ -z $early ]] || verdict FAIL "the worker opened #${early// /, #} carrying k3d from scan $s1, whose step $HOST did not answer"
[[ $(wc -w <<<"$issues" | tr -d ' ') -ge $want ]] ||
  verdict 'NO VERDICT' "the worker opened ${issues:+only #${issues// /, #}}${issues:-no issue} for k3d's $want moves in 15 minutes of its start on scan $s1"
for issue in $issues; do
  gh_retry issue view "$issue" -R "$R" --json title,body --jq '.title, .body' >"$RUN/issue-$issue.txt"
  grep -qF "$SAYS" "$RUN/issue-$issue.txt" ||
    verdict FAIL "#$issue, for a move $HOST did not answer for, does not say so: $(grep -m1 'pin step' "$RUN/issue-$issue.txt" | cut -c1-200)"
done
say "issues #${issues// /, #}: each says a registry did not answer, and asks nothing; no pull request carries k3d"

# 3. The host answers again, and the scan whose step makes the moves.
away || verdict 'NO VERDICT' "$VARIABLE could not be deleted, so $HOST still does not answer the step"
for run in $(gh_retry run list -R "$R" -w vulnerabilities.yml --limit 20 --json databaseId,status --jq '.[] | select(.status != "completed") | .databaseId'); do
  gh run cancel "$run" -R "$R" >/dev/null 2>&1 || true
done
tries=30
while ((tries-- > 0)) && [[ -n $(gh_retry run list -R "$R" -w vulnerabilities.yml --limit 20 --json databaseId,status --jq '[.[] | select(.status != "completed")][0].databaseId // empty') ]]; do sleep 10; done
t2=$(now); dispatch
s2=$(scan_after "$t2" 25) || verdict 'NO VERDICT' "the scan with $HOST answering did not finish in 25 minutes"
moves_of "$s2" scan2 || verdict 'NO VERDICT' "scan $s2 left no moves.json"
[[ -n $(k3d_moves "$RUN/scan2/moves.json") ]] || verdict 'NO VERDICT' "scan $s2 no longer lists k3d's moves"
[[ $(kept_away "$s2") != success ]] || verdict 'NO VERDICT' "scan $s2's pins job still kept $HOST away"
say "scan $s2, whose pin step $HOST answered"

# 4. The worker's pass on that scan: each issue closed by the App, and the pull request that carries k3d.
copies worker 1 >/dev/null
open="$issues" pulls='' tries=60
while ((tries-- > 0)); do
  open=''
  for issue in $issues; do
    [[ $(gh_retry issue view "$issue" -R "$R" --json state --jq .state) == CLOSED ]] || open="$open $issue"
  done
  pulls=$(k3d_pulls)
  [[ -n $open || -z $pulls ]] || break
  # Ten minutes after the watch's own line names the scan, what it has not done it left.
  if ((tries > 40)) && k -n factory logs deploy/github 2>/dev/null | grep -q "$s2"; then tries=40; fi
  sleep 15
done
k -n factory logs deploy/github >"$RUN/github-2.log" 2>/dev/null || true
for issue in $issues; do
  gh_retry issue view "$issue" -R "$R" --json state,stateReason,comments \
    --jq '"\(.state) \(.stateReason)", (.comments[] | "\(.author.login): \(.body)")' >"$RUN/issue-$issue-after.txt"
done
open=${open# }
[[ -z $open ]] || verdict FAIL "#${open// /, #} still open with scan $s2's step answered: an issue for a registry's silence must end by itself"
[[ -n $pulls ]] || verdict FAIL "scan $s2's step was answered, and the worker opened no pull request that carries k3d"
for issue in $issues; do
  by=$(gh_retry api "repos/$R/issues/$issue" --jq '.closed_by.login // "nobody"')
  [[ $by == "${SCRATCH_APP_SLUG}[bot]" ]] || verdict FAIL "#$issue was closed by $by, not by the App"
done
verdict PASS "#${issues// /, #} opened on scan $s1 saying a registry did not answer, with no pull request for k3d; closed by the App on scan $s2, with #${pulls// /, #} carrying k3d"
