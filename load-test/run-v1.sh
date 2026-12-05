#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/.." && pwd)
# shellcheck source=../scripts/lib/common.sh
source "$repo/scripts/lib/common.sh"

base_url=http://127.0.0.1:8080
duration=15s

usage() {
  cat <<'EOF'
Usage: run-v1.sh [OPTIONS]

Run the V1 hot-read k6 scenarios at 100, 500 and 1000 QPS.

Options:
  --base-url URL       FitPilot base URL (default: http://127.0.0.1:8080)
  --duration DURATION  Duration of each rate (default: 15s)
  -h, --help           Show this help
EOF
}

while (($#)); do
  case $1 in
    --base-url|--duration)
      fitpilot_require_option_value "$1" "${2-}"
      case $1 in
        --base-url) base_url=$2 ;;
        --duration) duration=$2 ;;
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

fitpilot_require_command docker
report_directory=$script_dir/reports
mkdir -p "$report_directory"

for rate in 100 500 1000; do
  set +e
  docker run --rm --network host \
    -e "BASE_URL=$base_url" \
    -e "RATE=$rate" \
    -e "DURATION=$duration" \
    -v "$script_dir:/work" \
    grafana/k6:0.57.0 run \
    --summary-export "/work/reports/v1-$rate-qps.json" \
    /work/v1-hot-read.js 2>&1 | tee "$report_directory/v1-$rate-qps.log"
  exit_code=${PIPESTATUS[0]}
  set -e
  ((exit_code == 0)) || fitpilot_die "k6 validation failed at $rate QPS"
done
