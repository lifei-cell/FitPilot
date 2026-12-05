#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

output_directory=
timeout_seconds=180

usage() {
  cat <<'EOF'
Usage: test-observability.sh --output-directory PATH [OPTIONS]

Validate the FitPilot Compose observability stack and alert recovery.

Options:
  --output-directory PATH  Evidence output directory (required)
  --timeout-seconds N     Timeout for each readiness/ingestion check (default: 180)
  -h, --help              Show this help
EOF
}

while (($#)); do
  case $1 in
    --output-directory|--timeout-seconds)
      fitpilot_require_option_value "$1" "${2-}"
      case $1 in
        --output-directory) output_directory=$2 ;;
        --timeout-seconds) timeout_seconds=$2 ;;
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
fitpilot_require_positive_integer --timeout-seconds "$timeout_seconds"
fitpilot_require_command curl
fitpilot_require_command jq
fitpilot_require_command docker
mkdir -p "$output_directory"

check_names=()
declare -A check_values=()
last_probe_error=

record_check() {
  local name=$1 value=$2
  if [[ ! -v check_values[$name] ]]; then
    check_names+=("$name")
  fi
  check_values[$name]=$value
}

# Probes return success for a passing condition and print any transport error.
wait_for() {
  local name=$1
  shift
  local deadline=$((SECONDS + timeout_seconds)) output status
  last_probe_error='probe returned false'
  while :; do
    if output=$("$@" 2>&1); then
      record_check "$name" PASS
      return 0
    else
      status=$?
      [[ -n $output ]] && last_probe_error=$output
      ((status == 1)) || last_probe_error=${output:-probe exited with status $status}
    fi
    if ((SECONDS >= deadline)); then
      record_check "$name" "FAIL: $last_probe_error"
      fitpilot_die "observability check '$name' did not pass within $timeout_seconds seconds"
    fi
    sleep 5
  done
}

http_ready() {
  curl --silent --show-error --fail --max-time 5 "$1" >/dev/null
}

grafana_ready() {
  local response
  response=$(curl --silent --show-error --fail --max-time 5 http://127.0.0.1:3000/api/health) || return
  jq -e '.database == "ok"' >/dev/null <<<"$response"
}

prometheus_up() {
  [[ $(fitpilot_prometheus_value 'up{job="fitpilot"}') == 1 ]]
}

firing_prometheus_alert() {
  local response
  response=$(curl --silent --show-error --fail --max-time 5 http://127.0.0.1:9090/api/v1/alerts) || return
  jq -e --arg name "$1" '[.data.alerts[]? | select(.labels.alertname == $name and .state == "firing")] | length > 0' \
    >/dev/null <<<"$response"
}

target_down_resolved() {
  local response
  response=$(curl --silent --show-error --fail --max-time 5 http://127.0.0.1:9090/api/v1/alerts) || return
  jq -e '[.data.alerts[]? | select(.labels.alertname == "FitPilotTargetDown" and .state == "firing")] | length == 0' \
    >/dev/null <<<"$response"
}

alertmanager_received() {
  local response
  response=$(curl --silent --show-error --fail --max-time 5 http://127.0.0.1:9093/api/v2/alerts) || return
  jq -e '[.[]? | select(.labels.alertname == "FitPilotTargetDown" and .status.state == "active")] | length > 0' \
    >/dev/null <<<"$response"
}

loki_ingested() {
  local response
  response=$(curl --silent --show-error --fail --max-time 5 --get \
    --data-urlencode 'query={job="fitpilot"}' --data-urlencode 'limit=20' \
    http://127.0.0.1:3100/loki/api/v1/query_range) || return
  jq -e '.data.result | length > 0' >/dev/null <<<"$response"
}

tempo_ingested() {
  local response
  response=$(curl --silent --show-error --fail --max-time 10 'http://127.0.0.1:3200/api/search?limit=20') || return
  jq -e '.traces | length > 0' >/dev/null <<<"$response"
}

run_checks() {
  local attempt
  wait_for prometheus-ready http_ready http://127.0.0.1:9090/-/ready || return
  wait_for grafana-ready grafana_ready || return
  wait_for loki-ready http_ready http://127.0.0.1:3100/ready || return
  wait_for tempo-ready http_ready http://127.0.0.1:3200/ready || return
  wait_for alertmanager-ready http_ready http://127.0.0.1:9093/-/ready || return
  wait_for prometheus-scrape prometheus_up || return

  for ((attempt = 0; attempt < 5; attempt++)); do
    curl --silent --show-error --fail --max-time 10 \
      http://127.0.0.1:8080/api/v1/exercises/1 >/dev/null || return
  done
  wait_for loki-log-ingestion loki_ingested || return
  wait_for tempo-trace-ingestion tempo_ingested || return

  docker compose stop app >/dev/null || fitpilot_die "failed to stop app for alert validation" || return
  wait_for prometheus-target-down-alert firing_prometheus_alert FitPilotTargetDown || return
  wait_for alertmanager-received-alert alertmanager_received
}

write_checks() {
  local checks='{}' name
  for name in "${check_names[@]}"; do
    checks=$(jq --arg name "$name" --arg value "${check_values[$name]}" \
      '. + {($name):$value}' <<<"$checks")
  done
  jq -n --arg completedAt "$(fitpilot_timestamp)" --argjson checks "$checks" \
    '{completedAt:$completedAt,checks:$checks}' \
    >"$output_directory/observability-validation.json"
}

main_status=0
run_checks || main_status=$?
recovery_status=0
if docker compose start app >/dev/null; then
  wait_for app-recovered prometheus_up || recovery_status=$?
  wait_for target-down-alert-resolved target_down_resolved || recovery_status=$?
else
  record_check app-recovered 'FAIL: docker compose start app failed'
  recovery_status=1
fi
report_status=0
write_checks || report_status=$?

((main_status == 0)) || exit "$main_status"
((recovery_status == 0)) || exit "$recovery_status"
exit "$report_status"
