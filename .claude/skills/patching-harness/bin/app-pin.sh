# shellcheck shell=bash
# The app copy's pin of its baseline's build (copies.sh sources this).
#
# The pin goes in as every pin of the real app's does: the scratch App's deploy pull request, passed by the review gate
# as an exact pin and merged by Martin's queue (deploy-pin.ts), since the worker queues the app's next deploy only when
# every commit it carries is such a merge or a merged move of the App's, and a pin pushed straight on main is neither.
#
# The gate passes a deploy as an exact pin only when the image it runs was built from a commit that descends from the
# one the image it replaces was built from. A baseline built again descends from no earlier baseline's commit, so the
# image its overlay names as built is no ancestor's, and a pull request that replaces it is held. So the baseline's
# own build is pinned by a commit pushed on main, as the factory's pin is; that commit is built in its turn; and the
# pull request moves the pin from the first build to the second, which descends from it.
#
# The caller gives WORK, STATE and APP_COPY, and `die`, `commit`, `pin_overlays` (which reads images.env),
# `push_baseline`, `build_on` (a dispatched build's run), `run_ok`, `digest` (a reference's), `pin_factory` and
# `deploy_pin` (deploy-pin.ts, which prints the merge).
pin_app() { # <the baseline as built, whose image images.env names>: leaves the clone at the merge
  local built=$1 dir="$WORK/app" first run second merged
  git -C "$dir" checkout -q -f --detach "$built"
  pin_overlays app
  commit "$dir" "chore(scratch): pin the image this copy's build made from its baseline"
  first=$(git -C "$dir" rev-parse HEAD)
  push_baseline "$APP_COPY" "$dir"
  run=$(build_on "$APP_COPY" "$first") || die "build.yml did not start in $APP_COPY at $first"
  run_ok "$run" "$APP_COPY" || die "build.yml failed in $APP_COPY (run $run)"
  second=$(digest "ghcr.io/$APP_COPY:$first") && [[ $second == sha256:* ]] || die "no image of $APP_COPY at $first"
  sed -i.bak "s/^DIGEST_website=.*/DIGEST_website=$second/" "$STATE/images.env" && rm -f "$STATE/images.env.bak"
  pin_overlays app
  commit "$dir" "chore(scratch): pin the image this copy's build made from that pin"
  merged=$(deploy_pin "$APP_COPY" "$dir" "$first") || die "the app's deploy pin did not merge"
  git -C "$dir" fetch -q "https://github.com/$APP_COPY" "$merged" &&
    git -C "$dir" checkout -q -f --detach "$merged" || die "the app's deploy pin $merged did not fetch"
}

# Both copies' pins, the factory's by `pin_factory`, and only then the record of them (work/<side>.sha), which `reset`
# pushes and the next `pin-images` holds main to: a pin-images that fails part way leaves the record at the baseline as
# built, so `reset`, then `pin-images`, runs it again.
pin_sides() { # <the factory baseline as built> <the app's>
  pin_factory "$1"
  pin_app "$2"
  git -C "$WORK/factory" rev-parse HEAD >"$WORK/factory.sha"
  git -C "$WORK/app" rev-parse HEAD >"$WORK/app.sha"
}

# The last pin-images' digests stay beside this one's, for the refusal record's signed builds (refusal_images), which
# must be of an earlier build than the one pinned. A pin-images run again on the baseline it failed on has written
# images.env for that baseline already: its digests are not the last baseline's, and are not kept as such.
keep_last_images() { # <factory commit> <app commit>
  local of="$1 $2"
  if [[ -f "$STATE/images.env" && $(cat "$STATE/images.built" 2>/dev/null) != "$of" ]]; then
    cp "$STATE/images.env" "$STATE/images.prev.env"
  fi
  echo "$of" >"$STATE/images.built"
}
