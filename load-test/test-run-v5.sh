#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/.." && pwd)
temporary=$(mktemp -d)
original_path=$PATH
trap 'PATH=$original_path; rm -rf "$temporary"' EXIT

fitpilot_test_die() {
  printf 'FAIL: %s\n' "$*" >&2
  exit 1
}

assert_contains() {
  grep -Fq -- "$2" "$1" || fitpilot_test_die "$1 does not contain: $2"
}

mkdir -p "$temporary/bin"
cat >"$temporary/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%q ' "$@" >>"$STUB_DOCKER_ARGS"
printf '\n' >>"$STUB_DOCKER_ARGS"
printf 'mixed stdout\n'
printf 'mixed stderr\n' >&2
report=
while (($#)); do
  if [[ $1 == --summary-export ]]; then report=$2; shift 2; else shift; fi
done
report=${report#/work/}
cat >"${STUB_WORK:?}/$report" <<'JSON'
{"setup_data":{"tokens":["secret"]},"metrics":{"http_req_failed":{"passes":1}}}
JSON
if [[ $report == */v5-mixed.json ]]; then
  printf 'Request Failed\n'
  exit 1
fi
EOF
chmod +x "$temporary/bin/docker"
export STUB_DOCKER_ARGS=$temporary/docker-args
export STUB_WORK=$script_dir
: >"$STUB_DOCKER_ARGS"
run_id="stub-$RANDOM"
output=$temporary/output
set +e
PATH="$temporary/bin:$PATH" "$script_dir/run-v5.sh" --base-url http://example.invalid \
  --duration 2s --rate 7 --start-rate 3 --peak-rate 9 --run-id "$run_id" >"$output" 2>&1
status=$?
set -e
((status != 0)) || fitpilot_test_die 'mixed k6 failure was not returned'
report_directory=$script_dir/reports/v5-$run_id
assert_contains "$output" "K6_REPORT_DIRECTORY=$report_directory"
assert_contains "$output" 'k6 scenario v5-mixed.js failed its acceptance thresholds'
assert_contains "$report_directory/v5-mixed.log" 'mixed stdout'
assert_contains "$report_directory/v5-mixed.log" 'mixed stderr'
assert_contains "$report_directory/v5-mixed.log" 'Request Failed'
[[ -f $report_directory/v5-burst.json ]] || fitpilot_test_die 'burst did not run after mixed failed'
jq -e '.setup_data == null' "$report_directory/v5-mixed.json" >/dev/null || fitpilot_test_die 'mixed setup_data survived'
jq -e '.setup_data == null' "$report_directory/v5-burst.json" >/dev/null || fitpilot_test_die 'burst setup_data survived'
assert_contains "$STUB_DOCKER_ARGS" '--network host'
assert_contains "$STUB_DOCKER_ARGS" 'BASE_URL=http://example.invalid'
assert_contains "$STUB_DOCKER_ARGS" 'DURATION=2s'
assert_contains "$STUB_DOCKER_ARGS" 'RATE=7'
assert_contains "$STUB_DOCKER_ARGS" 'START_RATE=3'
assert_contains "$STUB_DOCKER_ARGS" 'PEAK_RATE=9'
rm -rf "$report_directory"
printf 'run-v5 stub checks: PASS\n'

cat >"$temporary/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%q ' "$@" >>"$STUB_DOCKER_ARGS"
printf '\n' >>"$STUB_DOCKER_ARGS"
rate=
while (($#)); do
  if [[ $1 == RATE=* ]]; then rate=${1#RATE=}; fi
  shift
done
[[ $rate != 500 ]] || exit 7
printf 'v1 %s stdout\n' "$rate"
printf 'v1 %s stderr\n' "$rate" >&2
EOF
chmod +x "$temporary/bin/docker"
: >"$STUB_DOCKER_ARGS"
set +e
PATH="$temporary/bin:$PATH" "$script_dir/run-v1.sh" --duration 1s >"$output" 2>&1
status=$?
set -e
((status != 0)) || fitpilot_test_die 'V1 k6 failure was not returned'
assert_contains "$output" 'k6 validation failed at 500 QPS'
assert_contains "$script_dir/reports/v1-100-qps.log" 'v1 100 stdout'
assert_contains "$script_dir/reports/v1-100-qps.log" 'v1 100 stderr'
assert_contains "$STUB_DOCKER_ARGS" '--network host'
assert_contains "$STUB_DOCKER_ARGS" 'BASE_URL=http://127.0.0.1:8080'
if grep -Fq 'RATE=1000' "$STUB_DOCKER_ARGS"; then
  fitpilot_test_die 'V1 continued after a failed rate'
fi
rm -f "$script_dir/reports/v1-100-qps.log" "$script_dir/reports/v1-500-qps.log"
printf 'run-v1 stub checks: PASS\n'

fixture=$temporary/report-evidence
mkdir -p "$fixture"
cat >"$fixture/v5-mixed.json" <<'JSON'
{"metrics":{"iterations":{"count":100.123456},"http_reqs":{"count":1000},"http_req_failed":{"value":0.0001,"passes":1},"business_success":{"value":0.9999},"ordinary_api_duration":{"p(95)":123.456789},"agent_duration":{"p(95)":4567.89123},"dropped_iterations":{"count":0}}}
JSON
cat >"$fixture/v5-burst.json" <<'JSON'
{"metrics":{"iterations":{"count":20},"http_reqs":{"count":200},"http_req_failed":{"value":0,"passes":0},"business_success":{"value":1},"ordinary_api_duration":{"p(95)":50},"agent_duration":{"p(95)":1000},"dropped_iterations":{"count":0}}}
JSON
cat >"$fixture/observability-validation.json" <<'JSON'
{"completedAt":"2026-01-01T00:00:00Z","checks":{"prometheus-ready":"PASS","app-recovered":"PASS"}}
JSON
cat >"$fixture/runtime-metrics.jsonl" <<'JSONL'
{"timestamp":"2026-01-01T00:00:00Z","heapUsedBytes":100,"hikariActive":1,"hikariMax":10,"kafkaLagMax":0,"outboxPending":2,"outboxOldestSeconds":4}
{"timestamp":"2026-01-01T00:01:00Z","heapUsedBytes":200,"hikariActive":3,"hikariMax":10,"kafkaLagMax":2,"outboxPending":0,"outboxOldestSeconds":0}
JSONL
cat >"$fixture/container-stats.jsonl" <<'JSONL'
{"timestamp":"2026-01-01T00:00:00Z","container":"fitpilot-app","cpuPercent":"12.34567%","memoryPercent":"45.6%"}
{"timestamp":"2026-01-01T00:00:00Z","container":"fitpilot-redis","cpuPercent":"99%","memoryPercent":"90%"}
JSONL
cat >"$fixture/event-status.jsonl" <<'JSONL'
{"timestamp":"2026-01-01T00:00:00Z","data":{"outbox":{"PENDING":2}}}
{"timestamp":"2026-01-01T00:01:00Z","data":{"outbox":{"PENDING":0}}}
JSONL
printf '%s\n' '{"level":"ERROR","message":"fixture"}' >"$fixture/app.log"
printf '%s\n' 'Request Failed fixture' >"$fixture/v5-mixed.log"
report=$temporary/p0.md
"$script_dir/../scripts/production-validation/new-validation-report.sh" \
  --run-id stub-run --evidence-directory "$fixture" --output-path "$report" \
  --verify-status PASS --load-status PASS --started-at 2026-01-01T00:00:00Z \
  --completed-at 2026-01-01T00:02:00Z
assert_contains "$report" '| 30 分钟混合流量 | 100.1235 | 1000 | 0.0001 | 0.9999 | 123.4568 ms | 4567.8912 ms | 0 |'
assert_contains "$report" '- App 最大 CPU：12.3457%'
assert_contains "$report" '- App 最大内存占比：45.6%'
assert_contains "$report" '- JVM Heap 最大值：200 bytes'
assert_contains "$report" '- Hikari Active 最大值：3，配置上限采样值：10'
assert_contains "$report" '- App ERROR 日志条数：1'
assert_contains "$report" '- 已归档 k6 客户端错误明细条数：1'
assert_contains "$report" '``{"timestamp":"2026-01-01T00:01:00Z","data":{"outbox":{"PENDING":0}}}``'
printf 'validation-report fixture checks: PASS\n'

# Exercise the production pipeline in a temporary repository. No service starts.
sandbox=$temporary/repository
mkdir -p "$sandbox/scripts/lib" "$sandbox/scripts/production-validation" "$sandbox/load-test"
cp "$repo/scripts/lib/common.sh" "$sandbox/scripts/lib/common.sh"
cp "$repo/load-test/run-v5.sh" "$sandbox/load-test/run-v5.sh"
cp "$repo/scripts/production-validation/"*.sh "$sandbox/scripts/production-validation/"
cat >"$sandbox/scripts/production-validation/test-observability.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
while (($#)); do
  if [[ $1 == --output-directory ]]; then output=$2; shift 2; else shift; fi
done
printf '{"checks":{"stub":"PASS"}}\n' >"$output/observability-validation.json"
EOF
cat >"$sandbox/scripts/production-validation/collect-runtime-evidence.sh" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
while (($#)); do
  if [[ $1 == --output-directory ]]; then output=$2; shift 2; else shift; fi
done
printf '%s\n' "$BASHPID" >"$output/collector.pid"
printf 'collector started\n'
trap 'printf "collector stopped\n"' EXIT
while :; do sleep 1; done
EOF
cat >"$temporary/bin/docker" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
printf '%s\n' "$*" >>"$STUB_DOCKER_ARGS"
if [[ $* == 'compose logs --no-color app' ]]; then
  printf 'stub app log collection failed\n' >&2
  exit 42
fi
if [[ $1 == compose ]]; then
  printf 'stub compose\n'
  exit 0
fi
if [[ $1 == run ]]; then
  printf 'k6 stdout\n'
  printf 'k6 stderr\n' >&2
  report=
  while (($#)); do
    if [[ $1 == --summary-export ]]; then report=$2; shift 2; else shift; fi
  done
  report=${report#/work/}
  printf '{"metrics":{}}\n' >"${STUB_WORK:?}/$report"
  exit 0
fi
EOF
chmod +x "$sandbox/load-test/run-v5.sh" "$sandbox/scripts/production-validation/"*.sh "$temporary/bin/docker"
export STUB_WORK=$sandbox/load-test
: >"$STUB_DOCKER_ARGS"
set +e
PATH="$temporary/bin:$PATH" GIT_DIR="$repo/.git" GIT_WORK_TREE="$sandbox" \
  "$sandbox/scripts/production-validation/run-production-validation.sh" --skip-maven >"$output" 2>&1
status=$?
set -e
((status != 0)) || fitpilot_test_die 'app log collection failure unexpectedly passed'
collector_pid_file=$(find "$sandbox/load-test/reports" -type f -name collector.pid -print -quit)
[[ -n $collector_pid_file ]] || fitpilot_test_die 'production collector was not started'
collector_pid=$(<"$collector_pid_file")
if kill -0 "$collector_pid" 2>/dev/null; then
  fitpilot_test_die "collector PID $collector_pid survived cleanup"
fi
evidence=${collector_pid_file%/collector.pid}
assert_contains "$evidence/collector.log" 'collector stopped'
assert_contains "$evidence/pipeline-error.txt" 'failed to collect app logs'
assert_contains "$output" 'ERROR: failed to collect app logs'
assert_contains "$STUB_DOCKER_ARGS" 'compose --profile observability down --volumes --remove-orphans'
[[ -f $sandbox/docs/release/p0-production-validation.md ]] || fitpilot_test_die 'cleanup did not render report'
printf 'production collector lifecycle stub checks: PASS\n'
