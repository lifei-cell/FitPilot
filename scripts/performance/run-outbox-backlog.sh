#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: run-outbox-backlog.sh [--run-id ID] [--batch-size N]

Run the isolated outbox backlog benchmark.

Options:
  --run-id ID     Letters, digits and hyphens, 3-80 characters
                  (default: UTC yyyyMMdd-HHmmss)
  --batch-size N  Positive relay batch size (default: 100)
  -h, --help      Show this help
EOF
}

run_id=$(fitpilot_run_id)
batch_size=100
while (($#)); do
  case $1 in
    --run-id)
      fitpilot_require_option_value "$1" "${2-}"
      run_id=$2
      shift 2
      ;;
    --batch-size)
      fitpilot_require_option_value "$1" "${2-}"
      fitpilot_require_positive_integer "$1" "$2"
      batch_size=$2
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
fitpilot_require_run_id "$run_id"
fitpilot_require_command git
fitpilot_require_command java
fitpilot_require_command docker
fitpilot_require_command mvn
fitpilot_require_command jq
fitpilot_require_command python3

output=$repo/target/outbox-backlog/$run_id
fitpilot_create_evidence_directory "$output"
export FITPILOT_OUTBOX_OUTPUT=$output
finalize() {
  local status=$?
  trap - EXIT INT TERM
  if ((status != 0)) && [[ -f $output/manifest.json ]] &&
      [[ $(jq -r '.status' "$output/manifest.json" 2>/dev/null) == RUNNING ]]; then
    if ! fitpilot_manifest_status "$output/manifest.json" FAILED \
        "command exited with status $status; inspect $output/experiment.log"; then
      printf 'WARNING: could not finalize manifest: %s\n' "$output/manifest.json" >&2
    fi
  fi
  exit "$status"
}
trap finalize EXIT
trap 'exit 130' INT
trap 'exit 143' TERM
cd "$repo"

files_sha256=$(fitpilot_hash_files \
  pom.xml \
  src/main/resources/application.yml \
  src/main/java/com/fitpilot/infrastructure/events/OutboxRelay.java \
  src/main/java/com/fitpilot/infrastructure/events/OutboxRepository.java \
  src/main/java/com/fitpilot/infrastructure/events/EventProperties.java \
  src/test/java/com/fitpilot/infrastructure/events/OutboxBacklogBenchmark.java \
  scripts/performance/run-outbox-backlog.sh)
mapfile -t java_version < <(java -version 2>&1)
mapfile -t worktree_status < <(git status --short)
jq -n --arg runId "$run_id" --arg startedAt "$(fitpilot_timestamp)" \
  --arg baseCommit "$(git rev-parse HEAD)" --argjson batchSize "$batch_size" \
  --arg worktreeStatus "$(printf '%s\n' "${worktree_status[@]}")" \
  --arg java "$(printf '%s\n' "${java_version[@]}")" \
  --arg docker "$(docker info --format '{{.ServerVersion}}')" \
  --argjson filesSha256 "$files_sha256" \
  '{runId: $runId, startedAt: $startedAt, baseCommit: $baseCommit,
    worktreeStatus: ($worktreeStatus | split("\n") | map(select(length > 0))),
    batchSize: $batchSize, java: ($java | split("\n")), docker: $docker,
    filesSha256: $filesSha256, status: "RUNNING"}' >"$output/manifest.json"
chmod 600 "$output/manifest.json"

mvn test-compile failsafe:integration-test failsafe:verify \
  -Dit.test=OutboxBacklogBenchmark "-Dfitpilot.backlog.batch-size=$batch_size" \
  >"$output/experiment.log" 2>&1
[[ -f $output/results.json ]] || fitpilot_die "Missing results.json"
fitpilot_manifest_status "$output/manifest.json" PASS
printf 'OUTBOX_BACKLOG=PASS EVIDENCE=%s\n' "$output"
