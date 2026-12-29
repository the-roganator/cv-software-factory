#!/usr/bin/env bash
# Watches the cluster platform.yml makes while `make up` waits for it, and says when to stop waiting
# (docs/COMPONENTS/CI-PIPELINE.md#the-platform-check). It prints a line and exits 1 on the first of:
#
#   ceiling      DEADLINE seconds (default 720) have passed since it started
#   comparison   an Application has a ComparisonError (Argo CD cannot render it) that outlasts a hard refresh
#   degraded     an Application but `website` or `root` has stayed Degraded for DEGRADED seconds (default 300)
#
# With that line it names root's sync, each Job not complete or with failed attempts, and, at the ceiling, each
# Application not yet Synced and Healthy. It exits 0 once WATCHED, the process it watches, has ended. KUBECTL is the
# kubectl command with its context.
set -uo pipefail

read -r -a kubectl <<<"${KUBECTL:-kubectl --context k3d-software-factory}"
# Every request to the API ends within READ_TIMEOUT (default 10s), so an API that does not answer cannot hold the watch
# past its ceiling. A read that fails or times out tells it nothing: no Application is taken for healthy, nor for broken.
kubectl+=(--request-timeout="${READ_TIMEOUT:-10s}")
deadline=$((SECONDS + ${DEADLINE:-720}))
interval=${INTERVAL:-15}
degraded_for=${DEGRADED:-300}
# What it has seen of each Application, a file each: when it was first seen Degraded, and when Argo CD last compared
# it, if that comparison found a ComparisonError.
seen=$(mktemp -d)
trap 'rm -rf "$seen"' EXIT

# What root's sync is doing, as Argo CD's operation says: its phase and message, which name the hook it waits on.
root_sync() {
  "${kubectl[@]}" -n argocd get application root -o json 2>/dev/null |
    jq -r '.status.operationState // empty | "\(.phase // "Unknown"): \(.message // "no message" | gsub("\n"; " "))"' ||
    true
}

# Each Job not complete or with failed attempts, a line each: its failed count, and the last log line of the last
# attempt that failed.
jobs_waited() {
  local jobs ns job failed state pod line last
  jobs=$("${kubectl[@]}" get jobs -A -o json 2>/dev/null) || return 0
  # From a file: a cluster's pods are more than one argument may hold.
  "${kubectl[@]}" get pods -A -o json >"$seen/pods.json" 2>/dev/null || echo '{"items":[]}' >"$seen/pods.json"
  jq -r --slurpfile pods "$seen/pods.json" '$pods[0] as $pods | .items[] |
    (any(.status.conditions[]?; .type == "Complete" and .status == "True")) as $complete |
    select((.status.failed // 0) > 0 or ($complete | not)) | .metadata as $job |
    ([$pods.items[] | select(.metadata.namespace == $job.namespace and .status.phase == "Failed" and
        any(.metadata.ownerReferences[]?; .kind == "Job" and .name == $job.name))] |
      sort_by(.status.containerStatuses[0].state.terminated.finishedAt // .metadata.creationTimestamp) |
      last | .metadata.name // "-") as $last |
    "\($job.namespace) \($job.name) \(.status.failed // 0) \(if $complete then "complete" else "not-complete" end) \($last)"' \
    <<<"$jobs" 2>/dev/null |
    while read -r ns job failed state pod; do
      line="  Job $ns/$job: $failed failed $([ "$failed" = 1 ] && echo attempt || echo attempts)"
      [ "$state" = complete ] && line+=", then completed" || line+=", not complete"
      if [ "$pod" != - ]; then
        last=$("${kubectl[@]}" -n "$ns" logs "$pod" --all-containers --tail=20 2>/dev/null | grep -v '^[[:space:]]*$' | tail -1)
        line+="; the last failed, $pod, ended: ${last:-no log}"
      fi
      echo "$line"
    done
}

# What it waited on, after the line it stops on.
waited_on() {
  local root
  root=$(root_sync)
  [ -z "$root" ] || echo "  root's sync: $root"
  jobs_waited
}

while [ -z "${WATCHED:-}" ] || kill -0 "$WATCHED" 2>/dev/null; do
  if ((SECONDS >= deadline)); then
    root=$(root_sync)
    echo "ceiling: the cluster did not come up within ${DEADLINE:-720} seconds; root's sync: ${root:-not started}"
    jobs_waited
    echo "Not yet Synced and Healthy:"
    "${kubectl[@]}" -n argocd get applications -o json 2>/dev/null | jq -r '.items[] |
      select(.status.sync.status != "Synced" or .status.health.status != "Healthy") | .metadata.name as $app |
      "  \($app) \(.status.sync.status // "Unknown") \(.status.health.status // "Unknown")",
      (.status.resources[]? | select(.status != "Synced" or (.health.status // "Healthy") != "Healthy") |
        "    \(.kind)/\(.namespace // "")/\(.name) \(.status) \(.health.status // "") \(.health.message // "")")'
    exit 1
  fi
  # One line per Application: its name, its health, how many ComparisonErrors it has now, when it was compared, and
  # the first error's message, last, as the rest of the line.
  states=$("${kubectl[@]}" -n argocd get applications -o json 2>/dev/null | jq -r '.items[] |
    [.status.conditions[]? | select(.type == "ComparisonError") | .message | gsub("\n"; " ")] as $errors |
    "\(.metadata.name) \(.status.health.status // "Unknown") \($errors | length) \(.status.reconciledAt // "never") \($errors[0] // "")"' || true)
  while read -r app health errors compared message; do
    [ -n "$app" ] || continue
    # Argo CD keeps a ComparisonError, and its repo server the failed render, until its next resync, minutes later. So
    # on first seeing one this asks for a hard refresh, which renders again now, and stops only if the error is still
    # there once `reconciledAt` has moved: a fetch that failed once while the repo server started clears.
    if [ "$errors" -gt 0 ]; then
      if [ -e "$seen/$app.compared" ] && [ "$(<"$seen/$app.compared")" != "$compared" ]; then
        echo "comparison: Argo CD cannot render $app:"
        echo "  $message"
        waited_on
        exit 1
      fi
      if [ ! -e "$seen/$app.compared" ]; then
        echo "$compared" >"$seen/$app.compared"
        "${kubectl[@]}" -n argocd annotate application "$app" argocd.argoproj.io/refresh=hard --overwrite >/dev/null 2>&1 || true
        echo "$app: a ComparisonError at its comparison of $compared; asked for a hard refresh" >&2
      fi
    else
      rm -f "$seen/$app.compared"
    fi
    # While a pod crashes until what it needs is ready, its Deployment is Progressing, and Degraded only once its
    # progress deadline has passed: one Degraded this much longer is not coming up. The website's health is its
    # release's, and root's rolls it up (scripts/wait-deployed.sh), so neither is judged.
    if [ "$health" = Degraded ] && [ "$app" != website ] && [ "$app" != root ]; then
      [ -e "$seen/$app.degraded" ] || echo "$SECONDS" >"$seen/$app.degraded"
      since=$(<"$seen/$app.degraded")
      if ((SECONDS - since >= degraded_for)); then
        echo "degraded: $app has been Degraded for $((SECONDS - since)) seconds"
        waited_on
        exit 1
      fi
    else
      rm -f "$seen/$app.degraded"
    fi
  done <<<"$states"
  sleep "$interval"
done
exit 0
