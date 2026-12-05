#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/.." && pwd)
# shellcheck source=../scripts/lib/common.sh
source "$repo/scripts/lib/common.sh"

scenario=all
base_url=http://127.0.0.1:8080
duration=30m
rate=50
start_rate=20
peak_rate=200
run_id=$(fitpilot_run_id)

usage() {
  cat <<'EOF'
Usage: run-v5.sh [OPTIONS]

Run the V5 mixed and burst k6 scenarios with token-free JSON summaries.

Options:
  --scenario SCENARIO  mixed, burst or all (default: all)
  --base-url URL      FitPilot base URL (default: http://127.0.0.1:8080)
  --duration DURATION Mixed scenario duration (default: 30m)
  --rate N            Mixed target rate (default: 50)
  --start-rate N      Burst starting rate (default: 20)
  --peak-rate N       Burst peak rate (default: 200)
  --run-id ID         Report run ID (default: UTC timestamp)
  -h, --help          Show this help
EOF
}

while (($#)); do
  case $1 in
    --scenario|--base-url|--duration|--rate|--start-rate|--peak-rate|--run-id)
      fitpilot_require_option_value "$1" "${2-}"
      case $1 in
        --scenario) scenario=$2 ;;
        --base-url) base_url=$2 ;;
        --duration) duration=$2 ;;
        --rate) rate=$2 ;;
        --start-rate) start_rate=$2 ;;
        --peak-rate) peak_rate=$2 ;;
        --run-id) run_id=$2 ;;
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

case $scenario in mixed|burst|all) ;; *) fitpilot_die '--scenario must be mixed, burst or all' ;; esac
fitpilot_require_positive_integer --rate "$rate"
fitpilot_require_positive_integer --start-rate "$start_rate"
fitpilot_require_positive_integer --peak-rate "$peak_rate"
fitpilot_require_run_id "$run_id"
fitpilot_require_command docker
fitpilot_require_command jq

report_directory=$script_dir/reports/v5-$run_id
mkdir -p "$report_directory"

remove_report_secrets() {
  local path=$1 temporary
  [[ -f $path ]] || return 0
  temporary=$(mktemp "$path.XXXXXX")
  if jq 'del(.setup_data)' "$path" >"$temporary"; then
    chmod --reference="$path" "$temporary"
    mv "$temporary" "$path"
  else
    local status=$?
    rm -f "$temporary"
    return "$status"
  fi
}

invoke_k6() {
  local script=$1 report=$2
  shift 2
  local arguments=(run --rm --network host -e "BASE_URL=$base_url")
  local item
  for item in "$@"; do
    arguments+=(-e "$item")
  done
  arguments+=(-v "$script_dir:/work" grafana/k6:0.57.0 run --quiet
    --summary-export "/work/reports/v5-$run_id/$report" "/work/$script")
  local log_path=$report_directory/${report%.json}.log
  local exit_code
  set +e
  docker "${arguments[@]}" 2>&1 | tee "$log_path"
  exit_code=${PIPESTATUS[0]}
  set -e
  local report_path=$report_directory/$report
  local sanitize_error=
  if [[ -f $report_path ]]; then
    remove_report_secrets "$report_path" || sanitize_error="failed to remove setup_data from $report"
  fi
  if ((exit_code != 0)); then
    printf -v failure 'k6 scenario %s failed its acceptance thresholds' "$script"
    [[ -z $sanitize_error ]] || failure="$failure; $sanitize_error"
    failures+=("$failure")
  elif [[ -n $sanitize_error ]]; then
    failures+=("$sanitize_error")
  fi
}

failures=()
failure=
if [[ $scenario == mixed || $scenario == all ]]; then
  invoke_k6 v5-mixed.js v5-mixed.json "DURATION=$duration" "RATE=$rate"
fi
if [[ $scenario == burst || $scenario == all ]]; then
  invoke_k6 v5-burst.js v5-burst.json "START_RATE=$start_rate" "PEAK_RATE=$peak_rate"
fi

printf 'K6_REPORT_DIRECTORY=%s\n' "$report_directory"
if ((${#failures[@]})); then
  failure_summary=$(printf '%s; ' "${failures[@]}")
  fitpilot_die "${failure_summary%; }"
fi
