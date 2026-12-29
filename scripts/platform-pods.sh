#!/usr/bin/env bash
# The platform check's end: whether every workload of the cluster it made is running and ready, which Argo CD's health
# does not say (docs/COMPONENTS/CI-PIPELINE.md#the-platform-check). `judge` says what is a fault.
#
# On the cluster (no arguments), it looks every INTERVAL seconds (default 10) for up to SETTLE seconds (default 180),
# and passes on two looks with no fault, STEADY seconds apart (default 30), between which no container restarted.
# Otherwise it names each pod and its reason, keeps its logs and its `describe` in OUT (a directory, for the run's
# `cluster` artifact), and exits 1. KUBECTL is the kubectl command with its context.
#
# With two files, `kubectl get pods -A -o json` and `kubectl get jobs -A -o json` as recorded, it judges them once, as
# of NOW (seconds since the epoch; default now), prints the faults, and exits 1 if there are any: the test's way in.
set -uo pipefail

recent=${RECENT:-120}

# The faults, one line each, `namespace/pod: reason`, from pods and jobs as JSON, as of `now`. A pod is a fault when:
# - a container, or an init container, is waiting, for any reason (an init container is judged on that alone);
# - a container is not ready: running and failing its readiness, or exited and not yet started again;
# - it is Pending, Failed or Unknown;
# - a container last ended less than RECENT seconds ago: it is still restarting. Restarts are not counted, as workers
#   restart while Postgres and the migrations come up.
# Not so a pod that has Succeeded, nor any of a completed Job, whose failed attempts are its own business once it
# succeeds (`retries`), nor of any Job in `website`: those are the canary analysis's journeys, run on the app's `main`,
# and a canary they judge bad is the release's business.
judge() { # pods.json jobs.json now
  jq -rn --slurpfile pods "$1" --slurpfile jobs "$2" --argjson now "$3" --argjson recent "$recent" '
    ([$jobs[0].items[] | select(any(.status.conditions[]?; .type == "Complete" and .status == "True"))
      | "\(.metadata.namespace)/\(.metadata.name)"]) as $complete |
    def ended: (.lastState.terminated.finishedAt // empty | sub("\\.[0-9]+Z$"; "Z") | fromdateiso8601);
    def waiting($kind): select(.state.waiting) |
      "\($kind) \(.name) waiting: \(.state.waiting.reason // "unknown")\(.state.waiting.message // "" | if . == "" then "" else ": " + (split("\n")[0]) end)";
    $pods[0].items[] | . as $pod | "\(.metadata.namespace)/\(.metadata.name)" as $name |
    select(.status.phase != "Succeeded") |
    select([.metadata.ownerReferences[]? | select(.kind == "Job") | "\($pod.metadata.namespace)/\(.name)"]
      | any(IN($complete[])) or (length > 0 and $pod.metadata.namespace == "website") | not) |
    [
      (.status.initContainerStatuses[]? | waiting("init container")),
      (.status.containerStatuses[]? | waiting("container")),
      (.status.containerStatuses[]? | select((.ready | not) and (.state.waiting | not)) |
        "container \(.name) not ready, \(if .state.running then "running" elif .state.terminated then
          "exited \(.state.terminated.exitCode), \(.state.terminated.reason // "unknown")" else "not started" end)"),
      (.status.containerStatuses[]? | ended as $at | select($now - $at < $recent) |
        "container \(.name) restarted \($now - $at | floor)s ago (\(.restartCount) restarts; last exit \(.lastState.terminated.exitCode), \(.lastState.terminated.reason // "unknown"))"),
      (select(.status.phase == "Pending" and ([.status.containerStatuses[]?, .status.initContainerStatuses[]? | select(.state.waiting)] | length == 0)) |
        "Pending: \([.status.conditions[]? | select(.status != "True") | "\(.type) \(.reason // "") \(.message // "")"] | join("; ") | if . == "" then "not started" else . end)"),
      (select(.status.phase == "Failed" or .status.phase == "Unknown") |
        "\(.status.phase)\([.status.reason, .status.message] | map(select(. != null and . != "")) | if length > 0 then ": " + join(" ") else "" end)")
    ] | select(length > 0) | "\($name): \(join("; "))"'
}

# A completed Job's attempts that failed, one line each, `namespace/pod: …`: not faults, but said, as retries.
retries() { # pods.json jobs.json
  jq -rn --slurpfile pods "$1" --slurpfile jobs "$2" '
    ([$jobs[0].items[] | select(any(.status.conditions[]?; .type == "Complete" and .status == "True"))
      | "\(.metadata.namespace)/\(.metadata.name)"]) as $complete |
    $pods[0].items[] | select(.status.phase == "Failed") | . as $pod |
    [.metadata.ownerReferences[]? | select(.kind == "Job") | "\($pod.metadata.namespace)/\(.name)" | select(IN($complete[]))][0] //
      empty | "\($pod.metadata.namespace)/\($pod.metadata.name): a failed attempt of Job \(.), which completed"'
}

if [ $# -eq 2 ]; then
  retries "$1" "$2" | sed 's/^/retry: /' >&2
  faults=$(judge "$1" "$2" "${NOW:-$(date +%s)}") || exit 2
  [ -z "$faults" ] && exit 0
  printf '%s\n' "$faults"
  exit 1
fi

read -r -a kubectl <<<"${KUBECTL:-kubectl --context k3d-software-factory}"
kubectl+=(--request-timeout="${READ_TIMEOUT:-10s}")
work=$(mktemp -d)
trap 'rm -rf "$work"' EXIT
# Each container's restarts, one line each, to tell two clean looks apart from a crash between them: one look could fall
# while a slow crash loop's container is running.
restarts() { jq -r '.items[] | "\(.metadata.namespace)/\(.metadata.name)" as $pod |
  (.status.containerStatuses[]?, .status.initContainerStatuses[]?) | "\($pod) \(.name) \(.restartCount)"' "$1" | sort; }

deadline=$((SECONDS + ${SETTLE:-180}))
faults="no look could read the cluster"
clean_at=
while true; do
  if "${kubectl[@]}" get pods -A -o json >"$work/pods.json" && "${kubectl[@]}" get jobs -A -o json >"$work/jobs.json" &&
    found=$(judge "$work/pods.json" "$work/jobs.json" "$(date +%s)"); then
    faults=$found
    unread=
    if [ -z "$faults" ]; then
      restarts "$work/pods.json" >"$work/now"
      if [ -n "$clean_at" ] && ((SECONDS - clean_at >= ${STEADY:-30})) && cmp -s "$work/now" "$work/clean"; then
        echo "Every pod is running and ready, and none restarted in the last ${recent} seconds, nor in $((SECONDS - clean_at)) more."
        seen=$(retries "$work/pods.json" "$work/jobs.json")
        if [ -n "$seen" ]; then
          echo "Retries, not faults:"
          sed 's/^/  /' <<<"$seen"
          [ -z "${GITHUB_STEP_SUMMARY:-}" ] ||
            { echo "### Retries of Jobs that completed, not faults"; echo; tr -d '`' <<<"$seen" | sed 's/.*/- `&`/'; } >>"$GITHUB_STEP_SUMMARY"
        fi
        exit 0
      fi
      if [ -z "$clean_at" ] || ! cmp -s "$work/now" "$work/clean"; then clean_at=$SECONDS; cp "$work/now" "$work/clean"; fi
    else
      clean_at=
    fi
  else
    unread="The last look could not read the cluster; the look before it found:"
  fi
  ((SECONDS >= deadline)) && break
  sleep "${INTERVAL:-10}"
done

[ -n "$faults" ] || faults="no two looks ${STEADY:-30} seconds apart found every pod running, ready and not restarting"
echo "Not running and ready after ${SETTLE:-180} seconds more:"
[ -z "$unread" ] || echo "  $unread"
sed 's/^/  /' <<<"$faults"
if [ -n "${GITHUB_STEP_SUMMARY:-}" ]; then
  # Each line as code, with any backquote of a pod's own message taken out so it cannot end the span.
  { echo "### Pods not running and ready"; echo; tr -d '`' <<<"$faults" | sed 's/.*/- `&`/'; } >>"$GITHUB_STEP_SUMMARY"
fi
# Each pod's logs, its previous container's too, and its description, for the artifact.
if [ -n "${OUT:-}" ]; then
  mkdir -p "$OUT"
  while IFS= read -r line; do
    pod=${line%%: *}
    [[ $pod == */* ]] || continue
    file="$OUT/${pod//\//_}"
    "${kubectl[@]}" -n "${pod%%/*}" describe pod "${pod#*/}" >"$file.describe.txt" 2>&1
    "${kubectl[@]}" -n "${pod%%/*}" logs "${pod#*/}" --all-containers --tail=200 >"$file.log" 2>&1
    "${kubectl[@]}" -n "${pod%%/*}" logs "${pod#*/}" --all-containers --previous --ignore-errors --tail=200 >"$file.previous.log" 2>&1
  done <<<"$faults"
fi
exit 1
