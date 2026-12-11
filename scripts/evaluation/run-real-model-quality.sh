#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: run-real-model-quality.sh --operations-token TOKEN [OPTIONS]

Run ACTIVE_MODEL evaluations against a configured external provider.

Options:
  --base-url URL            Application base URL (default: http://localhost:8080)
  --operations-token TOKEN  Operations token (default: OPERATIONS_TOKEN from env file)
  --env-file PATH           Environment file (default: .env, relative to repository root)
  --report-directory PATH   Evidence directory (default: evaluation-reports/real-model)
  --timeout-seconds N       Positive timeout for each evaluation (default: 300)
  -h, --help                Show this help
EOF
}

base_url=http://localhost:8080
operations_token=
env_file=.env
report_directory=$repo/evaluation-reports/real-model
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
    --env-file)
      fitpilot_require_option_value "$1" "${2-}"
      env_file=$2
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

fitpilot_require_command git
fitpilot_require_command jq
[[ $env_file == /* ]] || env_file=$repo/$env_file

setting() {
  local key=$1 value
  value=$(fitpilot_env_value "$env_file" "$key" | tail -n 1)
  if [[ -n $value ]]; then
    printf '%s\n' "$value"
  else
    printf '%s\n' "${!key-}"
  fi
}

[[ -n $operations_token ]] || operations_token=$(fitpilot_env_value "$env_file" OPERATIONS_TOKEN | tail -n 1)
mkdir -p "$report_directory"
manifest_path=$report_directory/manifest.json
required=(LLM_ENABLED LLM_PRIMARY_URL LLM_PRIMARY_API_KEY LLM_PRIMARY_SMALL_MODEL)
missing=()
for key in "${required[@]}"; do
  [[ -n $(setting "$key") ]] || missing+=("$key")
done
enabled=$(setting LLM_ENABLED)
primary_configured=true
for key in LLM_PRIMARY_URL LLM_PRIMARY_API_KEY LLM_PRIMARY_SMALL_MODEL; do
  if [[ " ${missing[*]} " == *" $key "* ]]; then
    primary_configured=false
  fi
done
[[ $enabled == true ]] && llm_enabled=true || llm_enabled=false
jq -n \
  --arg startedAt "$(fitpilot_timestamp)" \
  --arg baseCommit "$(git -C "$repo" rev-parse HEAD)" \
  --argjson llmEnabled "$llm_enabled" \
  --argjson primaryConfigured "$primary_configured" \
  '{startedAt: $startedAt, baseCommit: $baseCommit,
    provider: "external OpenAI-compatible endpoint", mode: "ACTIVE_MODEL",
    dataset: "agent-v1 + rag-v1.2", promptVersion: "reported by application",
    llmEnabled: $llmEnabled, primaryConfigured: $primaryConfigured,
    secretsRecorded: false, status: "RUNNING"}' >"$manifest_path"
chmod 600 "$manifest_path"

finish_manifest() {
  local status=$?
  trap - EXIT
  if ((status != 0)) && [[ -f $manifest_path ]] &&
      [[ $(jq -r '.status' "$manifest_path") == RUNNING ]]; then
    if ! fitpilot_manifest_status "$manifest_path" FAILED \
        "command exited with status $status; see $manifest_path"; then
      printf 'WARNING: could not finalize manifest: %s\n' "$manifest_path" >&2
    fi
  fi
  exit "$status"
}
trap finish_manifest EXIT

prerequisites=("${missing[@]}")
[[ $enabled == true ]] || prerequisites+=(LLM_ENABLED=true)
[[ -n $operations_token ]] || prerequisites+=(OPERATIONS_TOKEN)
if ((${#prerequisites[@]})); then
  temporary=$(mktemp "$manifest_path.XXXXXX")
  jq --argjson missingPrerequisites "$(printf '%s\n' "${prerequisites[@]}" | jq -R . | jq -s .)" \
    --arg finishedAt "$(fitpilot_timestamp)" \
    '.status = "BLOCKED_EXTERNAL_PROVIDER" | .missingPrerequisites = $missingPrerequisites |
     .finishedAt = $finishedAt' "$manifest_path" >"$temporary"
  chmod 600 "$temporary"
  mv "$temporary" "$manifest_path"
  fitpilot_die "real-model preflight blocked; see $manifest_path"
fi

bash "$script_dir/run-evaluations.sh" --base-url "$base_url" \
  --operations-token "$operations_token" --agent-mode ACTIVE_MODEL \
  --report-directory "$report_directory" --timeout-seconds "$timeout_seconds"
agent=$(jq -e . "$report_directory/agent-evaluation.json")
model=$(jq -r '.model // empty' <<<"$agent")
[[ -n $model && $model != RULE_WORKFLOW ]] || \
  fitpilot_die "ACTIVE_MODEL run fell back to RULE_WORKFLOW; no real provider quality evidence was produced"
temporary=$(mktemp "$manifest_path.XXXXXX")
jq --arg model "$model" --argjson agentMetrics "$(jq -e '.metrics' <<<"$agent")" \
  '.model = $model | .agentMetrics = $agentMetrics' "$manifest_path" >"$temporary"
chmod 600 "$temporary"
mv "$temporary" "$manifest_path"
fitpilot_manifest_status "$manifest_path" PASS
printf 'REAL_MODEL_QUALITY=PASS EVIDENCE=%s\n' "$report_directory"
