#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: run-real-retrieval.sh [--run-id ID]

Run the pinned ONNX real-embedding retrieval benchmark.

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
fitpilot_require_command python3
fitpilot_require_command docker
fitpilot_require_command mvn
fitpilot_require_command curl
fitpilot_require_command jq
fitpilot_require_command sha256sum

output=$repo/target/real-retrieval/$run_id
fitpilot_create_evidence_directory "$output"
model_dir=$repo/target/models/paraphrase-multilingual-MiniLM-L12-v2
model=$model_dir/onnx/model_quint8_avx2.onnx
tokenizer=$model_dir/tokenizer.json
holdout=$repo/src/test/resources/retrieval/holdout-v1.json
expected_model=98A01D88B7DE996CDEA58C32CA71208C09968D143798814B2EA09D3439DC334F
expected_holdout=EDDC5922F71DF776E8474BB7EB01AF3762CF627CCCEADAC1EA15546BB527DE91
if [[ ! -f $model || ! -f $tokenizer ]]; then
  fitpilot_die "Pinned model files are missing. See docs/performance/real-retrieval-protocol-2026-09-17.md."
fi
[[ $(fitpilot_sha256 "$model") == "$expected_model" ]] || fitpilot_die "ONNX model hash mismatch."
[[ $(fitpilot_sha256 "$holdout") == "$expected_holdout" ]] || fitpilot_die "Holdout hash mismatch."

server_pid=
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n $server_pid ]]; then
    if ! kill "$server_pid" 2>/dev/null; then
      :
    fi
    if ! wait "$server_pid" 2>/dev/null; then
      :
    fi
  fi
  if ((status != 0)) && [[ -f $output/manifest.json ]] &&
      [[ $(jq -r '.status' "$output/manifest.json" 2>/dev/null) == RUNNING ]]; then
    if ! fitpilot_manifest_status "$output/manifest.json" FAILED; then
      printf 'WARNING: could not finalize manifest: %s\n' "$output/manifest.json" >&2
    fi
  fi
  exit "$status"
}
trap cleanup EXIT
trap 'exit 130' INT
trap 'exit 143' TERM

cd "$repo"
port=$(python3 -I - <<'PY'
import socket
with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as listener:
    listener.bind(("127.0.0.1", 0))
    print(listener.getsockname()[1])
PY
)
code_files=(
  scripts/evaluation/prepare_model.py
  scripts/evaluation/local_embedding_server.py
  scripts/evaluation/summarize_retrieval.py
  scripts/evaluation/run-real-retrieval.sh
  src/test/java/com/fitpilot/evaluation/RealEmbeddingRetrievalBenchmark.java
)
code_hashes=$(fitpilot_hash_files "${code_files[@]}")
mapfile -t java_version < <(java -version 2>&1)
mapfile -t worktree_status < <(git status --short)
mapfile -t image_ids < <(
  for image in pgvector/pgvector:pg17 redis:7.4-alpine \
      docker.elastic.co/elasticsearch/elasticsearch:8.17.4; do
    docker image inspect "$image" --format '{{.Id}}'
  done
)
python_dependencies=$(python3 -I -c \
  "import importlib.metadata as m; print({x:m.version(x) for x in ['onnxruntime','tokenizers','numpy']})")
