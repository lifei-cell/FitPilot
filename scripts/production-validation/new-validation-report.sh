#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

run_id=
evidence_directory=
output_path=
verify_status=
load_status=
started_at=
completed_at=

usage() {
  cat <<'EOF'
Usage: new-validation-report.sh --run-id ID --evidence-directory PATH --output-path PATH --verify-status STATUS --load-status STATUS --started-at TIME --completed-at TIME

Render the FitPilot P0 production-validation Markdown report.

Options:
  --run-id ID                 Validation run ID (required)
  --evidence-directory PATH   Raw evidence directory (required)
  --output-path PATH          Markdown report destination (required)
  --verify-status STATUS      Maven verification result (required)
  --load-status STATUS        k6 validation result (required)
  --started-at TIME           ISO-8601 start time (required)
  --completed-at TIME         ISO-8601 completion time (required)
  -h, --help                  Show this help
EOF
}

while (($#)); do
  case $1 in
    --run-id|--evidence-directory|--output-path|--verify-status|--load-status|--started-at|--completed-at)
      fitpilot_require_option_value "$1" "${2-}"
      case $1 in
        --run-id) run_id=$2 ;;
        --evidence-directory) evidence_directory=$2 ;;
        --output-path) output_path=$2 ;;
        --verify-status) verify_status=$2 ;;
        --load-status) load_status=$2 ;;
        --started-at) started_at=$2 ;;
        --completed-at) completed_at=$2 ;;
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

for option in run_id evidence_directory output_path verify_status load_status started_at completed_at; do
  [[ -n ${!option} ]] || fitpilot_die "--${option//_/-} is required"
done
fitpilot_require_command jq
fitpilot_require_command git

read_json() {
  local path=$evidence_directory/$1
  [[ -f $path ]] || return 0
  jq -c . "$path"
}

metric() {
  local report=$1 name=$2 field=$3 value
  [[ -n $report ]] || { printf 'N/A'; return; }
  if ! value=$(jq -er --arg name "$name" --arg field "$field" \
    '.metrics[$name][$field] | numbers | (. * 10000 | round) / 10000' <<<"$report"); then
    printf 'N/A'
    return
  fi
  printf '%s' "$value"
}

