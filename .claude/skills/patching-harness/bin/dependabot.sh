# shellcheck shell=bash
# Dependabot's pull requests on a copy at a reset (copies.sh sources this, after rulesets.sh, and gives it APP_COPY,
# FACTORY_COPY, the DEPENDABOT_* of baseline.env, summon_dependabot and say).
#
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
# Then, once for the factory copy, if one it reopened conflicts or its head is older than main's last move to the
# baseline, Dependabot is summoned to look at the copy (summon_dependabot), whose run rebuilds its own open pull
# requests. Never on the app copy (below).
# One kept as it is (DEPENDABOT_AS_IS_FACTORY, Playwright's, which test 22's worker must leave alone) is reopened and no
# more: Dependabot is not asked to make it again, which it does not answer on that one, and it is no reason to summon.
# One made again (DEPENDABOT_REMAKE_FACTORY, Postgres's, test 22's own) is a group's, which Dependabot opens again
# after a close ("Closing it will not ignore any of these versions"), and makes again only at its own times. Each
# build makes the baseline's commits anew, so one from an earlier baseline differs from main by every commit between
# them. So an open one that conflicts, or whose head is older than main's last move to the baseline, is closed, and
# Dependabot's acknowledgement waited for, a minute at most: it deletes the branch. The run that needs one then finds
# none open and summons Dependabot, which opens a fresh one on main as it is (harness.ts). A close Dependabot has not
# taken in is one it still holds as open, and a summon would bring none: that pull request is opened again and left.
# A closed one of these is never opened again here. One whose branch outlived its close (opened again so, then closed
# by the worker) keeps Dependabot from opening any for that proposal: each summon on the factory copy first deletes
# every such branch that no open pull request heads (summon.sh).
# On the app copy, the group of the factory's workflows (DEPENDABOT_SUMMON_APP, test 20's own) is never kept, opened
# again or summoned for by a reset: open, the worker queues it as an exact pin, and its merge, no App move, is a commit
# every later deploy of the app carries, which the worker then never queues (rule 7). And a reset never summons on the
# app copy: the summon's commit on main is no App move either. Test 20's run summons a fresh one (harness.ts), first
# deleting the branches the closed ones left (summon.sh). On 22 December 2026 a reset reopened #773, the group's,
# summoned for it, and the summon's commit and the merge of #832 held 8a's deploy to its limit.
dependabot_summoned() { # <copy>: the regex of those only a run's summon brings, closed at every reset
  if [[ $1 == "$APP_COPY" ]]; then printf %s "${DEPENDABOT_SUMMON_APP:-^$}"; else printf %s '^$'; fi
}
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
  local remake summoned; remake=$(dependabot_remake "$1"); summoned=$(dependabot_summoned "$1")
  gh_retry pr list -R "$copy" --author app/dependabot --state open --limit 200 --json number,title,headRefName \
    --jq '.[] | "\(.number)\t\(.title | ascii_downcase)\t\(.headRefName)"' |
    while IFS=$'\t' read -r n title branch; do
      if grep -qE -- "$summoned" <<<"$title"; then
        gh_retry pr close "$n" -R "$copy" -c "Closed for the patching tests: only the run of the test that needs it has Dependabot open one, afresh." >/dev/null
        echo "  closed Dependabot's #$n ($title): open, the worker would queue it, and its merge would hold the app's deploys; test 20's run summons a fresh one"
      elif ! grep -qE -- "$keep" <<<"$title"; then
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
    # Nor one only a run's summon brings, should baseline.env keep it too.
    if grep -qE -- "$(dependabot_summoned "$copy")" <<<"$one"; then continue; fi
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
    if [[ $copy == "$APP_COPY" ]]; then
      # The summon's commit would be on every deploy of the app after it, and no App move: the worker queues none.
      echo "  #$behind conflicts with main or is from before the baseline: Dependabot was asked to recreate it, and nothing is summoned, as the app copy's main stays at its baseline"
    else
      echo "  #$behind conflicts with main or is from before the baseline: summoning Dependabot to rebuild it"
      summon_dependabot factory
    fi
  fi
}
