# shellcheck shell=bash
# Dependabot summoned to look at a copy now (copies.sh sources this, after rulesets.sh, and gives it WORK, APP_COPY,
# FACTORY_COPY, SUMMONED, DEPENDABOT_REMAKE_FACTORY, DEPENDABOT_SUMMON_APP, say and die).
#
# Dependabot looks at a repository on its own day of the week, and at once when a push to main changes
# .github/dependabot.yml. So, for the test of its own pull request (20), one commit on the app copy's main that
# rewrites a last comment line of that file: Martin's, made by git under his signing configuration, as the copy's
# ruleset wants verified signatures and the contents API's commits are not his; pushed with the ruleset off for the
# push alone, as a baseline is. Its run is the Actions run "github_actions in /. - Update #…", within the minute.
# On the factory copy the same, from the factory's clone, for a pull request of Dependabot's opened again
# (dependabot_reopen) and for test 22's (harness.ts). The copy's main is then one commit past its baseline.
#
# Before a summon on the factory copy, every branch of Dependabot's for the entry made again (DEPENDABOT_REMAKE_FACTORY,
# Postgres's) that no open pull request heads is deleted (dependabot_stale_branches). Dependabot names a proposal's
# branch by what it proposes, and opens nothing where that branch is there and its pull request closed unmerged: on 22
# December 2026 its run said `created` for 18.7, whose branch, from 4 December, still headed #1213, which a reset had
# opened again and the worker closed as a duplicate, and no pull request came. On the app copy the same for the group
# of the factory's workflows (DEPENDABOT_SUMMON_APP), which every reset closes and test 20's summon brings afresh.
summon_dependabot() { # [factory|app]
  local side=${1:-app}
  [[ $side == factory || $side == app ]] || die "summon-dependabot takes factory or app, not $side"
  local dir="$WORK/$side" copy=$APP_COPY file=.github/dependabot.yml pushed=0
  [[ $side == app ]] || copy=$FACTORY_COPY
  if [[ $side == factory ]]; then dependabot_stale_branches "$copy" "${DEPENDABOT_REMAKE_FACTORY:-^$}"
  else dependabot_stale_branches "$copy" "${DEPENDABOT_SUMMON_APP:-^$}"; fi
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

# The branches of Dependabot's pull requests whose lowercased title matches <regex>, any state, that are still on the
# copy and that no open pull request heads, deleted, each said. Only a branch under `dependabot/`, and only on a
# scratch copy. A branch that cannot be listed or deleted is said on standard error and the summon goes on: Dependabot
# may then open nothing, which the run's pre-flight bounds (ten minutes, then the test is dropped with no verdict).
dependabot_stale_branches() { # <copy> <regex over the lowercased title>
  local copy=$1 re=$2 named there open b
  [[ $copy == the-roganator/*-scratch ]] || die "$copy does not look like a scratch copy; refusing to delete its branches."
  [[ -n $re && $re != '^$' ]] || return 0
  if ! named=$(gh_retry pr list -R "$copy" --author app/dependabot --state all --limit 500 \
    --json title,headRefName --jq '.[] | "\(.title | ascii_downcase)\t\(.headRefName)"') ||
    ! there=$(gh_retry api --paginate "repos/$copy/git/matching-refs/heads/dependabot/" \
      --jq '.[].ref | ltrimstr("refs/heads/")') ||
    ! open=$(gh_retry pr list -R "$copy" --state open --limit 500 --json headRefName --jq '.[].headRefName'); then
    echo "  could not list Dependabot's branches on $copy: none deleted, and Dependabot may open nothing" >&2
    return 0
  fi
  while IFS= read -r b; do
    [[ -n $b ]] || continue
    grep -qxF -- "$b" <<<"$there" || continue
    if grep -qxF -- "$b" <<<"$open"; then
      echo "  kept Dependabot's branch $b: an open pull request heads it"
    elif gh_retry api -X DELETE "repos/$copy/git/refs/heads/$b" >/dev/null; then
      echo "  deleted Dependabot's branch $b: its pull requests are closed, and Dependabot opens none from it while it stands"
    else
      echo "  could not delete Dependabot's branch $b: Dependabot may open nothing from it" >&2
    fi
  done < <(awk -F'\t' -v re="$re" '$1 ~ re && $2 ~ /^dependabot\// { print $2 }' <<<"$named" | sort -u)
}
