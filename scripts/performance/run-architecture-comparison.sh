#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: run-architecture-comparison.sh [--run-id ID]

Run isolated architecture mechanism comparisons and preserve their evidence.

Options:
  --run-id ID   Letters, digits and hyphens, 3-80 characters
                (default: UTC yyyyMMdd-HHmmss)
  -h, --help    Show this help
EOF
}

run_id=$(fitpilot_run_id)
while (($#)); do
  case $1 in
    --run-id)
      fitpilot_require_option_value "$1" "${2-}"
      run_id=$2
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

output=$repo/target/architecture-comparison/$run_id
fitpilot_create_evidence_directory "$output"
export FITPILOT_COMPARISON_OUTPUT=$output
finalize() {
  local status=$?
  trap - EXIT INT TERM
  if ((status != 0)) && [[ -f $output/manifest.json ]] &&
      [[ $(jq -r '.status' "$output/manifest.json" 2>/dev/null) == RUNNING ]]; then
    if ! fitpilot_manifest_status "$output/manifest.json" FAILED; then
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
files += [repo / "pom.xml", repo / "scripts/performance/run-architecture-comparison.sh"]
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
  --arg docker "$(docker info --format '{{.ServerVersion}}')" \
  --argjson filesSha256 "$files_sha256" \
  '{runId: $runId, startedAt: $startedAt, baseCommit: $baseCommit,
    worktreeStatus: ($worktreeStatus | split("\n") | map(select(length > 0))),
    java: ($java | split("\n")), docker: $docker, os: $os,
    logicalProcessors: $logicalProcessors, filesSha256: $filesSha256,
    scope: "Isolated Testcontainers; sequential mechanism comparisons; no external AI provider; not production capacity",
    status: "RUNNING"}' >"$output/manifest.json"
chmod 600 "$output/manifest.json"

mvn test-compile failsafe:integration-test failsafe:verify \
  -Dit.test=ArchitectureComparison >"$output/experiment.log" 2>&1
for name in cache events retrieval containers; do
  [[ -f $output/$name.json ]] || fitpilot_die "Missing $name evidence"
done
fitpilot_manifest_status "$output/manifest.json" PASS
printf 'COMPARISON=PASS EVIDENCE=%s\n' "$output"
