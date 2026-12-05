#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: run-workout-write-load.sh [--run-id ID] [OPTIONS]

Run the isolated workout service-level write-load benchmark.

Options:
  --run-id ID            Letters, digits and hyphens, 3-80 characters
                         (default: UTC yyyyMMdd-HHmmss)
  --concurrency N        Positive concurrent worker count (default: 32)
  --multi-users N        Positive distinct user count (default: 24)
  --multi-requests N     Positive multi-user request count (default: 384)
  --same-requests N      Positive same-user request count (default: 192)
  --offline-unique N     Positive unique offline request count (default: 96)
  --offline-replays N    Positive offline replay count (default: 2)
  -h, --help             Show this help
EOF
}

run_id=$(fitpilot_run_id)
concurrency=32
multi_users=24
multi_requests=384
same_requests=192
offline_unique=96
offline_replays=2
while (($#)); do
  case $1 in
    --run-id)
      fitpilot_require_option_value "$1" "${2-}"
      run_id=$2
      shift 2
      ;;
    --concurrency|--multi-users|--multi-requests|--same-requests|--offline-unique|--offline-replays)
      fitpilot_require_option_value "$1" "${2-}"
      fitpilot_require_positive_integer "$1" "$2"
      case $1 in
        --concurrency) concurrency=$2 ;;
        --multi-users) multi_users=$2 ;;
        --multi-requests) multi_requests=$2 ;;
        --same-requests) same_requests=$2 ;;
        --offline-unique) offline_unique=$2 ;;
        --offline-replays) offline_replays=$2 ;;
      esac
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

output=$repo/target/workout-write-load/$run_id
fitpilot_create_evidence_directory "$output"
export FITPILOT_LOAD_OUTPUT=$output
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

files_sha256=$(python3 -I - "$repo" <<'PY'
import hashlib
import json
import pathlib
import sys

repo = pathlib.Path(sys.argv[1])
files = [p for root in (repo / "src/main", repo / "src/test")
         for p in root.rglob("*") if p.is_file()]
files += [repo / "pom.xml", repo / "scripts/performance/run-workout-write-load.sh"]
result = {}
for path in sorted(files, key=lambda p: p.relative_to(repo).as_posix()):
    digest = hashlib.sha256()
    with path.open("rb") as stream:
        for block in iter(lambda: stream.read(1024 * 1024), b""):
            digest.update(block)
    result[path.relative_to(repo).as_posix()] = digest.hexdigest().upper()
print(json.dumps(result, separators=(",", ":")))
PY
)
mapfile -t java_version < <(java -version 2>&1)
mapfile -t worktree_status < <(git status --short)
jq -n --arg runId "$run_id" --arg startedAt "$(fitpilot_timestamp)" \
  --arg baseCommit "$(git rev-parse HEAD)" --arg os "$(uname -srvmo)" \
  --argjson logicalProcessors "$(getconf _NPROCESSORS_ONLN)" \
  --arg worktreeStatus "$(printf '%s\n' "${worktree_status[@]}")" \
  --arg java "$(printf '%s\n' "${java_version[@]}")" \
  --arg maven "$(mvn -version 2>&1 | { IFS= read -r line || true; printf '%s' "$line"; })" \
  --arg docker "$(docker info --format '{{.ServerVersion}}')" \
  --argjson filesSha256 "$files_sha256" --argjson concurrency "$concurrency" \
  --argjson multiUsers "$multi_users" --argjson multiRequests "$multi_requests" \
  --argjson sameRequests "$same_requests" --argjson offlineUnique "$offline_unique" \
  --argjson offlineReplays "$offline_replays" \
  '{runId: $runId, startedAt: $startedAt, baseCommit: $baseCommit,
    worktreeStatus: ($worktreeStatus | split("\n") | map(select(length > 0))),
    java: ($java | split("\n")), maven: $maven, docker: $docker, os: $os,
    logicalProcessors: $logicalProcessors, filesSha256: $filesSha256,
    settings: {concurrency: $concurrency, multiUsers: $multiUsers,
      multiRequests: $multiRequests, sameRequests: $sameRequests,
      offlineUnique: $offlineUnique, offlineReplays: $offlineReplays,
      hikariMaximumPoolSize: 16, samplingIntervalMs: 50},
    scope: "Isolated PostgreSQL/Redis Testcontainers; service-level writes; Events relay disabled; not production capacity",
    status: "RUNNING"}' >"$output/manifest.json"
chmod 600 "$output/manifest.json"

mvn test-compile failsafe:integration-test failsafe:verify \
  -Dit.test=WorkoutWriteLoadBenchmark \
  "-Dfitpilot.load.concurrency=$concurrency" \
  "-Dfitpilot.load.multi-users=$multi_users" \
  "-Dfitpilot.load.multi-requests=$multi_requests" \
  "-Dfitpilot.load.same-requests=$same_requests" \
  "-Dfitpilot.load.offline-unique=$offline_unique" \
  "-Dfitpilot.load.offline-replays=$offline_replays" \
  >"$output/experiment.log" 2>&1
[[ -f $output/results.json ]] || fitpilot_die "Missing results evidence: $output/results.json"
fitpilot_manifest_status "$output/manifest.json" PASS
printf 'WRITE_LOAD=PASS EVIDENCE=%s\n' "$output"
