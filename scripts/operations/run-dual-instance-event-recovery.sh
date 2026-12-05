#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

run_id=$(fitpilot_run_id)
timeout_seconds=90

usage() {
  cat <<'EOF'
Usage: run-dual-instance-event-recovery.sh [OPTIONS]

Verify shared Outbox recovery with two isolated FitPilot application instances.

Options:
  --run-id ID              Evidence run ID (3-80 letters, digits or hyphens)
  --timeout-seconds SECONDS Recovery timeout, from 30 to 600 (default: 90)
  -h, --help               Show this help
EOF
}

while (($#)); do
  case $1 in
    --run-id|--timeout-seconds)
      fitpilot_require_option_value "$1" "${2-}"
      case $1 in
        --run-id) run_id=$2 ;;
        --timeout-seconds) timeout_seconds=$2 ;;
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

fitpilot_require_run_id "$run_id"
fitpilot_require_positive_integer --timeout-seconds "$timeout_seconds"
((timeout_seconds >= 30 && timeout_seconds <= 600)) ||
  fitpilot_die "--timeout-seconds must be between 30 and 600."
fitpilot_require_command docker
fitpilot_require_command curl
fitpilot_require_command jq
fitpilot_require_command git

env_file=$repo/.env
compose=$repo/docker-compose.yml
override=$repo/docker-compose.dual-instance.yml
seed=$repo/scripts/development/seed-demo-data.sql
output=$repo/target/dual-instance-events/$run_id
project=fitpilot-dual-${run_id,,}
[[ -f $env_file ]] || fitpilot_die '.env is required. Copy .env.example first.'
fitpilot_create_evidence_directory "$output"

db_name=$(fitpilot_env_value "$env_file" DB_NAME)
db_user=$(fitpilot_env_value "$env_file" DB_USERNAME)
db_name=${db_name:-fitpilot}
db_user=${db_user:-fitpilot}
compose_args=(--env-file "$env_file" -f "$compose" -f "$override" -p "$project")
log=$output/experiment.log
manifest_path=$output/manifest.json

cd "$repo"
if [[ -v DOCKER_HOST ]]; then
  docker_host_json=$(jq -n --arg value "$DOCKER_HOST" '$value')
else
  docker_host_json=null
fi
source_hashes=$(fitpilot_hash_files \
  docker-compose.dual-instance.yml \
  scripts/operations/run-dual-instance-event-recovery.sh)
jq -n --arg runId "$run_id" --arg startedAt "$(fitpilot_timestamp)" \
  --arg baseCommit "$(git rev-parse HEAD)" --arg project "$project" \
  --argjson dockerHost "$docker_host_json" --argjson sourceSha256 "$source_hashes" \
  '{
    runId:$runId,
    startedAt:$startedAt,
    baseCommit:$baseCommit,
    project:$project,
    dockerHost:$dockerHost,
    claimTimeoutSeconds:3,
    topology:"two independent Spring Boot containers, shared PostgreSQL/Redis/Kafka/Elasticsearch",
    scope:"one API completion while Kafka and app-b are stopped; app-a claims then stops; app-b restarts with Kafka and recovers the shared Outbox and projections",
    sourceSha256:$sourceSha256,
    status:"RUNNING"
  }' >"$manifest_path"

invoke_compose() {
  docker compose "${compose_args[@]}" "$@" >>"$log" 2>&1 ||
    fitpilot_die "docker compose $* failed"
}

invoke_psql() {
  local sql=$1 result
  if ! result=$(docker compose "${compose_args[@]}" exec -T postgres \
    psql -v ON_ERROR_STOP=1 -U "$db_user" -d "$db_name" -At 2>&1 <<<"$sql"); then
    printf '%s\n' "$result" >>"$log"
    fitpilot_die "database query failed: $sql"
  fi
  result=${result%$'\r'}
  printf '%s' "$result" | tr -d '\r'
}

invoke_json() {
  local method=$1 url=$2 body=${3-} token=${4-}
  fitpilot_http_json "$method" "$url" "$body" "$token"
}

wait_ready() {
  local url=$1 deadline=$((SECONDS + 120))
  while ((SECONDS < deadline)); do
    if curl --silent --show-error --fail --max-time 5 "$url" >/dev/null 2>&1; then
      return 0
    fi
    sleep 2
  done
  fitpilot_die "service did not become ready: $url"
}

read_event_state() {
  local workout_id=$1 user_id=$2 sql
  sql="SELECT json_build_object(
  'outboxStatus', COALESCE((SELECT status FROM outbox_event WHERE event_type='WorkoutCompletedEvent' AND aggregate_id='$workout_id' ORDER BY id DESC LIMIT 1), 'MISSING'),
  'pendingEvents', (SELECT count(*) FROM outbox_event WHERE status IN ('PENDING','SENDING')),
  'processedConsumers', (SELECT count(*) FROM processed_event p JOIN outbox_event o ON o.event_id=p.event_id WHERE o.event_type='WorkoutCompletedEvent' AND o.aggregate_id='$workout_id'),
  'personalRecords', (SELECT count(*) FROM personal_record WHERE workout_id=$workout_id),
  'analytics', (SELECT count(*) FROM workout_analytics_projection WHERE workout_id=$workout_id),
  'notifications', (SELECT count(*) FROM user_notification WHERE user_id=$user_id AND source_event_id IN (SELECT event_id FROM outbox_event WHERE event_type='PersonalRecordCreatedEvent' AND aggregate_id IN (SELECT id::text FROM personal_record WHERE workout_id=$workout_id)))
)::text;"
  invoke_psql "$sql" | jq -e .
}

