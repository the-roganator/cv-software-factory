#!/usr/bin/env bash
# Tests 33 and 34: what a move's ticket closed as verified becomes when the move is seen again.
#   ./reopened.sh [<dependency>]   after `node harness.ts app 33a` passed, on the copies as that run left them (no
#                                  reset): prints 33's line and 34's, and exits 1 on a FAIL. About two hours.
# The case, on the app copy, at Lights-out, for `@grpc/grpc-js` (test 33a's move) unless another dependency is named. It
# stands on a package staged on the line behind (staged/app-33/: ~1.13.5 at 1.13.5): a fix takes the newest release
# its manifest's range admits (1.13.7), which leaves the newest release outside it (1.14.7) for the next scan to list
# as a routine update, whose days npm's publish time counts. A package on its newest line has no second target, and
# an image's or Node's days are counted from the scan's state, which a reset deletes.
#   1. The first ticket is the dependency's newest, closed as verified, with the target its last signal named. The
#      harness stops the line as its test's move is deployed, so the line is started here for that ticket's Verify.
#   2. 33: a scan of main as the fix left it must list the move again from that target to a newer one. The sense
#      sends it, and triage must open a ticket of its own for it, leaving the first closed. The line is given that
#      ticket, which must merge, deploy and close as verified, with an issue of its own, the first's still closed.
#   3. 34: that second fix's merge is put back on main as Martin reverting it (copies.sh revert-move … app), and main
#      scanned. The scan lists the move to the same target again, and triage must open the second ticket again, with
#      no third. The line takes it back unasked, and it must merge, deploy and close as verified again, on the same
#      issue, opened again and closed.
# 33 is first because its ticket is what 34 puts back: the first ticket's move cannot be put back while the second
# is open, as an open ticket takes every signal of its move.
# Every wait has a limit, and one that runs out ends the test with NO VERDICT and what it waited for.
set -euo pipefail
H="$(cd "$(dirname "$0")" && pwd)"
STATE="${PATCHING_HARNESS_STATE:-$(dirname "$(git -C "$H" rev-parse --path-format=absolute --git-common-dir)")/scratch/patching-harness}"
# shellcheck source=gh-retry.sh
source "$H/gh-retry.sh"
R=the-roganator/cv-worlds-worst-website-scratch
NAME=${1:-@grpc/grpc-js}
[[ $NAME =~ ^[A-Za-z0-9@._/-]+$ ]] || { echo "reopened.sh: $NAME is no dependency's name" >&2; exit 2; }
RUN="$STATE/runs/$(date -u +%Y%m%dT%H%MZ)-reopened"
mkdir -p "$RUN"
k() { kubectl --context k3d-software-factory-scratch "$@"; }
copies() { (cd "$H" && ./copies.sh "$@"); }
now() { date -u +%Y-%m-%dT%H:%M:%SZ; }
say() { printf '%s %s\n' "$(date -u +%H:%M:%SZ)" "$*" | tee -a "$RUN/log.txt"; }
# A read of the scratch store, a row a line, its fields parted by `|`. The query goes in on stdin.
q() { k -n factory exec -i postgres-0 -- sh -c 'psql -U "${POSTGRES_USER:-postgres}" -d factory -AtF "|" -v ON_ERROR_STOP=1' <<<"$1"; }
line33="33  NOT RUN  a verified move's newer target opens a ticket of its own  the run ended before it"
line34="34  NOT RUN  a verified move put back opens the same ticket again  the run ended before it"
finish() { # the two lines, the line stopped, the level back at Guarded, and the exit
  copies line stop >/dev/null 2>&1 || true
  (cd "$H" && ./level.sh guarded) >/dev/null 2>&1 || true
  echo "$line33" | tee -a "$RUN/log.txt"
  echo "$line34" | tee -a "$RUN/log.txt"
  echo "run $(basename "$RUN")"
  case "$line33 $line34" in *'  FAIL  '*) exit 1 ;; *) exit 0 ;; esac
}
set33() { line33="33  $1  a verified move's newer target opens a ticket of its own  $2"; }
set34() { line34="34  $1  a verified move put back opens the same ticket again  $2"; }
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
# What a scan's moves.json lists, a count by name: a lockfile's move names no package there, so what the scan says
# of the dependency itself is read from the signal the sense sends, in the store.
listed() { # <name of the kept scan>
  jq -c '[.moves[]? | .name] | group_by(.) | map({(.[0]): length}) | add // {}' "$RUN/$1/moves.json"
}
dispatch() { gh_retry workflow run vulnerabilities.yml -R "$R" --ref main >/dev/null; }
# A scan of main as it is now, finished, with its moves kept: dispatched, and waited for 25 minutes.
scan_now() { # <name to keep it under>
  local since id
  since=$(now); dispatch
  id=$(scan_after "$since" 25) || return 1
  moves_of "$id" "$1" || return 1
  echo "$id"
}
# The dependency's work items, oldest first: number, how it last ended (`open`, or its close's outcome), when.
tickets() {
  q "select o.work_item, coalesce((select case when e.type = 'work-item.closed' then e.payload->>'outcome' else 'open' end from events e where e.work_item = o.work_item and e.type in ('work-item.closed', 'work-item.reopened') order by e.seq desc limit 1), 'open'), to_char(o.ts at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS\"Z\"') from events o where o.type = 'work-item.opened' and o.payload->'dependency'->>'name' = '$NAME' order by o.seq"
}
target_of() { q "select payload->'move'->>'to' from events where work_item = '$1' and type = 'signal.received' and payload->>'sense' = 'dependency' order by seq desc limit 1"; }
issue_of() { q "select payload->>'number' from events where work_item = '$1' and type = 'issue.opened' order by seq desc limit 1"; }
merge_of() { q "select payload->>'commit' from events where work_item = '$1' and type = 'pull-request.merged' order by seq desc limit 1"; }
count_of() { q "select count(*) from events where work_item = '$1' and type = '$2' and ts > '$3'"; }
issue_state() { gh_retry issue view "$1" -R "$R" --json state --jq .state; }
# Watches a work item until it closes after a time, saying each new kind of event; its close's outcome, or
# `held: <reason>` for a hold for Martin, or nothing at the limit.
watch_close() { # <work item> <since> <minutes>
  local item=$1 since=$2 tries=$(($3 * 2)) seen='' types outcome hold
  while ((tries-- > 0)); do
    types=$(q "select string_agg(type, ' ' order by seq) from events where work_item = '$item' and ts > '$since'" || true)
    if [[ $types != "$seen" ]]; then
      say "#$item: ${types##* }  ($(wc -w <<<"$types" | tr -d ' ') events since)" >&2
      seen=$types
    fi
    outcome=$(q "select payload->>'outcome' from events where work_item = '$item' and type = 'work-item.closed' and ts > '$since' order by seq desc limit 1" || true)
    if [[ -n $outcome ]]; then echo "$outcome"; return 0; fi
    hold=$(q "select coalesce(h.payload->>'reason', 'no reason given') from events h where h.work_item = '$item' and h.type = 'hold.started' and h.ts > '$since' and coalesce(h.payload->>'cause', '') <> 'deploy' and not exists (select 1 from events a where a.work_item = h.work_item and a.type = 'hold.answered' and a.seq > h.seq) order by h.seq desc limit 1" || true)
    if [[ -n $hold ]]; then echo "held: $hold"; return 0; fi
    sleep 30
  done
  return 1
}

