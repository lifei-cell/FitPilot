#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
# shellcheck source=lib/common.sh
source "$script_dir/lib/common.sh"
root=$(cd -- "$script_dir/.." && pwd)

skip_install=false
skip_browser_install=false
backend_only=false
web_only=false
usage() {
  cat <<'EOF'
Usage: scripts/run-quality-gate.sh [options]
  --skip-install          Reuse existing Web npm dependencies
  --skip-browser-install  Reuse installed Playwright Chromium
  --backend-only          Run only Maven quality checks
  --web-only              Run only Web quality checks
  -h, --help              Show this help
EOF
}
while (($#)); do
  case $1 in
    --skip-install) skip_install=true ;;
    --skip-browser-install) skip_browser_install=true ;;
    --backend-only) backend_only=true ;;
    --web-only) web_only=true ;;
    -h|--help) usage; exit 0 ;;
    *) fitpilot_die "unknown option: $1" ;;
  esac
  shift
done
[[ $backend_only == false || $web_only == false ]] || fitpilot_die "--backend-only and --web-only cannot be used together"

cd "$root"
if [[ $web_only == false ]]; then
  printf '%s\n' '[quality] Maven backend'
  mvn --batch-mode --no-transfer-progress clean verify || fitpilot_die "Maven quality gate failed"
fi
if [[ $backend_only == false ]]; then
  cd "$root/web"
  if [[ $skip_install == false ]]; then
    printf '%s\n' '[quality] Install locked Web dependencies'
    npm ci || fitpilot_die "npm ci failed"
  fi
  if [[ $skip_browser_install == false ]]; then
    browser_arguments=(playwright install chromium)
    [[ ${CI-} != true ]] || browser_arguments+=(--with-deps)
    npx "${browser_arguments[@]}" || fitpilot_die "Playwright Chromium install failed"
  fi
  printf '%s\n' '[quality] Web checks'
  npm run quality || fitpilot_die "Web quality gate failed"
fi
printf '%s\n' 'QUALITY_GATE=PASS'
