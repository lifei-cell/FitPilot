#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=delivery/delivery-gate-common.sh
source "$script_dir/delivery-gate-common.sh"

kube_context='' source_url='' restore_url='' namespace=fitpilot
usage() { printf '%s\n' 'Usage: prepare-database-drill.sh --kube-context CONTEXT --source-database-url URL --restore-database-url URL [--namespace fitpilot]'; }
while (($#)); do
  case $1 in
    --kube-context) fitpilot_require_option_value "$@"; kube_context=$2; shift ;;
    --source-database-url) fitpilot_require_option_value "$@"; source_url=$2; shift ;;
    --restore-database-url) fitpilot_require_option_value "$@"; restore_url=$2; shift ;;
    --namespace) fitpilot_require_option_value "$@"; namespace=$2; shift ;;
    -h|--help) usage; exit 0 ;;
    *) fitpilot_die "unknown option: $1" ;;
  esac
  shift
done
[[ -n $kube_context && -n $source_url && -n $restore_url ]] || fitpilot_die "context and both database URLs are required"
[[ $source_url != "$restore_url" ]] || fitpilot_die "source and restore database URLs must be different"
[[ $source_url =~ ^postgres(ql)?:// && $restore_url =~ ^postgres(ql)?:// ]] || fitpilot_die "backup/restore drill requires PostgreSQL connection URLs"
assert_kubernetes_context "$kube_context"
source_base64=$(printf '%s' "$source_url" | base64 -w0)
restore_base64=$(printf '%s' "$restore_url" | base64 -w0)
manifest=$(jq -n --arg namespace "$namespace" --arg source "$source_base64" --arg restore "$restore_base64" \
  '{apiVersion:"v1",kind:"Secret",metadata:{name:"fitpilot-delivery-drill",namespace:$namespace},type:"Opaque",data:{SOURCE_DATABASE_URL:$source,RESTORE_DATABASE_URL:$restore}}')
apply_manifest "$kube_context" "$manifest"
printf '%s\n' 'DATABASE_DRILL_SECRET=READY'