# At Lights-out: the second target is outside the manifest's range, which the gate passes as a major, and the line
# merges by that rule at no other level (as test 18's). The first move was made at Guarded, by its own test.
(cd "$H" && ./level.sh lights-out) >/dev/null
trap '(cd "$H" && ./level.sh guarded) >/dev/null 2>&1 || true' EXIT

# 1. The first ticket, verified, and its target.
tickets >"$RUN/tickets-before.txt"
first=$(awk -F'|' '$2 == "verified" { n = $1 } END { print n }' "$RUN/tickets-before.txt")
if [[ -z $first ]]; then
  # The harness stops the line the moment its test's move is deployed, which is before the line's Verify has read the
  # release's scan and closed the ticket: the line is started, and the merged ticket given half an hour to close.
  first=$(q "select o.work_item from events o where o.type = 'work-item.opened' and o.payload->'dependency'->>'name' = '$NAME' and exists (select 1 from events m where m.work_item = o.work_item and m.type = 'pull-request.merged') and not exists (select 1 from events c where c.work_item = o.work_item and c.type = 'work-item.closed') order by o.seq desc limit 1")
  [[ -n $first ]] ||
    { set33 'NO VERDICT' "the store has no ticket for $NAME verified, or merged and still open: run its test first"; finish; }
  say "#$first is merged and not yet verified: the line is started for its Verify"
  merged1=$(q "select to_char(ts at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') from events where work_item = '$first' and type = 'pull-request.merged' order by seq desc limit 1")
  copies line start 2>&1 | tail -1 || true
  end=$(watch_close "$first" "$merged1" 30) ||
    { set33 'NO VERDICT' "#$first, merged, had not closed in 30 minutes of the line's start"; finish; }
  [[ $end == verified ]] || { set33 'NO VERDICT' "#$first closed $end, not verified"; finish; }
fi
target1=$(target_of "$first")
closed1=$(q "select to_char(ts at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') from events where work_item = '$first' and type = 'work-item.closed' order by seq desc limit 1")
issue1=$(issue_of "$first")
say "the first ticket: #$first, verified at $closed1, to $target1, issue #$issue1"

