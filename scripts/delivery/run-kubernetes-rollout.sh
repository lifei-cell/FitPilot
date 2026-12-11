#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=delivery/delivery-gate-common.sh
source "$script_dir/delivery-gate-common.sh"
# shellcheck source=delivery/delivery-gate-schema.sh
source "$script_dir/delivery-gate-schema.sh"
root=$(cd -- "$script_dir/../.." && pwd)

kube_context='' app_image='' web_image='' namespace=fitpilot evidence_directory=release-evidence
rollback_drill=false allow_mutable_images=false delete_network_policies=false
config_overrides=()
usage() {
  cat <<'EOF'
Usage: run-kubernetes-rollout.sh --kube-context CONTEXT --app-image IMAGE --web-image IMAGE [options]
  --namespace NAME                    Must be fitpilot (default: fitpilot)
  --evidence-directory PATH           Evidence directory (default: release-evidence)
  --config KEY=VALUE                  Override a rendered ConfigMap value; repeatable
  --rollback-drill                    Verify rollback to compatible previous images
  --allow-mutable-images              Permit non-digest images for isolated drills
  --delete-network-policies-for-host-bridge
  -h, --help                          Show this help
EOF
}
while (($#)); do
  case $1 in
    --kube-context) fitpilot_require_option_value "$@"; kube_context=$2; shift ;;
    --app-image) fitpilot_require_option_value "$@"; app_image=$2; shift ;;
    --web-image) fitpilot_require_option_value "$@"; web_image=$2; shift ;;
    --namespace) fitpilot_require_option_value "$@"; namespace=$2; shift ;;
    --evidence-directory) fitpilot_require_option_value "$@"; evidence_directory=$2; shift ;;
    --config) fitpilot_require_option_value "$@"; config_overrides+=("$2"); shift ;;
    --rollback-drill) rollback_drill=true ;;
    --allow-mutable-images) allow_mutable_images=true ;;
    --delete-network-policies-for-host-bridge) delete_network_policies=true ;;
    -h|--help) usage; exit 0 ;;
    *) fitpilot_die "unknown option: $1" ;;
  esac
  shift
done
[[ -n $kube_context && -n $app_image && -n $web_image ]] || fitpilot_die "--kube-context, --app-image and --web-image are required"
assert_delivery_namespace "$namespace"
assert_image_reference "$app_image" "$allow_mutable_images"
assert_image_reference "$web_image" "$allow_mutable_images"
assert_kubernetes_context "$kube_context"
mkdir -p "$evidence_directory"

set_delivery_image() {
  invoke_kubectl "$kube_context" false -n "$namespace" set image "deployment/$1" "$2=$3" >/dev/null
}

status_manifest=$(render_kustomization "$kube_context" "$root/deploy/k8s/overlays/production-schema-status" "$app_image" '' "${config_overrides[@]}")
production=$(render_kustomization "$kube_context" "$root/deploy/k8s/overlays/production" "$app_image" "$web_image" "${config_overrides[@]}")
remove_delivery_job "$kube_context" "$namespace" fitpilot-migrate
v22_applied=$(test_v22_applied "$kube_context" "$namespace" "$status_manifest" "$evidence_directory")
backend=$(get_backend_deployment "$kube_context" "$namespace")
compatibility_annotation=fitpilot.io/v22-compatible-image
previous_app='' compatible_image=''
if [[ -n $backend ]]; then
  previous_app=$(jq -r '.spec.template.spec.containers[] | select(.name == "fitpilot") | .image' <<<"$backend")
  compatible_image=$(jq -r --arg key "$compatibility_annotation" '.metadata.annotations[$key] // ""' <<<"$backend")
fi
previous_web=$(get_deployment_image "$kube_context" "$namespace" fitpilot-web web true)
forward_only=false
if [[ $v22_applied == false || -z $previous_app || $compatible_image != "$previous_app" ]]; then forward_only=true; fi
if [[ $rollback_drill == true && ($forward_only == true || -z $previous_web) ]]; then
  fitpilot_die "rollback drill requires V22 and a gate-verified compatible backend and web deployment"
fi
migration_overlay=production-v22-migration
[[ $v22_applied == false ]] || migration_overlay=production-migration
migration=$(render_kustomization "$kube_context" "$root/deploy/k8s/overlays/$migration_overlay" "$app_image" '' "${config_overrides[@]}")
rollout_started=false

