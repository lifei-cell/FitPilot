#!/usr/bin/env bash
set -Eeuo pipefail

script_dir=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")" && pwd)
repo=$(cd -- "$script_dir/../.." && pwd)
# shellcheck source=../lib/common.sh
source "$repo/scripts/lib/common.sh"

usage() {
  cat <<'EOF'
Usage: seed-demo-data.sh [--compose-file PATH]

Seed the FitPilot demo account through the PostgreSQL compose service.

Options:
  --compose-file PATH  Compose file, relative to the repository root unless absolute
                       (default: docker-compose.yml)
  -h, --help           Show this help
EOF
}

compose_file=docker-compose.yml
while (($#)); do
  case $1 in
    --compose-file)
      fitpilot_require_option_value "$1" "${2-}"
      compose_file=$2
      shift 2
      ;;
    -h|--help)
      usage
      exit 0
      ;;
    *)
      fitpilot_die "unknown option: $1"
      ;;
  esac
done

fitpilot_require_command docker
environment_path=$repo/.env
seed_path=$script_dir/seed-demo-data.sql
[[ -f $environment_path ]] || fitpilot_die ".env is required. Copy .env.example first."
[[ -f $seed_path ]] || fitpilot_die "Seed file is missing: $seed_path"

database=$(fitpilot_env_value "$environment_path" DB_NAME | tail -n 1)
username=$(fitpilot_env_value "$environment_path" DB_USERNAME | tail -n 1)
database=${database:-fitpilot}
username=${username:-fitpilot}

cd "$repo"
docker compose -f "$compose_file" exec -T postgres \
  psql -v ON_ERROR_STOP=1 -U "$username" -d "$database" <"$seed_path"
printf 'Demo data is ready. Login: demo_athlete / FitPilotDemo2026!\n'
