#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=delivery/delivery-gate-common.sh
source "$script_dir/delivery-gate-common.sh"
kube_context='' app_image='' web_image=''
rotated_jwt_secret=${ROTATED_JWT_SECRET-} rotated_operations_token=${ROTATED_OPERATIONS_TOKEN-}
namespace=fitpilot evidence_directory=release-evidence backup_tool_image=pgvector/pgvector:pg17
rollback_drill=false backup_restore_drill=false secret_rotation_drill=false revoke_previous_jwt=false allow_mutable_images=false delete_network_policies=false
config_overrides=()
usage() {
  cat <<'EOF'
Usage: run-delivery-gate.sh --kube-context CONTEXT --app-image IMAGE --web-image IMAGE [options]
  --rotated-jwt-secret VALUE          Defaults to ROTATED_JWT_SECRET environment variable
  --rotated-operations-token VALUE    Defaults to ROTATED_OPERATIONS_TOKEN environment variable
  --namespace NAME                    Must be fitpilot
  --evidence-directory PATH
  --config KEY=VALUE                  Repeatable ConfigMap override
  --rollback-drill
  --backup-restore-drill
  --secret-rotation-drill
  --revoke-previous-jwt
  --allow-mutable-images
  --backup-tool-image IMAGE
  --delete-network-policies-for-host-bridge
  -h, --help
EOF
}
while (($#)); do
  case $1 in
    --kube-context) fitpilot_require_option_value "$@"; kube_context=$2; shift ;;
    --app-image) fitpilot_require_option_value "$@"; app_image=$2; shift ;;
    --web-image) fitpilot_require_option_value "$@"; web_image=$2; shift ;;
    --rotated-jwt-secret) fitpilot_require_option_value "$@"; rotated_jwt_secret=$2; shift ;;
    --rotated-operations-token) fitpilot_require_option_value "$@"; rotated_operations_token=$2; shift ;;
    --namespace) fitpilot_require_option_value "$@"; namespace=$2; shift ;;
    --evidence-directory) fitpilot_require_option_value "$@"; evidence_directory=$2; shift ;;
    --config) fitpilot_require_option_value "$@"; config_overrides+=("$2"); shift ;;
    --rollback-drill) rollback_drill=true ;;
    --backup-restore-drill) backup_restore_drill=true ;;
    --secret-rotation-drill) secret_rotation_drill=true ;;
    --revoke-previous-jwt) revoke_previous_jwt=true ;;
    --allow-mutable-images) allow_mutable_images=true ;;
    --backup-tool-image) fitpilot_require_option_value "$@"; backup_tool_image=$2; shift ;;
    --delete-network-policies-for-host-bridge) delete_network_policies=true ;;
    -h|--help) usage; exit 0 ;;
    *) fitpilot_die "unknown option: $1" ;;
  esac
  shift
done
[[ -n $kube_context && -n $app_image && -n $web_image ]] || fitpilot_die "context, application image and Web image are required"
if [[ $secret_rotation_drill == true && (-z $rotated_jwt_secret || -z $rotated_operations_token) ]]; then
  fitpilot_die "rotated JWT secret and operations token are required for the rotation drill"
fi
mkdir -p "$evidence_directory"
if [[ $backup_restore_drill == true ]]; then
  backup_status=0
  "$script_dir/run-backup-restore-drill.sh" --kube-context "$kube_context" --namespace "$namespace" \
    --evidence-directory "$evidence_directory" --tool-image "$backup_tool_image" || backup_status=$?
  kubectl --context "$kube_context" -n "$namespace" delete secret fitpilot-delivery-drill --ignore-not-found >/dev/null || true
  ((backup_status == 0)) || exit "$backup_status"
fi
rollout_arguments=(--kube-context "$kube_context" --namespace "$namespace" --app-image "$app_image" --web-image "$web_image" --evidence-directory "$evidence_directory")
for config in "${config_overrides[@]}"; do rollout_arguments+=(--config "$config"); done
[[ $rollback_drill == false ]] || rollout_arguments+=(--rollback-drill)
[[ $allow_mutable_images == false ]] || rollout_arguments+=(--allow-mutable-images)
[[ $delete_network_policies == false ]] || rollout_arguments+=(--delete-network-policies-for-host-bridge)
"$script_dir/run-kubernetes-rollout.sh" "${rollout_arguments[@]}"
if [[ $secret_rotation_drill == true ]]; then
  rotation_arguments=(--kube-context "$kube_context" --namespace "$namespace" --evidence-directory "$evidence_directory" --rotated-jwt-secret "$rotated_jwt_secret" --rotated-operations-token "$rotated_operations_token")
  [[ $revoke_previous_jwt == false ]] || rotation_arguments+=(--revoke-previous-jwt)
  "$script_dir/run-secret-rotation-drill.sh" "${rotation_arguments[@]}"
fi
printf '%s\n' 'DELIVERY_GATE=PASS'
