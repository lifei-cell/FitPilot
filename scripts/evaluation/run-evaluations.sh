#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: run-evaluations.sh --operations-token TOKEN [OPTIONS]

Run agent and RAG evaluations and enforce their quality gates.

Options:
  --base-url URL            Application base URL (default: http://localhost:8080)
  --operations-token TOKEN  Required operations API token
  --agent-mode MODE         RULE_WORKFLOW or ACTIVE_MODEL (default: RULE_WORKFLOW)
  --report-directory PATH   Report directory (default: evaluation-reports)
  --timeout-seconds N       Positive timeout for each run (default: 300)
  -h, --help                Show this help
EOF
}

base_url=http://localhost:8080
operations_token=
agent_mode=RULE_WORKFLOW
report_directory=$repo/evaluation-reports
timeout_seconds=300
while (($#)); do
  case $1 in
    --base-url)
      fitpilot_require_option_value "$1" "${2-}"
      base_url=$2
      shift 2
      ;;
    --operations-token)
      fitpilot_require_option_value "$1" "${2-}"
      operations_token=$2
      shift 2
      ;;
    --agent-mode)
      fitpilot_require_option_value "$1" "${2-}"
      agent_mode=$2
      shift 2
      ;;
    --report-directory)
      fitpilot_require_option_value "$1" "${2-}"
      report_directory=$2
      shift 2
      ;;
    --timeout-seconds)
      fitpilot_require_option_value "$1" "${2-}"
      fitpilot_require_positive_integer "$1" "$2"
      timeout_seconds=$2
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fitpilot_die "unknown option: $1"
      ;;
  esac
done

[[ -n $operations_token ]] || fitpilot_die "--operations-token is required"
[[ $agent_mode == RULE_WORKFLOW || $agent_mode == ACTIVE_MODEL ]] || \
  fitpilot_die "--agent-mode must be RULE_WORKFLOW or ACTIVE_MODEL"
fitpilot_require_command curl
fitpilot_require_command jq

invoke_operations() {
  fitpilot_http_json "$1" "$base_url$2" "${3-}" "$operations_token" 'X-Operations-Token:'
}

wait_run() {
  local run_id=$1 deadline=$((SECONDS + timeout_seconds)) run status
  while :; do
    run=$(invoke_operations GET "/api/v1/operations/evaluations/runs/$run_id" | jq -e '.data') || return
    status=$(jq -r '.status' <<<"$run")
    if [[ $status == SUCCEEDED ]]; then
      printf '%s\n' "$run"
      return 0
    fi
    if [[ $status == FAILED ]]; then
      fitpilot_die "Evaluation $run_id failed: $(jq -r '.errorMessage' <<<"$run")"
    fi
    if ((SECONDS >= deadline)); then
      fitpilot_die "Evaluation $run_id timed out"
    fi
    sleep 2
  done
}

mkdir -p "$report_directory"
agent_started=$(invoke_operations POST /api/v1/operations/evaluations/agent/runs \
  "$(jq -cn --arg mode "$agent_mode" '{mode: $mode}')")
rag_started=$(invoke_operations POST /api/v1/operations/evaluations/rag/runs)
agent=$(wait_run "$(jq -r '.data.runId' <<<"$agent_started")")
rag=$(wait_run "$(jq -r '.data.runId' <<<"$rag_started")")

jq -e '.metrics.toolSelectionAccuracy >= 0.95 and
       .metrics.taskSuccessRate >= 0.95 and
       .metrics.constraintViolationRate == 0' >/dev/null <<<"$agent" || \
  fitpilot_die "Agent evaluation gate failed"
jq -e '.metrics.recallAt5 >= 0.85 and
       .metrics.mrr >= 0.75 and
       .metrics.citationValidity == 1' >/dev/null <<<"$rag" || \
  fitpilot_die "RAG evaluation gate failed"

printf '%s\n' "$agent" | jq . >"$report_directory/agent-evaluation.json"
printf '%s\n' "$rag" | jq . >"$report_directory/rag-evaluation.json"
printf 'Agent and RAG evaluation gates passed.\n'
