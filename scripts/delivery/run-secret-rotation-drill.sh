#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=delivery/delivery-gate-common.sh
source "$script_dir/delivery-gate-common.sh"
root=$(cd -- "$script_dir/../.." && pwd)
kube_context='' rotated_jwt_secret=${ROTATED_JWT_SECRET-} rotated_operations_token=${ROTATED_OPERATIONS_TOKEN-}
namespace=fitpilot evidence_directory=release-evidence revoke_previous_jwt=false
usage() { printf '%s\n' 'Usage: run-secret-rotation-drill.sh --kube-context CONTEXT [--rotated-jwt-secret VALUE] [--rotated-operations-token VALUE] [--namespace fitpilot] [--evidence-directory PATH] [--revoke-previous-jwt]'; }
while (($#)); do
  case $1 in
    --kube-context) fitpilot_require_option_value "$@"; kube_context=$2; shift ;;
    --rotated-jwt-secret) fitpilot_require_option_value "$@"; rotated_jwt_secret=$2; shift ;;
    --rotated-operations-token) fitpilot_require_option_value "$@"; rotated_operations_token=$2; shift ;;
    --namespace) fitpilot_require_option_value "$@"; namespace=$2; shift ;;
    --evidence-directory) fitpilot_require_option_value "$@"; evidence_directory=$2; shift ;;
    --revoke-previous-jwt) revoke_previous_jwt=true ;;
    -h|--help) usage; exit 0 ;;
    *) fitpilot_die "unknown option: $1" ;;
  esac
  shift
done
[[ -n $kube_context ]] || fitpilot_die "--kube-context is required"
assert_delivery_namespace "$namespace"
((${#rotated_jwt_secret} >= 32)) && [[ $(printf '%s' "$rotated_jwt_secret" | wc -c) -ge 32 ]] || fitpilot_die "rotated JWT secret must contain at least 32 bytes"
[[ -n ${rotated_operations_token//[[:space:]]/} ]] || fitpilot_die "rotated operations token must not be empty"
assert_kubernetes_context "$kube_context"
mkdir -p "$evidence_directory"
original_json=$(invoke_kubectl "$kube_context" true -n "$namespace" get secret fitpilot-secrets -o json)
for required_key in JWT_SECRET OPERATIONS_TOKEN; do
  jq -e --arg key "$required_key" '.data | has($key)' >/dev/null <<<"$original_json" || fitpilot_die "fitpilot-secrets is missing required key $required_key"
done
secret_type=$(jq -r '.type // "Opaque"' <<<"$original_json")
secret_manifest() {
  jq -n --arg namespace "$namespace" --arg type "$secret_type" --argjson data "$1" \
    '{apiVersion:"v1",kind:"Secret",metadata:{name:"fitpilot-secrets",namespace:$namespace},type:$type,data:$data}'
}
restart_application() {
  invoke_kubectl "$kube_context" false -n "$namespace" annotate deployment/fitpilot "fitpilot.io/secret-rotation=$1" --overwrite >/dev/null || return
  invoke_kubectl "$kube_context" false -n "$namespace" rollout restart deployment/fitpilot >/dev/null || return
  wait_for_deployment "$kube_context" "$namespace" fitpilot || return
}
rotation_id=$(date -u +%Y%m%dTH%H%M%SZ)
original_data=$(jq -c '.data' <<<"$original_json")
new_jwt=$(printf '%s' "$rotated_jwt_secret" | base64 -w0)
new_operations=$(printf '%s' "$rotated_operations_token" | base64 -w0)
stage_one=$(jq -c --arg jwt "$new_jwt" --arg operations "$new_operations" \
  '.JWT_PREVIOUS_SECRET = .JWT_SECRET | .PREVIOUS_OPERATIONS_TOKEN = .OPERATIONS_TOKEN | .JWT_SECRET = $jwt | .OPERATIONS_TOKEN = $operations' <<<"$original_data")
run_rotation() {
  apply_manifest "$kube_context" "$(secret_manifest "$stage_one")" || return
  restart_application "$rotation_id-stage" || return
  local app_image check auth_logs stage_two
  app_image=$(get_deployment_image "$kube_context" "$namespace" fitpilot fitpilot) || return
  check=''
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line =~ ^([[:space:]]*image:[[:space:]]+)ghcr\.io/example/fitpilot:[^[:space:]]+(.*)$ ]]; then
      check+=${BASH_REMATCH[1]}$app_image${BASH_REMATCH[2]}$'\n'
    else
      check+=$line$'\n'
    fi
  done <"$root/deploy/k8s/drills/secret-rotation-check-job.yml"
  invoke_kubectl "$kube_context" false -n "$namespace" delete job fitpilot-secret-rotation-check --ignore-not-found >/dev/null || return
  apply_manifest "$kube_context" "$check" || return
  wait_for_job_completion "$kube_context" "$namespace" fitpilot-secret-rotation-check 300 || return
  auth_logs=$(invoke_kubectl "$kube_context" true -n "$namespace" logs job/fitpilot-secret-rotation-check) || return
  printf '%s\n' "$auth_logs" >"$evidence_directory/secret-rotation-auth.log"
  if [[ $auth_logs != *SECRET_ROTATION_AUTH_CHECK=PASS* ]]; then
    printf '%s\n' 'ERROR: rotated operations token verification did not pass' >&2
    return 1
  fi
  stage_two=$(jq -c 'del(.PREVIOUS_OPERATIONS_TOKEN)' <<<"$stage_one")
  [[ $revoke_previous_jwt == false ]] || stage_two=$(jq -c 'del(.JWT_PREVIOUS_SECRET)' <<<"$stage_two")
  apply_manifest "$kube_context" "$(secret_manifest "$stage_two")" || return
  restart_application "$rotation_id-final" || return
  jq -n --arg rotationId "$rotation_id" --argjson previousJwtRevoked "$revoke_previous_jwt" \
    '{status:"PASS",rotationId:$rotationId,previousJwtRevoked:$previousJwtRevoked,newOperationsTokenAccepted:true,previousOperationsTokenRejected:true}' >"$evidence_directory/secret-rotation.json" || return
  printf '%s\n' 'SECRET_ROTATION_DRILL=PASS'
}
if ! run_rotation; then
  kubectl --context "$kube_context" -n "$namespace" logs job/fitpilot-secret-rotation-check >"$evidence_directory/secret-rotation-failure.log" 2>&1 || true
  apply_manifest "$kube_context" "$(secret_manifest "$original_data")"
  restart_application "$rotation_id-rollback"
  exit 1
fi