run_rollout() {
  if [[ $forward_only == true ]]; then stop_backend_for_v22 "$kube_context" "$namespace" || return; fi
  apply_manifest "$kube_context" "$migration" || return
  wait_for_job_completion "$kube_context" "$namespace" fitpilot-migrate 300 || return
  invoke_kubectl "$kube_context" true -n "$namespace" logs job/fitpilot-migrate >"$evidence_directory/migration.log" || return
  if [[ $forward_only == true && -n $backend ]]; then
    # The old template stays at zero replicas until the migration has succeeded.
    set_delivery_image fitpilot fitpilot "$app_image" || return
    wait_for_stopped_backend "$kube_context" "$namespace" || return
  fi
  rollout_started=true
  apply_manifest "$kube_context" "$production" || return
  if [[ $delete_network_policies == true ]]; then
    invoke_kubectl "$kube_context" false -n "$namespace" delete networkpolicy fitpilot fitpilot-web --ignore-not-found >/dev/null || return
  fi
  wait_for_deployment "$kube_context" "$namespace" fitpilot || return
  wait_for_deployment "$kube_context" "$namespace" fitpilot-web 3m || return
  local deployed_app deployed_web
  deployed_app=$(get_deployment_image "$kube_context" "$namespace" fitpilot fitpilot) || return
  deployed_web=$(get_deployment_image "$kube_context" "$namespace" fitpilot-web web) || return
  if [[ $deployed_app != "$app_image" || $deployed_web != "$web_image" ]]; then
    printf '%s\n' 'ERROR: deployed image references do not match the requested candidate' >&2
    return 1
  fi
  if [[ $rollback_drill == true ]]; then
    set_delivery_image fitpilot fitpilot "$previous_app" || return
    set_delivery_image fitpilot-web web "$previous_web" || return
    wait_for_deployment "$kube_context" "$namespace" fitpilot || return
    wait_for_deployment "$kube_context" "$namespace" fitpilot-web 3m || return
    [[ $(get_deployment_image "$kube_context" "$namespace" fitpilot fitpilot) == "$previous_app" ]] || return 1
    [[ $(get_deployment_image "$kube_context" "$namespace" fitpilot-web web) == "$previous_web" ]] || return 1
    set_delivery_image fitpilot fitpilot "$app_image" || return
    set_delivery_image fitpilot-web web "$web_image" || return
    wait_for_deployment "$kube_context" "$namespace" fitpilot || return
    wait_for_deployment "$kube_context" "$namespace" fitpilot-web 3m || return
  fi
  invoke_kubectl "$kube_context" false -n "$namespace" annotate deployment/fitpilot "$compatibility_annotation=$app_image" --overwrite >/dev/null || return
  jq -n --arg context "$kube_context" --arg namespace "$namespace" \
    --arg previousAppImage "$previous_app" --arg previousWebImage "$previous_web" \
    --arg candidateAppImage "$app_image" --arg candidateWebImage "$web_image" \
    --argjson v22AppliedBefore "$v22_applied" --argjson forwardOnly "$forward_only" --argjson rollbackDrill "$rollback_drill" \
    '{status:"PASS",context:$context,namespace:$namespace,previousAppImage:$previousAppImage,previousWebImage:$previousWebImage,candidateAppImage:$candidateAppImage,candidateWebImage:$candidateWebImage,migrationCompleted:true,v22AppliedBefore:$v22AppliedBefore,forwardOnly:$forwardOnly,rollbackDrill:$rollbackDrill,candidateRecovered:true}' \
    >"$evidence_directory/kubernetes-rollout.json" || return
  invoke_kubectl "$kube_context" true -n "$namespace" get all -o wide >"$evidence_directory/kubernetes-resources.txt" || return
  printf '%s\n' 'KUBERNETES_DELIVERY_GATE=PASS'
}

if ! run_rollout; then
  if [[ $forward_only == true ]]; then
    printf '%s\n' 'WARNING: V22 forward-only delivery failed. Leave the old backend stopped and retry with a compatible candidate.' >&2
  elif [[ $rollout_started == true ]]; then
    if ! {
      set_delivery_image fitpilot fitpilot "$previous_app"
      [[ -z $previous_web ]] || set_delivery_image fitpilot-web web "$previous_web"
      wait_for_deployment "$kube_context" "$namespace" fitpilot
      [[ -z $previous_web ]] || wait_for_deployment "$kube_context" "$namespace" fitpilot-web 3m
    }; then
      printf '%s\n' 'WARNING: Compatible image recovery failed.' >&2
    fi
  fi
  exit 1
fi
