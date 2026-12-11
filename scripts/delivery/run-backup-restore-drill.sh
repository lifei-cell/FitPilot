#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=delivery/delivery-gate-common.sh
source "$script_dir/delivery-gate-common.sh"
root=$(cd -- "$script_dir/../.." && pwd)
kube_context='' namespace=fitpilot evidence_directory=release-evidence tool_image=pgvector/pgvector:pg17
usage() { printf '%s\n' 'Usage: run-backup-restore-drill.sh --kube-context CONTEXT [--namespace fitpilot] [--evidence-directory PATH] [--tool-image IMAGE]'; }
while (($#)); do
  case $1 in
    --kube-context) fitpilot_require_option_value "$@"; kube_context=$2; shift ;;
    --namespace) fitpilot_require_option_value "$@"; namespace=$2; shift ;;
    --evidence-directory) fitpilot_require_option_value "$@"; evidence_directory=$2; shift ;;
    --tool-image) fitpilot_require_option_value "$@"; tool_image=$2; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fitpilot_die "unknown option: $1" ;;
  esac
  shift
done
[[ -n $kube_context ]] || fitpilot_die "--kube-context is required"
assert_delivery_namespace "$namespace"
assert_kubernetes_context "$kube_context"
mkdir -p "$evidence_directory"
invoke_kubectl "$kube_context" false -n "$namespace" get secret fitpilot-delivery-drill >/dev/null
template=''
while IFS= read -r line || [[ -n $line ]]; do
  if [[ $line =~ ^([[:space:]]*image:[[:space:]]+)pgvector/pgvector:pg17(.*)$ ]]; then
    template+=${BASH_REMATCH[1]}$tool_image${BASH_REMATCH[2]}$'\n'
  else
    template+=$line$'\n'
  fi
done <"$root/deploy/k8s/drills/backup-restore-job.yml"
invoke_kubectl "$kube_context" false -n "$namespace" delete job fitpilot-backup-restore-drill --ignore-not-found >/dev/null
apply_manifest "$kube_context" "$template"
run_drill() {
  wait_for_job_completion "$kube_context" "$namespace" fitpilot-backup-restore-drill 600 || return
  local logs
  logs=$(invoke_kubectl "$kube_context" true -n "$namespace" logs job/fitpilot-backup-restore-drill) || return
  printf '%s\n' "$logs" >"$evidence_directory/backup-restore.log"
  if [[ $logs != *BACKUP_RESTORE_DRILL=PASS* ]]; then
    printf '%s\n' 'ERROR: backup/restore job completed without the PASS marker' >&2
    return 1
  fi
  invoke_kubectl "$kube_context" true -n "$namespace" get job fitpilot-backup-restore-drill -o json >"$evidence_directory/backup-restore-job.json" || return
  printf '%s\n' 'BACKUP_RESTORE_DRILL=PASS'
}
if ! run_drill; then
  kubectl --context "$kube_context" -n "$namespace" logs job/fitpilot-backup-restore-drill >"$evidence_directory/backup-restore-failure.log" 2>&1 || true
  exit 1
fi
