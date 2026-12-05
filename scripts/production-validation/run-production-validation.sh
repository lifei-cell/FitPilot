#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

duration=30m
rate=50
start_rate=20
peak_rate=200
skip_maven=false
skip_load=false

usage() {
  cat <<'EOF'
Usage: run-production-validation.sh [OPTIONS]

Run Maven, Compose observability and k6 production-validation checks.

Options:
  --duration DURATION   Mixed k6 scenario duration (default: 30m)
  --rate N             Mixed target rate (default: 50)
  --start-rate N       Burst starting rate (default: 20)
  --peak-rate N        Burst peak rate (default: 200)
  --skip-maven         Skip mvn clean verify
  --skip-load          Skip k6 and the runtime collector
  -h, --help           Show this help
EOF
}

while (($#)); do
  case $1 in
    --duration|--rate|--start-rate|--peak-rate)
      fitpilot_require_option_value "$1" "${2-}"
      case $1 in
        --duration) duration=$2 ;;
        --rate) rate=$2 ;;
        --start-rate) start_rate=$2 ;;
        --peak-rate) peak_rate=$2 ;;
      esac
      shift 2
      ;;
    --skip-maven)
      skip_maven=true
      shift
      ;;
    --skip-load)
      skip_load=true
      shift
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

fitpilot_require_positive_integer --rate "$rate"
fitpilot_require_positive_integer --start-rate "$start_rate"
fitpilot_require_positive_integer --peak-rate "$peak_rate"
fitpilot_require_command docker
fitpilot_require_command jq
$skip_maven || fitpilot_require_command mvn

run_id=$(fitpilot_run_id)
evidence_directory=$repo/load-test/reports/v5-$run_id
report_path=$repo/docs/release/p0-production-validation.md
started_at=$(fitpilot_timestamp)
verify_status=SKIPPED
load_status=SKIPPED
collector_pid=
compose_started=false
pipeline_error=

new_secret() {
  fitpilot_uuid
}

if [[ -z ${DB_PASSWORD:-} ]]; then
  value=$(new_secret)
  export DB_PASSWORD=P0-${value//-/}
fi
if [[ -z ${JWT_SECRET:-} ]]; then
  value=$(new_secret)
  export JWT_SECRET=P0-jwt-${value//-/}
fi
if [[ -z ${OPERATIONS_TOKEN:-} ]]; then
  value=$(new_secret)
  export OPERATIONS_TOKEN=P0-ops-${value//-/}
fi
if [[ -z ${GRAFANA_ADMIN_PASSWORD:-} ]]; then
  value=$(new_secret)
  export GRAFANA_ADMIN_PASSWORD=P0-grafana-${value//-/}
fi
export COMPOSE_PROJECT_NAME=fitpilot-p0-${run_id,,}
mkdir -p "$evidence_directory"
cd "$repo"

trap 'stop_collector' EXIT INT TERM

stop_collector() {
  local pid=${collector_pid:-}
  [[ -n $pid ]] || return 0
  collector_pid=
  kill "$pid" 2>/dev/null || true
  # Reap even when the collector already exited; never replace the pipeline error.
  wait "$pid" 2>/dev/null || true
}

run_pipeline() {
  if ! $skip_maven; then
    mvn clean verify || { pipeline_error='mvn clean verify failed'; return 1; }
    verify_status=PASS
  fi

  export OTEL_TRACING_EXPORT_ENABLED=true
  export TRACING_SAMPLING_PROBABILITY=1.0
  docker compose --profile observability up -d --build --wait || {
    pipeline_error='production Compose baseline failed to start'
    return 1
  }
  compose_started=true

  "$script_dir/test-observability.sh" --output-directory "$evidence_directory" || {
    pipeline_error='observability validation failed'
    return 1
  }

  if ! $skip_load; then
    "$script_dir/collect-runtime-evidence.sh" \
      --output-directory "$evidence_directory" \
      --operations-token "$OPERATIONS_TOKEN" --interval-seconds 10 \
      >"$evidence_directory/collector.log" 2>&1 &
    collector_pid=$!

    if "$repo/load-test/run-v5.sh" --scenario all --duration "$duration" \
      --rate "$rate" --start-rate "$start_rate" --peak-rate "$peak_rate" --run-id "$run_id"; then
      load_status=PASS
    else
      load_status='FAIL: k6 validation failed'
    fi
    stop_collector
  fi

  docker compose logs --no-color app >"$evidence_directory/app.log" || {
    pipeline_error='failed to collect app logs'
    return 1
  }
}

pipeline_status=0
run_pipeline || pipeline_status=$?
stop_collector
if ((pipeline_status != 0)); then
  printf '%s\n' "${pipeline_error:-production validation failed with exit code $pipeline_status}" \
    >"$evidence_directory/pipeline-error.txt"
fi
if $compose_started; then
  if ! docker compose --profile observability down --volumes --remove-orphans; then
    ((pipeline_status != 0)) || pipeline_status=1
    [[ -n $pipeline_error ]] || pipeline_error='failed to stop production Compose baseline'
  fi
fi
completed_at=$(fitpilot_timestamp)
if ! "$script_dir/new-validation-report.sh" --run-id "$run_id" \
  --evidence-directory "$evidence_directory" --output-path "$report_path" \
  --verify-status "$verify_status" --load-status "$load_status" \
  --started-at "$started_at" --completed-at "$completed_at"; then
  ((pipeline_status != 0)) || pipeline_status=1
  [[ -n $pipeline_error ]] || pipeline_error='failed to generate validation report'
fi

((pipeline_status == 0)) || fitpilot_die "$pipeline_error"
if [[ $verify_status != PASS || $load_status != PASS ]]; then
  fitpilot_die "P0 production validation did not pass: verify=$verify_status load=$load_status"
fi
printf 'P0_REPORT=%s\n' "$report_path"
printf 'P0_EVIDENCE=%s\n' "$evidence_directory"
