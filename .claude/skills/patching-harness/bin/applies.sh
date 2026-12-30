# shellcheck shell=bash
# A baseline's reverts and set-up patches, put on a clone of a real repository (copies.sh sources this).
#
# `build` ends at the first that does not apply. `applies` goes on to the end and names each (EVERY=1): a revert that
# conflicts is given up and the next is tried on the tree without it, and a patch that does not apply leaves the tree
# as it was, so one named after another may fail only for want of the first.
#
# The caller gives SKILL (the skill's folder), HERE (its bin/), STATE (the state folder) and `die`.
FAILED=()
fails() { # <a revert or a patch>: it does not apply
  [[ -n ${EVERY:-} ]] || die "$* does not apply"
  FAILED+=("$*")
  echo "  DOES NOT APPLY: $*"
}

# A revert that conflicts only where main has since written a comment beside the pin it moves is settled, and said:
# main's comment, the revert's pin (comments-apart.pl). Any other conflict fails.
settle() { # <dir> <commit>: its revert, under way
  local dir=$1 file files
  files=$(git -C "$dir" diff --name-only --diff-filter=U)
  [[ -n $files ]] || return 1
  while IFS= read -r file; do
    perl "$HERE/comments-apart.pl" "$dir/$file" && git -C "$dir" add -- "$file" || return 1
  done <<<"$files"
  git -C "$dir" -c core.editor=true revert --continue >/dev/null || return 1
  echo "  settled beside main's comments: the revert of $2 in ${files//$'\n'/, }"
}

revert_all() { # <dir> <commits…>
  local dir=$1 c; shift
  for c in "$@"; do
    git -C "$dir" -c merge.conflictStyle=diff3 revert --no-edit "$c" >/dev/null && continue
    settle "$dir" "$c" && continue
    fails "revert of $c in the $(basename "$dir") baseline"
    git -C "$dir" revert --abort 2>/dev/null || git -C "$dir" reset -q --hard
  done
}

# What no real merge can put back (a test's starting point staged by hand): staged/<side>/*.patch, in name order, each
# a commit of its own, after the reverts and before the rename, so a patch names the real repositories as `git diff`
# on the real one's main would. Its first line, a `# ` comment, is the commit's subject; `git apply` skips it.
# The committed ones (../staged/<side>/) and the state folder's (a set-up being tried, or a local diagnostic) are one
# list in name order; a name in both is refused.
#
# A committed set-up that sorts after a local patch stands on it: one written on a change that is still being tried,
# which reaches a baseline as a local patch (`90-being-tried.patch`) until main has it. `applies` tries such a one
# only beside the local patches (FOLLOWS, the first local patch's name), not on the committed set-ups alone, where
# the change it is written on is missing; with no local patch it is tried as any other. The same holds of a patch in
# a test's own folder (`staged/<side>-<extra>/`), which a build applies after every other.
LOCAL_STAGED=''
FOLLOWS=''
staged_patch() { # <side> <dir> <patch> [<the tree it is put on, for a failure's name>]
  local side=$1 dir=$2 p=$3 on=${4:-}
  # The state folder's are no commit's: each is said, and named again in build's last line.
  if [[ $p == "$STATE/"* ]]; then
    echo "  staged: $side/$(basename "$p")  (local, from $STATE/staged/$side/)"
    LOCAL_STAGED+=" $side/$(basename "$p")"
  else
    echo "  staged: ${p#"$SKILL/staged/"}"
  fi
  if ! git -C "$dir" apply --index "$p"; then
    # One that fails on the committed set-ups is named once, not again beside the local patches.
    if [[ -z ${BESIDE:-} || " ${ALONE[*]-} " != *" $p "* ]]; then
      ALONE+=("$p")
      fails "${p#"$SKILL/"}${on:+ $on}"
    fi
    return 0
  fi
  git -C "$dir" -c commit.gpgsign=false commit -q \
    -m "chore(scratch): staged, $(basename "$p" .patch)" -m "$(sed -n '1s/^# //p' "$p")"
}
follows() { # <patch>: its name sorts after FOLLOWS, as the one list of patches is sorted
  local name; name=$(basename "$1")
  [[ -n $FOLLOWS && $name != "$FOLLOWS" && $(printf '%s\n' "$FOLLOWS" "$name" | LC_ALL=C sort | head -1) == "$FOLLOWS" ]]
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
  for p in ${patches[@]+"${patches[@]}"}; do
    [[ -e "$p" ]] || continue
    if [[ $p == "$SKILL/staged/$side/"* ]] && follows "$p"; then
      echo "  staged: ${p#"$SKILL/staged/"}  (follows the local $FOLLOWS: tried beside it)"
      continue
    fi
    staged_patch "$side" "$dir" "$p" "${BESIDE:-}"
  done
}

# Everything a baseline of a side can hold, on its clone at the real commit: the reverts, then the set-ups of every
# baseline (staged/<side>/), then each test's own folder (staged/<side>-*/) in turn, on the tree as those left it, which
# is that test's baseline in the simulation. Where the state folder has local patches of the side, all of it is put on
# twice from the reverts: on the committed set-ups alone, and again with the local ones among them, as the next build
# takes them. A failure says which tree it is on, and one on both is named once.
ALONE=()
BESIDE=''
applies_side() { # <side> <dir> <commits…>
  local side=$1 dir=$2 reverted base folder p state=$STATE locals=''; shift 2
  revert_all "$dir" "$@"
  reverted=$(git -C "$dir" rev-parse HEAD)
  local first=''
  for p in "$STATE/staged/$side"/*.patch; do
    if [[ -e "$p" ]]; then locals+="${locals:+ }$(basename "$p")"; first=${first:-$(basename "$p")}; fi
  done
  for BESIDE in '' ${locals:+"beside the local patches $locals"}; do
    # Alone: a state folder with no patch in it.
    if [[ -z $BESIDE ]]; then STATE="$dir/.git/no-state" FOLLOWS=$first; else STATE=$state FOLLOWS=''; fi
    if [[ -n $locals ]]; then echo "  ${BESIDE:-on the committed set-ups}:"; fi
    git -C "$dir" reset -q --hard "$reverted"
    apply_staged "$side" "$dir"
    base=$(git -C "$dir" rev-parse HEAD)
    for folder in "$SKILL/staged/$side"-*/; do
      [[ -d $folder ]] || continue
      for p in "$folder"*.patch; do
        [[ -e "$p" ]] || continue
        if follows "$p"; then
          echo "  staged: ${p#"$SKILL/staged/"}  (follows the local $FOLLOWS: tried beside it)"
          continue
        fi
        staged_patch "$side" "$dir" "$p" "${BESIDE:-on the committed set-ups}"
      done
      git -C "$dir" reset -q --hard "$base"
    done
  done
  STATE=$state BESIDE='' FOLLOWS=''
}
