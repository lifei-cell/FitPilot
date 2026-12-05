#!/usr/bin/env bash
set -Eeuo pipefail
script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
temporary=$(mktemp -d "${TMPDIR:-/tmp}/fitpilot-quality-test-XXXXXXXX")
trap 'rm -rf -- "$temporary"' EXIT INT TERM
mkdir -p "$temporary/bin"
export FITPILOT_QUALITY_TEST_LOG=$temporary/commands
for command in mvn npm npx; do
  cat >"$temporary/bin/$command" <<'EOF'
#!/usr/bin/env bash
printf '%s:%s\n' "${0##*/}" "$*" >>"$FITPILOT_QUALITY_TEST_LOG"
if [[ ${FITPILOT_QUALITY_TEST_FAIL-} == "${0##*/}" ]]; then exit 23; fi
EOF
  chmod +x "$temporary/bin/$command"
done
status=0
PATH="$temporary/bin:$PATH" "$script_dir/run-quality-gate.sh" --backend-only --web-only >"$temporary/output" 2>&1 || status=$?
((status != 0)) && grep -Fq -- 'cannot be used together' "$temporary/output"
: >"$FITPILOT_QUALITY_TEST_LOG"
PATH="$temporary/bin:$PATH" CI=true "$script_dir/run-quality-gate.sh" >"$temporary/output"
grep -Fxq 'QUALITY_GATE=PASS' "$temporary/output"
grep -Fq 'mvn:--batch-mode --no-transfer-progress clean verify' "$FITPILOT_QUALITY_TEST_LOG"
grep -Fq 'npm:ci' "$FITPILOT_QUALITY_TEST_LOG"
grep -Fq 'npx:playwright install chromium --with-deps' "$FITPILOT_QUALITY_TEST_LOG"
grep -Fq 'npm:run quality' "$FITPILOT_QUALITY_TEST_LOG"
: >"$FITPILOT_QUALITY_TEST_LOG"
status=0
PATH="$temporary/bin:$PATH" FITPILOT_QUALITY_TEST_FAIL=mvn "$script_dir/run-quality-gate.sh" >"$temporary/output" 2>&1 || status=$?
[[ $status == 23 ]] && grep -Fq 'Maven quality gate failed' "$temporary/output"
[[ ! -s $FITPILOT_QUALITY_TEST_LOG || $(wc -l <"$FITPILOT_QUALITY_TEST_LOG") -eq 1 ]]
: >"$FITPILOT_QUALITY_TEST_LOG"
PATH="$temporary/bin:$PATH" "$script_dir/run-quality-gate.sh" --web-only --skip-install --skip-browser-install >"$temporary/output"
[[ $(wc -l <"$FITPILOT_QUALITY_TEST_LOG") -eq 1 ]]
grep -Fq 'npm:run quality' "$FITPILOT_QUALITY_TEST_LOG"
printf '%s\n' 'QUALITY_GATE_REGRESSION=PASS'
