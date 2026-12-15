# shellcheck shell=bash
# A baseline's reverts and set-up patches, put on a clone of a real repository (copies.sh sources this).
#
# `build` ends at the first that does not apply. `applies` goes on to the end and names each (EVERY=1): a revert that
# conflicts is given up and the next is tried on the tree without it, and a patch that does not apply leaves the tree
# as it was, so one named after another may fail only for want of the first.
#
# The caller gives SKILL (the skill's folder), STATE (the state folder) and `die`.
FAILED=()
fails() { # <a revert or a patch>: it does not apply
  [[ -n ${EVERY:-} ]] || die "$* does not apply"
  FAILED+=("$*")
  echo "  DOES NOT APPLY: $*"
}

revert_all() { # <dir> <commits…>
  local dir=$1 c; shift
  for c in "$@"; do
    git -C "$dir" revert --no-edit "$c" >/dev/null && continue
    fails "revert of $c in the $(basename "$dir") baseline"
    git -C "$dir" revert --abort 2>/dev/null || git -C "$dir" reset -q --hard
  done
}

# What no real merge can put back (a test's starting point staged by hand): staged/<side>/*.patch, in name order, each
# a commit of its own, after the reverts and before the rename, so a patch names the real repositories as `git diff`
# on the real one's main would. Its first line, a `# ` comment, is the commit's subject; `git apply` skips it.
# The committed ones (../staged/<side>/) and the state folder's (a set-up being tried, or a local diagnostic) are one
# list in name order; a name in both is refused.
LOCAL_STAGED=''
staged_patch() { # <side> <dir> <patch>
  local side=$1 dir=$2 p=$3
  # The state folder's are no commit's: each is said, and named again in build's last line.
  if [[ $p == "$STATE/"* ]]; then
    echo "  staged: $side/$(basename "$p")  (local, from $STATE/staged/$side/)"
    LOCAL_STAGED+=" $side/$(basename "$p")"
  else
    echo "  staged: ${p#"$SKILL/staged/"}"
  fi
  if ! git -C "$dir" apply --index "$p"; then
    fails "${p#"$SKILL/"}"
    return 0
  fi
  git -C "$dir" -c commit.gpgsign=false commit -q \
    -m "chore(scratch): staged, $(basename "$p" .patch)" -m "$(sed -n '1s/^# //p' "$p")"
}
apply_staged() { # <side> <dir>
  local side=$1 dir=$2 p
  local patches=()
  while IFS=$'\t' read -r _ p; do patches+=("$p"); done < <(
    for p in "$SKILL/staged/$side"/*.patch "$STATE/staged/$side"/*.patch; do
      if [[ -e "$p" ]]; then printf '%s\t%s\n' "$(basename "$p")" "$p"; fi
    done | LC_ALL=C sort)
  local twice; twice=$(for p in ${patches[@]+"${patches[@]}"}; do basename "$p"; done | sort | uniq -d)
  [[ -z $twice ]] || die "staged in both ../staged/$side/ and $STATE/staged/$side/: $twice"
  # A test's own set-up, for a baseline of its own (STAGED_EXTRA in batch.env: ../staged/<side>-<extra>/), after the rest.
  [[ -n ${STAGED_EXTRA:-} && -d "$SKILL/staged/$side-$STAGED_EXTRA" ]] && patches+=("$SKILL/staged/$side-$STAGED_EXTRA"/*.patch)
  for p in ${patches[@]+"${patches[@]}"}; do
    if [[ -e "$p" ]]; then staged_patch "$side" "$dir" "$p"; fi
  done
}

# Everything a baseline of a side can hold, on its clone at the real commit: the reverts, then the set-ups of every
# baseline (staged/<side>/, the state folder's among them), then each test's own folder (staged/<side>-*/) in turn, on
# the tree as those left it, which is each STAGED_EXTRA's baseline.
applies_side() { # <side> <dir> <commits…>
  local side=$1 dir=$2 base folder p; shift 2
  revert_all "$dir" "$@"
  STAGED_EXTRA='' apply_staged "$side" "$dir"
  base=$(git -C "$dir" rev-parse HEAD)
  for folder in "$SKILL/staged/$side"-*/; do
    [[ -d $folder ]] || continue
    for p in "$folder"*.patch; do
      if [[ -e "$p" ]]; then staged_patch "$side" "$dir" "$p"; fi
    done
    git -C "$dir" reset -q --hard "$base"
  done
}
