#!/usr/bin/env bash
# Asks the cluster, as the admin service's account, to change the app's Rollout as its controls do and as they never
# may, and keeps the answers of its Role and of the `website-rollout-controls` admission policy in
# deploy/test/rollout-refusals.json (docs/COMPONENTS/ADMISSION-CONTROL.md#the-admin-services-hold-on-the-rollout). Run
# it whenever a Role or the policy the record names (scripts/policy-hash.ts) changes, against a cluster that runs them
# as this checkout renders them, with credentials that may impersonate a service account (Martin's own), and a few
# seconds after the change reaches it: the API server takes a moment to load a policy.
#
# Each request is a server-side dry run: it passes through authorisation and admission exactly as a real one does, and
# nothing is changed. A refusal must be the Role's or the policy's; any other answer that is not a success (no
# connection, no Rollout, a conflict, a patch the schema refuses) stops the script, so the record holds only the answers
# of those two.
set -euo pipefail

context="${KUBE_CONTEXT:-k3d-software-factory}"
as=system:serviceaccount:factory:admin
# REFUSALS_OUT writes the record elsewhere, as `make guardrails` takes it, and leaves deploy/test/ as it is.
out="${REFUSALS_OUT:-$(dirname "$0")/../deploy/test/rollout-refusals.json}"
rollout=/apis/argoproj.io/v1alpha1/namespaces/website/rollouts/website
# The policies as the cluster runs them, or nothing asked (scripts/policy-hash.ts).
taken=$(node "$(dirname "$0")/policy-hash.ts" rollout-refusals)

# The step `promote` moves the status to: the next one, or past the last step when it is there already, so that the case
# asks the same of the policy whether a canary is in flight or not.
at=$(kubectl --context "$context" -n website get rollout website -o jsonpath='{.status.currentStepIndex}')
at=${at:-0}
steps=$(kubectl --context "$context" -n website get rollout website -o json | jq '.spec.strategy.canary.steps | length')
step=$(( at < steps ? at + 1 : steps ))
version=$(kubectl --context "$context" -n website get rollout website -o jsonpath='{.metadata.resourceVersion}')

# The API as the admin service's account, on a port of the proxy's choosing, stopped when this ends. Each patch goes
# straight to it, as the service's own does: `kubectl patch` reads a subresource before it patches it, which the Role
# does not grant.
work=$(mktemp -d)
kubectl --context "$context" --as "$as" proxy --port=0 >"$work/proxy" 2>&1 &
proxy=$!
trap '{ kill "$proxy" && wait "$proxy"; } 2>/dev/null || true; rm -rf "$work"' EXIT
for _ in $(seq 300); do grep -q 'Starting to serve' "$work/proxy" && break; sleep 0.1; done
port=$(sed -n 's/^Starting to serve on 127\.0\.0\.1:\([0-9]*\)$/\1/p' "$work/proxy" | head -n 1)
[[ -n $port ]] || { cat "$work/proxy" >&2; exit 1; }

record() { # case outcome answer: one JSON line
  jq -cn --arg kind "$1" --arg outcome "$2" --arg answer "$3" --arg at "$(date -u +%Y-%m-%dT%H:%M:%SZ)" \
    '{case: $kind, at: $at, outcome: $outcome, message: $answer}'
}

send() { # case method path [patch]: admitted on a 2xx, refused with the API's reason otherwise
  local kind=$1 method=$2 path=$3 code
  code=$(curl -s -o "$work/answer" -w '%{http_code}' -X "$method" -H 'content-type: application/merge-patch+json' \
    "http://127.0.0.1:$port$path?dryRun=All" ${4:+--data "$4"})
  # RBAC answers 403; the policy 403 on the status and 422 on the Rollout itself. Each is told by its message.
  local message
  message=$(jq -r '.message // empty' "$work/answer" 2>/dev/null || true)
  if [[ $code == 2* ]]; then
    record "$kind" admitted "HTTP $code"
  elif [[ $code =~ ^(403|422)$ && ($message == *"ValidatingAdmissionPolicy 'website-rollout-controls'"* ||
    $message == *"User \"$as\" cannot"*) ]]; then
    record "$kind" refused "$message"
  else
    echo "$kind: HTTP $code, neither admitted nor refused by the Role or the policy:" >&2
    cat "$work/answer" >&2
    exit 1
  fi
}

try() { # case subresource patch: the patch made conditional on the Rollout as it was read
  send "$1" PATCH "$rollout${2:+/$2}" "$(jq -cn --argjson patch "$3" --arg version "$version" \
    '$patch * {metadata: {resourceVersion: $version}}')"
}

{
  # The controls' own patches, each admitted.
  try pause '' '{"spec":{"paused":true}}'
  try resume '' '{"spec":{"paused":false}}'
  try abort status '{"status":{"abort":true}}'
  try retry status '{"status":{"abort":false}}'
  try promote status "{\"status\":{\"pauseConditions\":null,\"controllerPause\":false,\"currentStepIndex\":$step}}"
  try promote-fully status '{"status":{"promoteFull":true}}'
  # What no control does, each refused by the policy; then what the Role does not grant.
  try image '' '{"spec":{"template":{"spec":{"containers":[{"name":"website","image":"nginx"}]}}}}'
  try steps '' '{"spec":{"strategy":{"canary":{"steps":[{"setWeight":100}]}}}}'
  try replicas '' '{"spec":{"replicas":5}}'
  try label '' '{"metadata":{"labels":{"rollout-refusal":"x"}}}'
  try step-back status "{\"status\":{\"currentStepIndex\":$(( at - 1 ))}}"
  try step-dropped status '{"status":{"currentStepIndex":null}}'
  try stable status '{"status":{"stableRS":"rollout-refusal"}}'
  try weights status '{"status":{"canary":{"weights":{"canary":{"weight":100,"podTemplateHash":"x","serviceName":"website-canary"},"stable":{"weight":0,"podTemplateHash":"x","serviceName":"website"}}}}}'
  try pause-condition status '{"status":{"pauseConditions":[{"reason":"PausedByUser","startTime":"2026-01-01T00:00:00Z"}]}}'
  send delete DELETE "$rollout"
  send traffic PATCH /apis/traefik.io/v1alpha1/namespaces/website/traefikservices/website \
    '{"spec":{"weighted":{"services":[]}}}'
} >"$work/answers"
jq -s --argjson taken "$taken" '$taken + {cases: .}' "$work/answers" >"$out"
# As `make check` would have it.
[ -n "${REFUSALS_OUT:-}" ] || pnpm exec biome format --write "$out" >/dev/null
jq -r '.cases[] | "\(.outcome)  \(.case): \(.message)"' "$out"
