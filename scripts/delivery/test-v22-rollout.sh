#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
evidence_root=$(mktemp -d "${TMPDIR:-/tmp}/fitpilot-v22-test-XXXXXXXX")
stub_bin=$evidence_root/bin
mkdir -p "$stub_bin"
cp "$script_dir/test-fixtures/fake-kubectl.py" "$stub_bin/kubectl"
chmod +x "$stub_bin/kubectl"
export PATH="$stub_bin:$PATH"
export FITPILOT_FAKE_KUBECTL_STATE=$evidence_root/state.json
previous_app=fitpilot:previous next_app=fitpilot:candidate
cleanup() { rm -rf -- "$evidence_root"; }
trap cleanup EXIT INT TERM

assert_trace() {
  local expected=$1 actual
  actual=$(jq -r '.trace | join(",")' "$FITPILOT_FAKE_KUBECTL_STATE")
  [[ $actual == "$expected" ]] || { printf 'expected [%s], saw [%s]\n' "$expected" "$actual" >&2; return 1; }
}
run_scenario() {
  local name=$1 overrides=$2 expected_error=${3-} rollback_drill=${4:-false}
  jq -n --arg previousApp "$previous_app" --argjson overrides "$overrides" \
    '{v22:"false",image:$previousApp,web:"web:previous",failure:"",compatible:"",replicas:2,terminatingPods:0,trace:[]} * $overrides' >"$FITPILOT_FAKE_KUBECTL_STATE"
  local arguments=(--kube-context isolated-test --app-image "$next_app" --web-image web:candidate --allow-mutable-images --evidence-directory "$evidence_root/$name")
  [[ $rollback_drill == false ]] || arguments+=(--rollback-drill)
  local error_file=$evidence_root/$name.stderr status=0
  "$script_dir/run-kubernetes-rollout.sh" "${arguments[@]}" >"$evidence_root/$name.stdout" 2>"$error_file" || status=$?
  if [[ -n $expected_error ]]; then
    ((status != 0)) || { printf '%s unexpectedly passed\n' "$name" >&2; return 1; }
    grep -Fq -- "$expected_error" "$error_file" || { printf '%s expected error %s, saw: ' "$name" "$expected_error" >&2; cat "$error_file" >&2; return 1; }
  else
    ((status == 0)) || { printf '%s failed: ' "$name" >&2; cat "$error_file" >&2; return 1; }
  fi
}

probe=apply:production-schema-status
migration=apply:production-migration
v22_migration=apply:production-v22-migration
deploy=apply:production
run_scenario probe-failed '{"failure":"fitpilot-schema-status"}' 'fitpilot-schema-status failed'
assert_trace "$probe"
run_scenario pending-rollback-drill '{}' 'rollback drill requires V22' true
assert_trace "$probe"
run_scenario fresh-install '{"image":"","web":"","replicas":0}'
assert_trace "$probe,pods:empty,$v22_migration,$deploy,seal"
run_scenario v22-upgrade '{"terminatingPods":1}'
assert_trace "$probe,scale:0,pods:terminating,pods:empty,$v22_migration,image:$next_app,pods:empty,$deploy,seal"
run_scenario rescale-during-shutdown '{"rescaleDuringShutdown":true}' 'rescaled during the V22 shutdown'
assert_trace "$probe,scale:0"
run_scenario migration-failed '{"failure":"fitpilot-migrate"}' 'fitpilot-migrate failed'
assert_trace "$probe,scale:0,pods:empty,$v22_migration"
[[ $(jq -r '.replicas' "$FITPILOT_FAKE_KUBECTL_STATE") == 0 ]] || { printf 'failed migration resumed the old backend\n' >&2; exit 1; }
run_scenario first-rollout-failed '{"failure":"rollout"}' 'candidate rollout failed'
assert_trace "$probe,scale:0,pods:empty,$v22_migration,image:$next_app,pods:empty,$deploy"
run_scenario retry-unverified '{"v22":"true","compatible":"fitpilot:other","failure":"rollout"}' 'candidate rollout failed'
assert_trace "$probe,scale:0,pods:empty,$migration,image:$next_app,pods:empty,$deploy"
run_scenario compatible-rollout-failed '{"v22":"true","compatible":"fitpilot:previous","failure":"rollout"}' 'candidate rollout failed'
assert_trace "$probe,$migration,$deploy,image:$previous_app,image:web:previous"
run_scenario compatible-rollback-drill '{"v22":"true","compatible":"fitpilot:previous"}' '' true
assert_trace "$probe,$migration,$deploy,image:$previous_app,image:web:previous,image:$next_app,image:web:candidate,seal"
printf '%s\n' 'V22_DELIVERY_REGRESSION=PASS'
