# Shared Kubernetes delivery functions. This file is sourced by entry points.
# shellcheck source=../lib/common.sh
source "$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)/lib/common.sh"

invoke_kubectl() {
  local context=$1 capture=$2
  shift 2
  local output status
  set +e
  output=$(kubectl --context "$context" "$@" 2>&1)
  status=$?
  set -e
  if ((status != 0)); then
    printf 'kubectl failed: kubectl --context %s %s\n%s\n' "$context" "$*" "$output" >&2
    return "$status"
  fi
  if [[ $capture == true ]]; then
    printf '%s' "$output"
  elif [[ -n $output ]]; then
    printf '%s\n' "$output"
  fi
}

assert_kubernetes_context() {
  local context=$1 current
  current=$(invoke_kubectl "$context" true config current-context)
  [[ $current == "$context" ]] || fitpilot_die "refusing delivery drill: expected context '$context', current context is '$current'"
  invoke_kubectl "$context" false cluster-info >/dev/null
}

assert_image_reference() {
  local reference=$1 allow_mutable=$2
  if [[ $allow_mutable == false && ! $reference =~ ^[^[:space:]@]+@sha256:[a-f0-9]{64}$ ]]; then
    fitpilot_die "production delivery requires an immutable image digest: $reference"
  fi
  [[ ! $reference =~ [[:space:]] ]] || fitpilot_die "invalid image reference: $reference"
}

assert_delivery_namespace() {
  [[ $1 == fitpilot ]] || fitpilot_die "the current Kustomize contract requires namespace 'fitpilot'"
}

# Replace only known image placeholders and exact two-space ConfigMap keys.
render_kustomization() {
  local context=$1 path=$2 app_image=$3 web_image=$4
  shift 4
  local overrides=("$@") manifest entry key value line replaced=false
  manifest=$(invoke_kubectl "$context" true kustomize "$path")
  for entry in "${overrides[@]}"; do
    [[ $entry == *=* && ${entry%%=*} =~ ^[A-Za-z_][A-Za-z0-9_.-]*$ ]] || fitpilot_die "config override must be KEY=VALUE"
  done
  while IFS= read -r line || [[ -n $line ]]; do
    if [[ $line =~ ^([[:space:]]*image:[[:space:]]+)ghcr\.io/example/fitpilot-web:[^[:space:]]+(.*)$ && -n $web_image ]]; then
      printf '%s%s%s\n' "${BASH_REMATCH[1]}" "$web_image" "${BASH_REMATCH[2]}"
      continue
    fi
    if [[ $line =~ ^([[:space:]]*image:[[:space:]]+)ghcr\.io/example/fitpilot:[^[:space:]]+(.*)$ ]]; then
      printf '%s%s%s\n' "${BASH_REMATCH[1]}" "$app_image" "${BASH_REMATCH[2]}"
      continue
    fi
    replaced=false
    for entry in "${overrides[@]}"; do
      key=${entry%%=*}
      value=${entry#*=}
      if [[ $line == "  $key: "* ]]; then
        printf '  %s: %s\n' "$key" "$(jq -cn --arg value "$value" '$value')"
        replaced=true
        break
      fi
    done
    [[ $replaced == true ]] || printf '%s\n' "$line"
  done <<<"$manifest"
}

apply_manifest() {
  local context=$1 manifest=$2 path status=0
  path=$(mktemp "${TMPDIR:-/tmp}/fitpilot-manifest-XXXXXXXX.yml")
  chmod 600 "$path"
  printf '%s\n' "$manifest" >"$path"
  invoke_kubectl "$context" false apply -f "$path" >/dev/null || status=$?
  rm -f -- "$path"
  return "$status"
}

wait_for_deployment() {
  local context=$1 namespace=$2 name=$3 timeout=${4:-5m}
  invoke_kubectl "$context" false -n "$namespace" rollout status "deployment/$name" "--timeout=$timeout" >/dev/null || return
  invoke_kubectl "$context" false -n "$namespace" wait --for=condition=available "deployment/$name" "--timeout=$timeout" >/dev/null || return
}

wait_for_job_completion() {
  local context=$1 namespace=$2 name=$3 timeout_seconds=${4:-600}
  local deadline=$((SECONDS + timeout_seconds)) job condition
  while true; do
    job=$(invoke_kubectl "$context" true -n "$namespace" get job "$name" -o json) || return
    condition=$(jq -r '.status.conditions[]? | select(.status == "True" and (.type == "Complete" or .type == "Failed")) | .type' <<<"$job" | sort -u | tr '\n' ' ')
    if [[ $condition == *Failed* ]]; then
      printf 'ERROR: job %s/%s failed\n' "$namespace" "$name" >&2
      return 1
    fi
    [[ $condition != *Complete* ]] || return 0
    if ((SECONDS >= deadline)); then
      printf 'ERROR: job %s/%s did not complete within %s seconds\n' "$namespace" "$name" "$timeout_seconds" >&2
      return 1
    fi
    sleep 2
  done
}

get_deployment_image() {
  local context=$1 namespace=$2 deployment=$3 container=$4 allow_missing=${5:-false}
  local arguments=(-n "$namespace" get deployment "$deployment" -o "jsonpath={.spec.template.spec.containers[?(@.name=='$container')].image}")
  [[ $allow_missing == false ]] || arguments+=(--ignore-not-found)
  invoke_kubectl "$context" true "${arguments[@]}"
}
