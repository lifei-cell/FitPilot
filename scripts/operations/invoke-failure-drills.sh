#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

base_url=http://localhost:8080
operations_token=
env_file=$repo/.env.example
include_llm=false

usage() {
  cat <<'EOF'
Usage: invoke-failure-drills.sh --operations-token TOKEN [OPTIONS]

Run the V5 dependency failure drills against a FitPilot Compose deployment.

Options:
  --base-url URL             FitPilot base URL (default: http://localhost:8080)
  --operations-token TOKEN   Operations API token (required)
  --env-file PATH            Compose environment file (default: .env.example)
  --include-llm              Include primary and fallback LLM outage drills
  -h, --help                 Show this help
EOF
}

while (($#)); do
  case $1 in
    --base-url|--operations-token|--env-file)
      fitpilot_require_option_value "$1" "${2-}"
      case $1 in
        --base-url) base_url=$2 ;;
        --operations-token) operations_token=$2 ;;
        --env-file) env_file=$2 ;;
      esac
      shift 2
      ;;
    --include-llm)
      include_llm=true
      shift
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

[[ -n $operations_token ]] || fitpilot_die "--operations-token is required"
fitpilot_require_command curl
fitpilot_require_command jq
fitpilot_require_command docker

compose_file=$repo/docker-compose.yml
suffix=$(date -u +%s%3N)
username=v5drill_$suffix
password='FitPilot!V5Drill'
auth_token=
plan_id=
day_id=

invoke_json() {
  local method=$1 path=$2 body=${3-} token=${4-} token_header=${5:-Authorization: Bearer}
  fitpilot_http_json "$method" "$base_url$path" "$body" "$token" "$token_header"
}

wait_ready() {
  local attempt response
  for ((attempt = 0; attempt < 60; attempt++)); do
    if response=$(invoke_json GET /actuator/health/readiness 2>/dev/null) &&
      [[ $(jq -r '.status // empty' <<<"$response") == UP ]]; then
      return 0
    fi
    sleep 2
  done
  fitpilot_die "FitPilot readiness did not recover"
}

invoke_compose() {
  docker compose -f "$compose_file" --env-file "$env_file" "$@" >/dev/null ||
    fitpilot_die "docker compose $* failed"
}

stop_service() {
  invoke_compose stop "$1"
}

start_service() {
  invoke_compose up -d --wait "$1"
}

new_drill_context() {
  local response login plan
  response=$(jq -n --arg username "$username" --arg email "$username@example.invalid" \
    --arg password "$password" '{username:$username,email:$email,password:$password}')
  invoke_json POST /api/v1/auth/register "$response" >/dev/null
  response=$(jq -n --arg username "$username" --arg password "$password" \
    '{username:$username,password:$password}')
  login=$(invoke_json POST /api/v1/auth/login "$response")
  auth_token=$(jq -er '.data.accessToken' <<<"$login")
  response=$(jq -n '{name:"Failure drill",goal:"STRENGTH",durationWeeks:4,
    days:[{dayNumber:1,name:"Day 1",exercises:[{exerciseId:1,sequence:1,
    targetSets:3,targetRepsMin:5,targetRepsMax:8,targetRpe:8,restSeconds:120}]}]}')
  plan=$(invoke_json POST /api/v1/training-plans "$response" "$auth_token")
  plan_id=$(jq -er '.data.id' <<<"$plan")
  day_id=$(jq -er '.data.days[0].id' <<<"$plan")
  invoke_json POST "/api/v1/training-plans/$plan_id/activate" '' "$auth_token" >/dev/null
}

redis_fallback_checks() {
  local readiness started response exercise_id attempt
  readiness=$(invoke_json GET /actuator/health/readiness) || return
  [[ $(jq -r '.status // empty' <<<"$readiness") == UP ]] ||
    fitpilot_die "Redis outage removed the application from readiness" || return
  started=$SECONDS
  for ((attempt = 1; attempt <= 50; attempt++)); do
    exercise_id=$(( (attempt - 1) % 50 + 1 ))
    response=$(invoke_json GET "/api/v1/exercises/$exercise_id" '' "$auth_token") || return
    [[ $(jq -r '.code // empty' <<<"$response") == 0 ]] ||
      fitpilot_die "Redis database fallback returned a business error" || return
  done
  ((SECONDS - started <= 15)) ||
    fitpilot_die "50 database fallback reads exceeded the 15 second drill budget"
}

test_redis_fallback() {
  printf '%s\n' '[drill] Redis soft-dependency readiness and database fallback capacity'
  stop_service redis
  local failure=0 recovery=0
  redis_fallback_checks || failure=$?
  start_service redis || recovery=$?
  ((failure == 0)) || return "$failure"
  ((recovery == 0)) || return "$recovery"
}