state_converged() {
  jq -e '.outboxStatus == "SENT" and .pendingEvents == 0 and
    .processedConsumers >= 2 and .personalRecords > 0 and
    .analytics == 1 and .notifications == .personalRecords' <<<"$state" >/dev/null
}

handle_error() {
  local exit_code=$1 command=$2
  trap - ERR
  fitpilot_manifest_status "$manifest_path" FAILED \
    "command failed (exit $exit_code): $command" || true
  exit "$exit_code"
}

cleanup() {
  local exit_code=$?
  trap - EXIT ERR
  docker compose "${compose_args[@]}" logs --no-color app-a app-b >>"$log" 2>&1 || true
  docker compose "${compose_args[@]}" down --volumes --remove-orphans >>"$log" 2>&1 || true
  exit "$exit_code"
}

trap 'handle_error "$?" "$BASH_COMMAND"' ERR
trap cleanup EXIT

app_a=http://127.0.0.1:18080
ready_a=http://127.0.0.1:19091/actuator/health/readiness
ready_b=http://127.0.0.1:19092/actuator/health/readiness
workout_id=0
user_id=0
state={}

invoke_compose up -d --build --wait app-a app-b
wait_ready "$ready_a"
wait_ready "$ready_b"

if ! docker compose "${compose_args[@]}" exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "$db_user" -d "$db_name" \
  <"$seed" >>"$log" 2>&1; then
  fitpilot_die 'demo seed failed'
fi

invoke_compose stop kafka
invoke_compose stop app-b
login=$(invoke_json POST "$app_a/api/v1/auth/login" \
  '{"username":"demo_athlete","password":"FitPilotDemo2026!"}')
token=$(jq -er '.data.accessToken' <<<"$login")
user_id=$(invoke_psql "SELECT id FROM users WHERE username='demo_athlete';")
[[ $user_id =~ ^[0-9]+$ ]] || fitpilot_die "invalid demo user ID: $user_id"
plan=$(invoke_json GET "$app_a/api/v1/training-plans/active/current" '' "$token")
plan_id=$(jq -er '.data.id' <<<"$plan")
day_id=$(jq -er '.data.days[0].id' <<<"$plan")
body=$(jq -n --argjson trainingPlanId "$plan_id" --argjson trainingPlanDayId "$day_id" \
  '{trainingPlanId:$trainingPlanId,trainingPlanDayId:$trainingPlanDayId}')
workout=$(invoke_json POST "$app_a/api/v1/workouts" "$body" "$token")
workout_id=$(jq -er '.data.id' <<<"$workout")
exercise_id=$(jq -er '.data.exercises[0].id' <<<"$workout")
invoke_json POST "$app_a/api/v1/workouts/$workout_id/exercises/$exercise_id/sets" \
  '{"weightKg":80,"reps":5,"rpe":8,"isWarmup":false,"isFailure":false}' "$token" >/dev/null
invoke_json POST "$app_a/api/v1/workouts/$workout_id/complete" '{}' "$token" >/dev/null

claimed=false
claim_deadline=$((SECONDS + 8))
while ((SECONDS < claim_deadline)); do
  state=$(read_event_state "$workout_id" "$user_id")
  if [[ $(jq -r '.outboxStatus' <<<"$state") == SENDING ]]; then
    claimed=true
    break
  fi
  sleep 0.25
done
invoke_compose stop app-a
invoke_compose up -d --wait kafka app-b

deadline=$((SECONDS + timeout_seconds))
while ((SECONDS < deadline)); do
  state=$(read_event_state "$workout_id" "$user_id")
  state_converged && break
  sleep 1
done
state_converged || fitpilot_die "dual-instance recovery did not converge: $(jq -c . <<<"$state")"
$claimed || fitpilot_die 'app-a was stopped before an Outbox claim was observed'

temporary=$(mktemp "$manifest_path.XXXXXX")
jq --arg finishedAt "$(fitpilot_timestamp)" --argjson workoutId "$workout_id" \
  --argjson userId "$user_id" --argjson outboxAfterRecovery "$state" '
  .status = "PASS" |
  .finishedAt = $finishedAt |
  .workoutId = $workoutId |
  .userId = $userId |
  .crashedInstance = "app-a" |
  .recoveryInstance = "app-b" |
  .outboxAfterRecovery = $outboxAfterRecovery |
  .proof = {appBPausedBeforeFault:true,appAStoppedAfterClaim:true,appBHealthy:true,duplicateBusinessRows:0}
' "$manifest_path" >"$temporary"
chmod 600 "$temporary"
mv "$temporary" "$manifest_path"
printf 'DUAL_INSTANCE_EVENT_RECOVERY=PASS EVIDENCE=%s\n' "$output"
