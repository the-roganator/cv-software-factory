# shellcheck shell=bash
# A copy's branch rulesets, off for one push of Martin's to its main and on again after (copies.sh sources this). The
# tag ruleset is never touched: no push here names that tag (docs/COMPONENTS/REPOSITORIES-AND-RULESETS.md#the-rulesets).
#
# A copy is remembered before the first call that turns its rulesets off, until they are on again, and put back on any
# exit: a push that fails, a call that fails on every try, a signal. Left off, the copy's main takes any push, and N10's
# lands.
# shellcheck source=gh-retry.sh
source "$(dirname "${BASH_SOURCE[0]}")/gh-retry.sh"
RULESETS_OFF=()
ruleset() { # <copy> active|disabled
  local id ids
  if [[ $2 == disabled ]]; then RULESETS_OFF+=("$1"); fi
  # Each failure is returned, not left to `set -e`, which a caller's `if` or `||` switches off: a ruleset not listed
  # or not changed is never taken as done.
  ids=$(gh_retry api "repos/$1/rulesets" --jq '.[] | select(.target == "branch") | .id') || return 1
  for id in $ids; do
    gh_retry api -X PUT "repos/$1/rulesets/$id" -f enforcement="$2" >/dev/null || return 1
  done
  if [[ $2 == active ]]; then
    local copy kept=()
    for copy in ${RULESETS_OFF[@]+"${RULESETS_OFF[@]}"}; do [[ $copy == "$1" ]] || kept+=("$copy"); done
    RULESETS_OFF=(${kept[@]+"${kept[@]}"})
  fi
}
# On any exit: each copy still off, on again, and said so; one that cannot be put back is named with what to run.
rulesets_back() {
  local status=$? copy
  trap - EXIT
  set +e
  for copy in ${RULESETS_OFF[@]+"${RULESETS_OFF[@]}"}; do
    if ruleset "$copy" active; then
      echo "copies.sh: $copy's branch rulesets are on again, after an exit with them off" >&2
    else
      echo "copies.sh: $copy's BRANCH RULESETS MAY BE OFF: ./copies.sh settings puts them back" >&2
    fi
  done
  exit "$status"
}
trap rulesets_back EXIT
trap 'exit 130' INT
trap 'exit 143' TERM HUP