kafka_outage_checks() {
  local workout exercise_id response
  response=$(jq -n --argjson trainingPlanId "$plan_id" --argjson trainingPlanDayId "$day_id" \
    '{trainingPlanId:$trainingPlanId,trainingPlanDayId:$trainingPlanDayId,name:"Kafka outage workout"}')
  workout=$(invoke_json POST /api/v1/workouts "$response" "$auth_token") || return
  exercise_id=$(jq -er '.data.exercises[0].id' <<<"$workout") || return
  response=$(jq -n '{weightKg:60,reps:8,rpe:8,rir:2,isWarmup:false,isFailure:false}')
  invoke_json POST "/api/v1/workouts/$(jq -r '.data.id' <<<"$workout")/exercises/$exercise_id/sets" \
    "$response" "$auth_token" >/dev/null || return
  invoke_json POST "/api/v1/workouts/$(jq -r '.data.id' <<<"$workout")/complete" '' "$auth_token" >/dev/null
}

test_kafka_outbox_recovery() {
  printf '%s\n' '[drill] Kafka outage and outbox recovery'
  stop_service kafka
  local failure=0 recovery=0 attempt status pending
  kafka_outage_checks || failure=$?
  start_service kafka || recovery=$?
  ((failure == 0)) || return "$failure"
  ((recovery == 0)) || return "$recovery"

  for ((attempt = 0; attempt < 30; attempt++)); do
    status=$(invoke_json GET /api/v1/operations/events/status '' "$operations_token" 'X-Operations-Token:')
    pending=$(jq -r '.data.outbox.PENDING // 0' <<<"$status")
    ((pending == 0)) && return 0
    sleep 2
  done
  fitpilot_die "Kafka recovered but outbox events were not published within 60 seconds"
}

elasticsearch_outage_check() {
  local response mode
  response=$(invoke_json GET '/api/v1/rag/search?q=squat&topK=5' '' "$auth_token") || return
  mode=$(jq -r '.data.retrievalMode // empty' <<<"$response")
  [[ $mode == VECTOR_ONLY ]] || fitpilot_die "Expected VECTOR_ONLY RAG degradation, got $mode"
}

test_elasticsearch_fallback() {
  printf '%s\n' '[drill] Elasticsearch outage and vector fallback'
  stop_service elasticsearch
  local failure=0 recovery=0
  elasticsearch_outage_check || failure=$?
  start_service elasticsearch || recovery=$?
  ((failure == 0)) || return "$failure"
  ((recovery == 0)) || return "$recovery"
}

llm_outage_checks() {
  local session fallback rule_session rule model degraded
  stop_service llm-primary-mock || return
  session=$(invoke_json POST /api/v1/agent/sessions '' "$auth_token") || return
  fallback=$(invoke_json POST "/api/v1/agent/sessions/$(jq -r '.data.id' <<<"$session")/messages" \
    '{"message":"查看当前计划"}' "$auth_token") || return
  degraded=$(jq -r '.data.degraded // false' <<<"$fallback")
  model=$(jq -r '.data.model // empty' <<<"$fallback")
  [[ $degraded == true && $model == mock-fallback-* ]] ||
    fitpilot_die "Primary outage did not select the fallback model" || return

  stop_service llm-fallback-mock || return
  rule_session=$(invoke_json POST /api/v1/agent/sessions '' "$auth_token") || return
  rule=$(invoke_json POST "/api/v1/agent/sessions/$(jq -r '.data.id' <<<"$rule_session")/messages" \
    '{"message":"查看当前计划"}' "$auth_token") || return
  degraded=$(jq -r '.data.degraded // false' <<<"$rule")
  model=$(jq -r '.data.model // empty' <<<"$rule")
  [[ $degraded == true && $model == RULE_WORKFLOW ]] ||
    fitpilot_die "Dual LLM outage did not select RULE_WORKFLOW"
}

test_llm_fallback() {
  printf '%s\n' '[drill] Primary and dual LLM outage'
  export LLM_ENABLED=true
  export LLM_PRIMARY_URL=http://llm-primary-mock:8080/v1/chat/completions
  export LLM_PRIMARY_SMALL_MODEL=mock-primary-small
  export LLM_PRIMARY_MEDIUM_MODEL=mock-primary-medium
  export LLM_PRIMARY_STRONG_MODEL=mock-primary-strong
  export LLM_FALLBACK_URL=http://llm-fallback-mock:8080/v1/chat/completions
  export LLM_FALLBACK_SMALL_MODEL=mock-fallback-small
  export LLM_FALLBACK_MEDIUM_MODEL=mock-fallback-medium
  export LLM_FALLBACK_STRONG_MODEL=mock-fallback-strong
  invoke_compose --profile fault up -d --wait llm-primary-mock llm-fallback-mock app
  wait_ready

  local failure=0 recovery=0
  llm_outage_checks || failure=$?
  start_service llm-primary-mock || recovery=$?
  start_service llm-fallback-mock || recovery=$?
  ((failure == 0)) || return "$failure"
  ((recovery == 0)) || return "$recovery"
}

wait_ready
printf '%s\n' '[drill] Creating isolated test user and active plan'
new_drill_context
test_redis_fallback
test_kafka_outbox_recovery
test_elasticsearch_fallback
$include_llm && test_llm_fallback
wait_ready
printf '%s\n' 'All requested V5 failure drills passed.'
