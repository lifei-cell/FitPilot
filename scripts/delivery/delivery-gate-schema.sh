# V22 migration safety helpers. Source delivery-gate-common.sh before this file.

remove_delivery_job() {
  invoke_kubectl "$1" false -n "$2" delete job "$3" \
    --ignore-not-found --cascade=foreground --wait=true --timeout=120s >/dev/null
}

test_v22_applied() {
  local context=$1 namespace=$2 manifest=$3 evidence_directory=$4
  local job=fitpilot-schema-status output matches
  remove_delivery_job "$context" "$namespace" "$job"
  apply_manifest "$context" "$manifest"
  wait_for_job_completion "$context" "$namespace" "$job" 120
  output=$(invoke_kubectl "$context" true -n "$namespace" logs "job/$job")
  printf '%s\n' "$output" >"$evidence_directory/schema-status.log"
  matches=$(printf '%s\n' "$output" | grep -E '^FITPILOT_V22_APPLIED=(true|false)'$'\r''?$' || true)
  [[ $(printf '%s\n' "$matches" | grep -c .) -eq 1 ]] || fitpilot_die "schema status job did not produce one V22 result"
  if [[ ${matches%$'\r'} == FITPILOT_V22_APPLIED=true ]]; then
    printf '%s\n' true
  else
    printf '%s\n' false
  fi
}

get_backend_deployment() {
  invoke_kubectl "$1" true -n "$2" get deployment fitpilot --ignore-not-found -o json
}

wait_for_stopped_backend() {
  local context=$1 namespace=$2 timeout_seconds=${3:-180}
  local deadline=$((SECONDS + timeout_seconds)) deployment pods replicas stopped
  while true; do
    deployment=$(get_backend_deployment "$context" "$namespace")
    if [[ -n $deployment ]]; then
      replicas=$(jq -r '.spec.replicas // 1' <<<"$deployment")
      if [[ $replicas != 0 ]]; then
        printf '%s\n' 'ERROR: FitPilot backend was rescaled during the V22 shutdown' >&2
        return 1
      fi
      stopped=$(jq -r '(.status != null and (.status.observedGeneration // 0) >= .metadata.generation and (.status.replicas // 0) == 0)' <<<"$deployment")
    else
      stopped=true
    fi
    pods=$(invoke_kubectl "$context" true -n "$namespace" get pods -l app.kubernetes.io/name=fitpilot -o name)
    [[ $stopped != true || -n $pods ]] || return 0
    ((SECONDS < deadline)) || break
    sleep 2
  done
  fitpilot_die "FitPilot backend pods did not terminate before the V22 migration deadline"
}

stop_backend_for_v22() {
  local context=$1 namespace=$2 timeout_seconds=${3:-180}
  if [[ -n $(get_backend_deployment "$context" "$namespace") ]]; then
    invoke_kubectl "$context" false -n "$namespace" scale deployment/fitpilot --replicas=0 >/dev/null
  fi
  wait_for_stopped_backend "$context" "$namespace" "$timeout_seconds"
}