jq -n \
  --arg runId "$run_id" --arg startedAt "$(fitpilot_timestamp)" \
  --arg baseCommit "$(git rev-parse HEAD)" --arg os "$(uname -srvmo)" \
  --argjson logicalProcessors "$(getconf _NPROCESSORS_ONLN)" \
  --arg java "$(printf '%s\n' "${java_version[@]}")" \
  --arg worktreeStatus "$(printf '%s\n' "${worktree_status[@]}")" \
  --arg python "$(python3 --version)" \
  --arg docker "$(docker info --format '{{.ServerVersion}}')" \
  --arg modelSha256 "$expected_model" --arg tokenizerSha256 "$(fitpilot_sha256 "$tokenizer")" \
  --arg holdoutSha256 "$expected_holdout" --arg pythonDependencies "$python_dependencies" \
  --arg corpusSha256 "$(fitpilot_sha256 src/main/resources/eval/rag-corpus-v1.jsonl)" \
  --argjson codeSha256 "$code_hashes" \
  --arg pgvector "${image_ids[0]}" --arg redis "${image_ids[1]}" \
  --arg elasticsearch "${image_ids[2]}" \
  '{runId: $runId, startedAt: $startedAt, baseCommit: $baseCommit,
    worktreeStatus: ($worktreeStatus | split("\n") | map(select(length > 0))),
    os: $os, logicalProcessors: $logicalProcessors, java: ($java | split("\n")),
    python: $python, docker: $docker,
    modelRevision: "e8f8c211226b894fcb81acc59f3b34ba3efd5f42",
    modelSha256: $modelSha256, tokenizerSha256: $tokenizerSha256,
    holdoutSha256: $holdoutSha256, pythonDependencies: $pythonDependencies,
    corpusSha256: $corpusSha256, codeSha256: $codeSha256,
    "image:pgvector/pgvector:pg17": $pgvector,
    "image:redis:7.4-alpine": $redis,
    "image:docker.elastic.co/elasticsearch/elasticsearch:8.17.4": $elasticsearch,
    status: "RUNNING"}' >"$output/manifest.json"
chmod 600 "$output/manifest.json"

python3 scripts/evaluation/local_embedding_server.py --model-dir "$model_dir" --port "$port" \
  >"$output/model.stdout.log" 2>"$output/model.stderr.log" &
server_pid=$!
ready=false
for ((attempt = 0; attempt < 60; attempt++)); do
  kill -0 "$server_pid" 2>/dev/null || fitpilot_die "Embedding server exited during startup."
  if health=$(curl --silent --show-error --fail --max-time 1 \
      "http://127.0.0.1:$port/health" 2>/dev/null) &&
      [[ $(jq -r '.dimensions // empty' 2>/dev/null <<<"$health") == 384 ]]; then
    ready=true
    break
  fi
  sleep 0.5
done
[[ $ready == true ]] || fitpilot_die "Embedding server did not become ready."
before=$(curl --silent --show-error --fail --max-time 5 "http://127.0.0.1:$port/stats")

mvn test-compile failsafe:integration-test failsafe:verify \
  -Dit.test=RealEmbeddingRetrievalBenchmark \
  "-Dfitpilot.real-embedding.port=$port" \
  "-Dfitpilot.real-retrieval.output=$output/raw.json" \
  -DskipTests=false -DskipITs=false -Dmaven.test.skip=false >"$output/maven.log" 2>&1

after=$(curl --silent --show-error --fail --max-time 5 "http://127.0.0.1:$port/stats")
model_working_set_bytes=$(awk '/^VmRSS:/ {print $2 * 1024}' "/proc/$server_pid/status")
[[ $model_working_set_bytes =~ ^[0-9]+$ ]] || fitpilot_die "Could not read embedding server RSS from /proc/$server_pid/status"
jq -n --arg before "$before" --arg after "$after" \
  --argjson modelWorkingSetBytes "$model_working_set_bytes" \
  --argjson modelFileBytes "$(stat -c %s "$model")" \
  '($before | fromjson) as $b | ($after | fromjson) as $a |
   {requests: ($a.requests - $b.requests), tokens: ($a.tokens - $b.tokens),
    inferenceMs: (($a.inferenceMs - $b.inferenceMs) * 1000 | round / 1000),
    modelWorkingSetBytes: $modelWorkingSetBytes, modelFileBytes: $modelFileBytes}' \
  >"$output/model-stats.json"
python3 scripts/evaluation/summarize_retrieval.py "$output/raw.json" "$output/summary.json" \
  --holdout "$holdout" --tokenizer "$tokenizer"
fitpilot_manifest_status "$output/manifest.json" PASS
printf 'REAL_RETRIEVAL=PASS EVIDENCE=%s\n' "$output"
