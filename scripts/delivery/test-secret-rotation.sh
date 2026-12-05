#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
temporary=$(mktemp -d "${TMPDIR:-/tmp}/fitpilot-rotation-test-XXXXXXXX")
trap 'rm -rf -- "$temporary"' EXIT INT TERM
export FITPILOT_ROTATION_TEST_STATE=$temporary/state
printf '%s\n' stage-one >"$FITPILOT_ROTATION_TEST_STATE"
mkdir -p "$temporary/bin"
cat >"$temporary/bin/kubectl" <<'EOF'
#!/usr/bin/env bash
set -Eeuo pipefail
[[ $1 == --context && $2 == isolated-test ]] || exit 2
shift 2
if [[ $* == 'config current-context' ]]; then printf 'isolated-test\n'; exit; fi
[[ $* != cluster-info ]] || exit 0
if [[ $* == 'kustomize '* ]]; then printf 'kind: List\n'; exit; fi
if [[ $1 == apply ]]; then
  cp "$3" "$FITPILOT_ROTATION_TEST_STATE-applied.yml"
  exit 0
fi
[[ $1 == -n && $2 == fitpilot ]] || exit 2
shift 2
case "$*" in
  'get secret fitpilot-secrets -o json')
    jq -n '{type:"Opaque",data:{JWT_SECRET:"b2xkLWp3dA==",OPERATIONS_TOKEN:"b2xkLW9wcw==",UNCHANGED:"a2VlcA=="}}'
    ;;
  'get deployment fitpilot -o jsonpath={.spec.template.spec.containers[?(@.name=='\''fitpilot'\'')].image}')
    printf 'fitpilot:candidate'
    ;;
  'delete job fitpilot-secret-rotation-check --ignore-not-found') ;;
  'get job fitpilot-secret-rotation-check -o json')
    printf '{"status":{"conditions":[{"type":"Failed","status":"True"}]}}\n'
    ;;
  'logs job/fitpilot-secret-rotation-check') printf 'synthetic auth failure\n' ;;
  'annotate deployment/fitpilot '*|'rollout restart deployment/fitpilot'|'rollout status deployment/fitpilot --timeout=5m'|'wait --for=condition=available deployment/fitpilot --timeout=5m')
    printf '%s\n' "$*" >>"$FITPILOT_ROTATION_TEST_STATE-trace"
    ;;
  *) printf 'unexpected kubectl command: %s\n' "$*" >&2; exit 2 ;;
esac
EOF
chmod +x "$temporary/bin/kubectl"
export ROTATED_JWT_SECRET='new-jwt-secret-with-at-least-32-bytes'
export ROTATED_OPERATIONS_TOKEN='new-operations-token'
status=0
PATH="$temporary/bin:$PATH" "$script_dir/run-secret-rotation-drill.sh" \
  --kube-context isolated-test --evidence-directory "$temporary/evidence" >"$temporary/output" 2>&1 || status=$?
((status != 0)) || { printf 'failed auth check unexpectedly passed\n' >&2; exit 1; }
jq -e '.data.JWT_SECRET == "b2xkLWp3dA==" and .data.OPERATIONS_TOKEN == "b2xkLW9wcw==" and
  .data.UNCHANGED == "a2VlcA==" and (.data | has("JWT_PREVIOUS_SECRET") | not) and
  (.data | has("PREVIOUS_OPERATIONS_TOKEN") | not)' "$FITPILOT_ROTATION_TEST_STATE-applied.yml" >/dev/null || {
  printf 'original Secret was not restored\n' >&2
  exit 1
}
grep -Fq -- '-rollback --overwrite' "$FITPILOT_ROTATION_TEST_STATE-trace"
[[ -s $temporary/evidence/secret-rotation-failure.log ]]
printf '%s\n' 'SECRET_ROTATION_FAILURE_REGRESSION=PASS'