read_json_lines() {
  local name=$1 destination=$2 path line
  local -n rows=$destination
  rows=()
  while IFS= read -r -d '' path; do
    while IFS= read -r line || [[ -n $line ]]; do
      [[ -n ${line//[[:space:]]/} ]] || continue
      rows+=("$(jq -c . <<<"$line")")
    done <"$path"
  done < <(find "$evidence_directory" -type f -name "$name" -print0 | sort -z)
}

maximum() {
  local property=$1
  shift
  (($#)) || { printf 'N/A'; return; }
  jq -sr --arg property "$property" \
    '[.[] | select(.[$property] != null) | .[$property] | tonumber] |
      if length == 0 then "N/A" else (max * 10000 | round) / 10000 end' \
    < <(printf '%s\n' "$@")
}

maximum_container_percent() {
  local property=$1
  shift
  (($#)) || { printf 'N/A'; return; }
  jq -sr --arg property "$property" \
    '[.[] | select((.container // "" | test("app"; "i")) and .[$property] != null) |
      .[$property] | gsub("%"; "") | gsub("^\\s+|\\s+$"; "") | tonumber] |
      if length == 0 then "N/A" else (max * 10000 | round) / 10000 end' \
    < <(printf '%s\n' "$@")
}

count_matching_lines() {
  local name=$1 pattern=$2 path count=0 matches
  while IFS= read -r -d '' path; do
    matches=$(grep -cF -- "$pattern" "$path" || true)
    ((count += matches))
  done < <(find "$evidence_directory" -type f -name "$name" -print0)
  printf '%s' "$count"
}

mixed=$(read_json v5-mixed.json)
burst=$(read_json v5-burst.json)
observability=$(read_json observability-validation.json)
read_json_lines runtime-metrics.jsonl runtime_rows
read_json_lines container-stats.jsonl container_rows
read_json_lines event-status.jsonl event_rows
max_app_cpu=$(maximum_container_percent cpuPercent "${container_rows[@]}")
max_app_memory=$(maximum_container_percent memoryPercent "${container_rows[@]}")
observability_passed=false
if [[ -n $observability ]] && jq -e '.checks | all(.[]; . == "PASS")' >/dev/null <<<"$observability"; then
  observability_passed=true
fi
error_count=$(count_matching_lines app.log '"level":"ERROR"')
k6_failure_count=$(count_matching_lines 'v5-*.log' 'Request Failed')
mapfile -t rerun_directories < <(find "$evidence_directory" -mindepth 1 -maxdepth 1 \
  -type d -name '*-rerun-*' -printf '%f\n' | sort)
rerun_text=无
((${#rerun_directories[@]} == 0)) || rerun_text=$(printf '%s,' "${rerun_directories[@]}"); rerun_text=${rerun_text%,}
last_event=
((${#event_rows[@]} == 0)) || last_event=$(jq -crs '[.[] | select(.data != null)] | sort_by(.timestamp) | last // empty' \
  < <(printf '%s\n' "${event_rows[@]}"))
commit=$(git -C "$repo" rev-parse HEAD)

observability_result=FAIL
$observability_passed && observability_result=PASS
mixed_iterations=$(metric "$mixed" iterations count)
mixed_http=$(metric "$mixed" http_reqs count)
mixed_failed=$(metric "$mixed" http_req_failed value)
mixed_success=$(metric "$mixed" business_success value)
mixed_api=$(metric "$mixed" ordinary_api_duration 'p(95)')
mixed_agent=$(metric "$mixed" agent_duration 'p(95)')
mixed_dropped=$(metric "$mixed" dropped_iterations count)
burst_iterations=$(metric "$burst" iterations count)
burst_http=$(metric "$burst" http_reqs count)
burst_failed=$(metric "$burst" http_req_failed value)
burst_success=$(metric "$burst" business_success value)
burst_api=$(metric "$burst" ordinary_api_duration 'p(95)')
burst_agent=$(metric "$burst" agent_duration 'p(95)')
burst_dropped=$(metric "$burst" dropped_iterations count)
mixed_failures=$(metric "$mixed" http_req_failed passes)
burst_failures=$(metric "$burst" http_req_failed passes)
heap_max=$(maximum heapUsedBytes "${runtime_rows[@]}")
hikari_active=$(maximum hikariActive "${runtime_rows[@]}")
hikari_max=$(maximum hikariMax "${runtime_rows[@]}")
kafka_lag=$(maximum kafkaLagMax "${runtime_rows[@]}")
outbox_pending=$(maximum outboxPending "${runtime_rows[@]}")
outbox_age=$(maximum outboxOldestSeconds "${runtime_rows[@]}")

mkdir -p "$(dirname -- "$output_path")"
{
  printf '# FitPilot P0 生产验收报告\n\n'
  printf -- '- Run ID：``%s``\n' "$run_id"
  printf -- '- 验证前 Git 基线：``%s``（P0 变更的最终提交以 Git 历史为准）\n' "$commit"
  printf -- '- 开始时间：%s\n' "$started_at"
  printf -- '- 完成时间：%s\n' "$completed_at"
  printf -- '- 原始证据目录：``load-test/reports/v5-%s``（本地忽略，不提交凭据或大体积原始数据）\n' "$run_id"
  printf -- '- 局部重跑证据：%s\n\n' "$rerun_text"
  printf '## 验收结论\n\n| 门禁 | 结果 |\n|---|---|\n'
  printf '| Maven 单元测试、Testcontainers E2E、Flyway、JaCoCo、SBOM | %s |\n' "$verify_status"
  printf '| 30 分钟混合流量 + 5 分钟突发流量 | %s |\n' "$load_status"
  printf '| Prometheus/Grafana/Loki/Tempo/Alertmanager 在线联调 | %s |\n' "$observability_result"
  printf '| GitHub Actions、GHCR、真实 Kubernetes | BLOCKED：本机无 gh CLI、无 kube context 和生产凭据 |\n\n'
  printf '只有前三项通过且远端门禁产生真实流水线/集群证据后，才能批准生产流量。\n\n'
  printf '## 压测结果\n\n| 场景 | Iterations | HTTP 请求 | HTTP 失败率 | 业务成功率 | 普通 API P95 | Agent P95 | Dropped |\n'
  printf '|---|---:|---:|---:|---:|---:|---:|---:|\n'
  printf '| 30 分钟混合流量 | %s | %s | %s | %s | %s ms | %s ms | %s |\n' \
    "$mixed_iterations" "$mixed_http" "$mixed_failed" "$mixed_success" "$mixed_api" "$mixed_agent" "$mixed_dropped"
  printf '| 5 分钟突发流量 | %s | %s | %s | %s | %s ms | %s ms | %s |\n\n' \
    "$burst_iterations" "$burst_http" "$burst_failed" "$burst_success" "$burst_api" "$burst_agent" "$burst_dropped"
  printf '验收阈值：HTTP 失败率 <1%%，业务成功率 >99%%，普通 API P95 <250ms，Agent P95 <8s；突发场景不得出现 dropped iterations。\n\n'
  printf '## 资源与一致性证据\n\n'
  printf -- '- App 最大 CPU：%s%%\n' "$max_app_cpu"
  printf -- '- App 最大内存占比：%s%%\n' "$max_app_memory"
  printf -- '- JVM Heap 最大值：%s bytes\n' "$heap_max"
  printf -- '- Hikari Active 最大值：%s，配置上限采样值：%s\n' "$hikari_active" "$hikari_max"
  printf -- '- Kafka Consumer Lag 最大值：%s\n' "$kafka_lag"
  printf -- '- Outbox Pending 最大值：%s\n' "$outbox_pending"
  printf -- '- Outbox Oldest Age 最大值：%s 秒\n' "$outbox_age"
  printf -- '- App ERROR 日志条数：%s\n' "$error_count"
  printf -- '- k6 HTTP 失败数：混合场景 %s，突发场景 %s\n' "$mixed_failures" "$burst_failures"
  printf -- '- 已归档 k6 客户端错误明细条数：%s\n' "$k6_failure_count"
  printf -- '- 最终事件状态：``%s``\n\n' "$last_event"
  printf '## 可观测性与告警证据\n\n'
  if [[ -n $observability ]]; then
    while IFS= read -r check; do
      printf -- '- %s\n' "$check"
    done < <(jq -r '.checks | to_entries[] | "\(.key)：\(.value)"' <<<"$observability")
  else
    printf -- '- 未生成在线联调证据。\n'
  fi
  printf '\n## 远端发布待办\n\n'
  printf '1. GitHub Actions 完成 OWASP、Gitleaks、Trivy、SBOM/provenance 与 GHCR 多架构镜像推送。\n'
  printf '2. 使用不可变镜像 Digest 执行 migration Job、2 副本滚动升级、readiness 和 PDB/HPA 验证。\n'
  printf '3. 在真实数据副本完成备份恢复、密钥轮换和版本回滚演练，并上传流水线与集群证据。\n'
  printf '4. 远端门禁未完成前，本报告结论保持 BLOCKED，不将本机渲染或 Compose 结果等同生产发布。\n'
} >"$output_path"
