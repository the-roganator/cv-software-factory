#!/usr/bin/env bash
# Runs a command, `make up`'s waits for Argo CD, and while it runs asks Argo CD every INTERVAL seconds (default 15) to
# refresh each Application that is Progressing, then exits as the command does.
#
# Argo CD refreshes an Application when a resource it tracks changes, and finds the Application from the resource's
# tracking label, which it does not put on a CRD (controller/cache/cache.go in Argo CD 3.6). So a CRD becoming
# Established refreshes nothing: an Application whose CRDs were Progressing at its last refresh stays so, and holds the
# sync waves after it, until something else changes or Argo CD reconciles it of itself, minutes later. A normal refresh
# reads each resource's health again from what Argo CD's cache already holds, and changes nothing in the cluster.
#
# KUBECTL is the kubectl command, with its context (the Makefile's).
set -uo pipefail

read -r -a kubectl <<<"${KUBECTL:-kubectl --context k3d-software-factory}"
interval=${INTERVAL:-15}

"$@" &
waited=$!
trap 'kill "$waited" 2>/dev/null' TERM INT

while kill -0 "$waited" 2>/dev/null; do
  sleep "$interval" &
  wait $! 2>/dev/null
  kill -0 "$waited" 2>/dev/null || break
  for app in $("${kubectl[@]}" -n argocd get applications --request-timeout=10s \
    -o jsonpath='{range .items[?(@.status.health.status=="Progressing")]}{.metadata.name}{"\n"}{end}' 2>/dev/null); do
    "${kubectl[@]}" -n argocd annotate application "$app" --overwrite --request-timeout=10s \
      argocd.argoproj.io/refresh=normal >/dev/null 2>&1 || true
  done
done
wait "$waited"
