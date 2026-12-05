#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=delivery/delivery-gate-common.sh
source "$script_dir/delivery-gate-common.sh"
root=$(cd -- "$script_dir/../.." && pwd)
kind_executable=kind cluster_name=fitpilot-delivery evidence_directory=release-evidence/kind keep_cluster=false
usage() { printf '%s\n' 'Usage: run-kind-delivery-drill.sh [--kind-executable PATH] [--cluster-name fitpilot-delivery] [--evidence-directory PATH] [--keep-cluster]'; }
while (($#)); do
  case $1 in
    --kind-executable) fitpilot_require_option_value "$@"; kind_executable=$2; shift ;;
    --cluster-name) fitpilot_require_option_value "$@"; cluster_name=$2; shift ;;
    --evidence-directory) fitpilot_require_option_value "$@"; evidence_directory=$2; shift ;;
    --keep-cluster) keep_cluster=true ;;
    -h|--help) usage; exit 0 ;;
    *) fitpilot_die "unknown option: $1" ;;
  esac
  shift
done
[[ $cluster_name == fitpilot-delivery ]] || fitpilot_die "the drill only permits the fixed isolated cluster name 'fitpilot-delivery'"
fitpilot_require_command "$kind_executable"
fitpilot_require_command docker
fitpilot_require_command kubectl
context=kind-$cluster_name infra_project=fitpilot-delivery-infra infra_compose=$root/deploy/kind/docker-compose.yml
temporary_root=$(mktemp -d "${TMPDIR:-/tmp}/fitpilot-delivery-XXXXXXXX")
baseline_source=$temporary_root/baseline archive=$temporary_root/baseline.tar
cluster_created=false infra_started=false
mkdir -p "$evidence_directory" "$baseline_source"
database_password=db-$(fitpilot_uuid)
initial_jwt_secret=jwt-old-$(fitpilot_uuid)
rotated_jwt_secret=jwt-new-$(fitpilot_uuid)
initial_operations_token=ops-old-$(fitpilot_uuid)
rotated_operations_token=ops-new-$(fitpilot_uuid)
baseline_app=fitpilot-delivery-app:baseline candidate_app=fitpilot-delivery-app:candidate
baseline_web=fitpilot-delivery-web:baseline candidate_web=fitpilot-delivery-web:candidate
backup_tool_image=fitpilot-delivery-pgtools:pg17
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ $keep_cluster == false && $cluster_created == true ]]; then "$kind_executable" delete cluster --name "$cluster_name" >/dev/null || true; fi
  if [[ $infra_started == true ]]; then docker compose -p "$infra_project" -f "$infra_compose" down --volumes --remove-orphans >/dev/null || true; fi
  case $temporary_root in
    "${TMPDIR:-/tmp}"/fitpilot-delivery-*) rm -rf -- "$temporary_root" ;;
    *) printf 'Refusing to remove unexpected temporary directory: %s\n' "$temporary_root" >&2 ;;
  esac
  exit "$status"
}
trap cleanup EXIT INT TERM
new_fitpilot_secret() {
  local manifest
  manifest=$(jq -n --arg db "$(printf '%s' "$database_password" | base64 -w0)" \
    --arg jwt "$(printf '%s' "$initial_jwt_secret" | base64 -w0)" \
    --arg operations "$(printf '%s' "$initial_operations_token" | base64 -w0)" \
    '{apiVersion:"v1",kind:"Secret",metadata:{name:"fitpilot-secrets",namespace:"fitpilot"},type:"Opaque",data:{DB_PASSWORD:$db,JWT_SECRET:$jwt,OPERATIONS_TOKEN:$operations}}')
  apply_manifest "$context" "$manifest"
}
cd "$root"
if "$kind_executable" get clusters | grep -Fx -- "$cluster_name"; then
  fitpilot_die "isolated cluster '$cluster_name' already exists; remove it explicitly before this drill"
fi
# Keep the archived baseline business code while using the Linux delivery launcher.
git archive --format=tar HEAD -o "$archive"
tar -xf "$archive" -C "$baseline_source"
mkdir -p "$baseline_source/scripts/delivery" "$baseline_source/scripts/lib"
cp scripts/delivery/delivery-gate-{common,schema}.sh \
  scripts/delivery/run-kubernetes-rollout.sh "$baseline_source/scripts/delivery/"
cp scripts/lib/common.sh "$baseline_source/scripts/lib/"
docker build -t "$baseline_app" "$baseline_source"
docker build -t "$baseline_web" "$baseline_source/web"
docker build -t "$candidate_app" "$root"
docker build -t "$candidate_web" "$root/web"
docker build --provenance=false -t "$backup_tool_image" -f "$root/deploy/kind/PgTools.Dockerfile" "$root"
export DELIVERY_DB_PASSWORD=$database_password
docker compose -p "$infra_project" -f "$infra_compose" up -d --wait
infra_started=true
"$kind_executable" create cluster --name "$cluster_name" --wait 3m
cluster_created=true
"$kind_executable" load docker-image "$baseline_app" "$baseline_web" "$candidate_app" "$candidate_web" "$backup_tool_image" --name "$cluster_name"
kubectl --context "$context" apply -f deploy/k8s/base/namespace.yml
new_fitpilot_secret
config=(
  'DB_URL=jdbc:postgresql://host.docker.internal:15432/fitpilot'
  'DB_USERNAME=fitpilot' 'REDIS_HOST=host.docker.internal' 'REDIS_PORT=16379'
  'EVENTS_ENABLED=false' 'RAG_ENABLED=false' 'LLM_ENABLED=false' 'OTEL_TRACING_EXPORT_ENABLED=false'
)
config_arguments=()
for config_entry in "${config[@]}"; do config_arguments+=(--config "$config_entry"); done
baseline_evidence=$evidence_directory/baseline
"$baseline_source/scripts/delivery/run-kubernetes-rollout.sh" --kube-context "$context" \
  --app-image "$baseline_app" --web-image "$baseline_web" --evidence-directory "$baseline_evidence" \
  "${config_arguments[@]}" --allow-mutable-images --delete-network-policies-for-host-bridge
rollback_drill=false
jq -e 'has("v22AppliedBefore")' "$baseline_evidence/kubernetes-rollout.json" >/dev/null && rollback_drill=true
docker compose -p "$infra_project" -f "$infra_compose" exec -T postgres \
  psql -U fitpilot -d fitpilot -c "insert into users(username,email,password_hash) values ('delivery-drill','delivery@invalid.local','not-a-login-hash') on conflict do nothing"
source_url=postgresql://fitpilot:$database_password@host.docker.internal:15432/fitpilot
restore_url=postgresql://fitpilot:$database_password@host.docker.internal:15432/fitpilot_restore
"$script_dir/prepare-database-drill.sh" --kube-context "$context" --source-database-url "$source_url" --restore-database-url "$restore_url"
gate_arguments=(--kube-context "$context" --app-image "$candidate_app" --web-image "$candidate_web" \
  --rotated-jwt-secret "$rotated_jwt_secret" --rotated-operations-token "$rotated_operations_token" \
  --evidence-directory "$evidence_directory/candidate" "${config_arguments[@]}" \
  --backup-restore-drill --secret-rotation-drill --revoke-previous-jwt --allow-mutable-images \
  --backup-tool-image "$backup_tool_image" --delete-network-policies-for-host-bridge)
[[ $rollback_drill == false ]] || gate_arguments+=(--rollback-drill)
"$script_dir/run-delivery-gate.sh" "${gate_arguments[@]}"
printf '%s\n' 'KIND_DELIVERY_DRILL=PASS'