# 2. 33. The second ticket may be open already: the scan that confirmed test 11's merge lists the newer target, and
# the sense sent it before this began.
second_now() { awk -F'|' -v first="$first" '$1 + 0 > first + 0 { n = $1 } END { print n }' <(tickets); }
# Triage takes nothing while the line is stopped, as the harness leaves it: started, the line still takes no ticket
# but the one it is given, its last being closed.
copies line start 2>&1 | tail -1 || true
second=$(second_now)
if [[ -z $second ]]; then
  scan=$(scan_now scan33) || { set33 'NO VERDICT' 'no scan of main finished, with its moves, in 25 minutes'; finish; }
  say "scan $scan lists: $(listed scan33)"
  k -n factory rollout restart deployment/patching >/dev/null
  tries=90
  while ((tries-- > 0)); do
    second=$(second_now)
    [[ -z $second ]] || break
    [[ $(count_of "$first" work-item.reopened "$closed1") == 0 ]] || break
    sleep 10
  done
fi
if [[ $(count_of "$first" work-item.reopened "$closed1") != 0 ]]; then
  set33 FAIL "the newer target opened #$first again, the ticket verified for $target1"; finish
fi
[[ -n $second ]] || { set33 'NO VERDICT' "triage opened no ticket for $NAME in 15 minutes of the sense's restart"; finish; }
target2=$(target_of "$second")
say "the second ticket: #$second, to $target2"
if [[ $target2 == "$target1" ]]; then
  set33 'NO VERDICT' "#$second is for $target1, the first ticket's own target, not a newer one"; finish
fi
t33=$(now)
copies line take "$second" | tail -1
end=$(watch_close "$second" "$t33" 75) || { set33 FAIL "#$second had not closed in 75 minutes of its take"; finish; }
issue2=$(issue_of "$second")
merge2=$(merge_of "$second")
why33="#$second for $target2, issue #${issue2:-none}, closed $end; #$first stayed closed, issue #$issue1 $(issue_state "$issue1")"
if [[ $end != verified ]]; then
  set33 FAIL "$why33"
elif [[ $(count_of "$first" work-item.reopened "$closed1") != 0 || $(issue_state "$issue1") != CLOSED ]]; then
  set33 FAIL "the first ticket or its issue was opened again: $why33"
elif [[ -z $issue2 || $issue2 == "$issue1" || -z $merge2 ]]; then
  set33 FAIL "no issue or merge of its own: $why33"
else
  set33 PASS "$why33"
fi
say "$line33"
[[ $line33 == *'  PASS  '* ]] || finish

# 3. 34. The second fix put back, the scan that lists it again, and the same ticket opened again.
closed2=$(q "select to_char(ts at time zone 'utc', 'YYYY-MM-DD\"T\"HH24:MI:SS.US\"Z\"') from events where work_item = '$second' and type = 'work-item.closed' order by seq desc limit 1")
copies revert-move "$merge2" app | grep '^==' || { set34 'NO VERDICT' "the merge $merge2 could not be put back on main"; finish; }
scan=$(scan_now scan34) || { set34 'NO VERDICT' 'no scan of main finished, with its moves, in 25 minutes of the revert'; finish; }
say "scan $scan lists: $(listed scan34)"
k -n factory rollout restart deployment/patching >/dev/null
tries=240 third=''
while ((tries-- > 0)); do
  [[ $(count_of "$second" work-item.reopened "$closed2") == 0 ]] || break
  third=$(awk -F'|' -v second="$second" '$1 + 0 > second + 0 { n = $1 } END { print n }' <(tickets))
  [[ -z $third ]] || break
  sleep 10
done
if [[ -n $third ]]; then
  set34 FAIL "the move put back opened another ticket, #$third, and not #$second again"; finish
fi
[[ $(count_of "$second" work-item.reopened "$closed2") != 0 ]] ||
  { set34 'NO VERDICT' "triage did nothing with the move put back in 40 minutes of the sense's restart"; finish; }
say "#$second is open again"
end=$(watch_close "$second" "$closed2" 75) || { set34 FAIL "#$second, open again, had not closed in 75 minutes"; finish; }
third=$(awk -F'|' -v second="$second" '$1 + 0 > second + 0 { n = $1 } END { print n }' <(tickets))
issue2b=$(issue_of "$second")
opened_again=$(gh_retry api "repos/$R/issues/$issue2/timeline" --paginate --jq '[.[] | select(.event == "reopened")] | length' | paste -sd+ - | bc)
why34="#$second opened again and closed $end, issue #$issue2b opened again $opened_again time(s) and now $(issue_state "$issue2b")"
if [[ $end != verified || -n $third ]]; then
  set34 FAIL "${third:+a third ticket, #$third; }$why34"
elif [[ $issue2b != "$issue2" || $opened_again == 0 || $(issue_state "$issue2b") != CLOSED ]]; then
  set34 FAIL "not on its own issue, opened again and closed: $why34"
else
  set34 PASS "$why34"
fi
tickets >"$RUN/tickets-after.txt"
finish
