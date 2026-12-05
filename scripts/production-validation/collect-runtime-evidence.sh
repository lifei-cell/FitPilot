#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

output_directory=
operations_token=
interval_seconds=10

usage() {
  cat <<'EOF'
Usage: collect-runtime-evidence.sh --output-directory PATH --operations-token TOKEN [OPTIONS]

Continuously collect container, Prometheus and Outbox runtime evidence.

Options:
  --output-directory PATH  Evidence output directory (required)
  --operations-token TOKEN Operations API token (required)
  --interval-seconds N    Delay between samples (default: 10)
  -h, --help              Show this help
EOF
}

while (($#)); do
  case $1 in
    --output-directory|--operations-token|--interval-seconds)
      fitpilot_require_option_value "$1" "${2-}"
      case $1 in
        --output-directory) output_directory=$2 ;;
        --operations-token) operations_token=$2 ;;
        --interval-seconds) interval_seconds=$2 ;;
      esac
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fitpilot_die "unknown argument: $1"
      ;;
  esac
done

[[ -n $output_directory ]] || fitpilot_die "--output-directory is required"
[[ -n $operations_token ]] || fitpilot_die "--operations-token is required"
fitpilot_require_positive_integer --interval-seconds "$interval_seconds"
fitpilot_require_command docker
fitpilot_require_command curl
fitpilot_require_command jq
mkdir -p "$output_directory"

container_path=$output_directory/container-stats.jsonl
metric_path=$output_directory/runtime-metrics.jsonl
event_path=$output_directory/event-status.jsonl
: >"$container_path"
: >"$metric_path"
: >"$event_path"

prometheus_value_or_null() {
  fitpilot_prometheus_value "$1" || printf 'null\n'
}

append_error() {  local path=$1 timestamp=$2 message=$3
  jq -cn --arg timestamp "$timestamp" --arg collectionError "$message" \
    '{timestamp:$timestamp,collectionError:$collectionError}' >>"$path"
}

collect_containers() {
  local timestamp=$1 ids_output stats line
  if ! ids_output=$(docker compose ps -q 2>&1); then
    append_error "$container_path" "$timestamp" "$ids_output"
    return 0
  fi
  mapfile -t container_ids <<<"$ids_output"
  if ((${#container_ids[@]} == 0)) || [[ -z ${container_ids[0]} ]]; then
    return 0
  fi
  if ! stats=$(docker stats --no-stream --format '{{json .}}' "${container_ids[@]}" 2>&1); then
    append_error "$container_path" "$timestamp" "$stats"
    return 0
  fi
  while IFS= read -r line; do
    [[ -n ${line//[[:space:]]/} ]] || continue
    if ! jq -c --arg timestamp "$timestamp" '{
      timestamp:$timestamp,
      container:.Name,
      cpuPercent:.CPUPerc,
      memoryUsage:.MemUsage,
      memoryPercent:.MemPerc,
      networkIO:.NetIO,
      blockIO:.BlockIO,
      pids:.PIDs
    }' <<<"$line" >>"$container_path"; then
      append_error "$container_path" "$timestamp" "invalid docker stats JSON: $line"
    fi
  done <<<"$stats"
}

while :; do
  timestamp=$(fitpilot_timestamp)
  collect_containers "$timestamp"

  jq -cn --arg timestamp "$timestamp" \
    --argjson appUp "$(prometheus_value_or_null 'up{job="fitpilot"}')" \
    --argjson processCpuUsage "$(prometheus_value_or_null 'process_cpu_usage')" \
    --argjson heapUsedBytes "$(prometheus_value_or_null 'sum(jvm_memory_used_bytes{area="heap"})')" \
    --argjson hikariActive "$(prometheus_value_or_null 'sum(hikaricp_connections_active)')" \
    --argjson hikariMax "$(prometheus_value_or_null 'sum(hikaricp_connections_max)')" \
    --argjson kafkaLagMax "$(prometheus_value_or_null 'max(kafka_consumer_fetch_manager_records_lag) or vector(0)')" \
    --argjson outboxPending "$(prometheus_value_or_null 'fitpilot_outbox_pending')" \
    --argjson outboxOldestSeconds "$(prometheus_value_or_null 'fitpilot_outbox_oldest_pending_seconds')" \
    --argjson http5xxRate "$(prometheus_value_or_null 'sum(rate(http_server_requests_seconds_count{status=~"5.."}[1m]))')" \
    '{timestamp:$timestamp,appUp:$appUp,processCpuUsage:$processCpuUsage,
      heapUsedBytes:$heapUsedBytes,hikariActive:$hikariActive,hikariMax:$hikariMax,
      kafkaLagMax:$kafkaLagMax,outboxPending:$outboxPending,
      outboxOldestSeconds:$outboxOldestSeconds,http5xxRate:$http5xxRate}' >>"$metric_path"

  if event=$(fitpilot_http_json GET http://127.0.0.1:8080/api/v1/operations/events/status \
    '' "$operations_token" 'X-Operations-Token:' 2>&1); then
    jq -cn --arg timestamp "$timestamp" --argjson data "$(jq -c '.data' <<<"$event")" \
      '{timestamp:$timestamp,data:$data}' >>"$event_path"
  else
    append_error "$event_path" "$timestamp" "$event"
  fi
  sleep "$interval_seconds"
done
