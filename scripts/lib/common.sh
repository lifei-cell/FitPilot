# Shared helpers for FitPilot Bash entry points. This file is sourced, not executed.

fitpilot_die() {
  printf 'ERROR: %s\n' "$*" >&2
  return 1
}

fitpilot_require_command() {
  command -v "$1" >/dev/null 2>&1 || fitpilot_die "required command not found: $1"
}

fitpilot_require_option_value() {
  if (($# < 2)) || [[ -z $2 || $2 == --* ]]; then
    fitpilot_die "$1 requires a value"
  fi
}

fitpilot_require_positive_integer() {
  [[ $2 =~ ^[1-9][0-9]*$ ]] || fitpilot_die "$1 must be a positive integer"
}

fitpilot_require_nonnegative_integer() {
  [[ $2 =~ ^[0-9]+$ ]] || fitpilot_die "$1 must be a non-negative integer"
}

fitpilot_require_run_id() {
  [[ $1 =~ ^[a-zA-Z0-9-]{3,80}$ ]] || fitpilot_die "Run ID must contain only letters, digits and hyphens (3-80 characters)."
}

fitpilot_run_id() {
  date -u +%Y%m%d-%H%M%S
}

fitpilot_timestamp() {
  date -u +%Y-%m-%dT%H:%M:%SZ
}

fitpilot_uuid() {
  cat /proc/sys/kernel/random/uuid
}

fitpilot_create_evidence_directory() {
  local path=$1
  [[ ! -e $path ]] || fitpilot_die "Evidence directory already exists: $path"
  mkdir -p "$path"
}

fitpilot_sha256() {
  sha256sum "$1" | cut -d' ' -f1 | tr '[:lower:]' '[:upper:]'
}

# Print only the requested KEY=value entry. Never evaluate the environment file.
fitpilot_env_value() {
  local file=$1 key=$2 line
  [[ -f $file ]] || return 0
  while IFS= read -r line || [[ -n $line ]]; do
    line=${line%$'\r'}
    if [[ $line =~ ^[[:space:]]*([^#=[:space:]]+)[[:space:]]*=(.*)$ ]] && [[ ${BASH_REMATCH[1]} == "$key" ]]; then
      printf '%s\n' "${BASH_REMATCH[2]}"
    fi
  done <"$file"
}

fitpilot_manifest_status() {
  local path=$1 status=$2 error=${3-}
  local temporary
  temporary=$(mktemp "${path}.XXXXXX")
  if [[ -n $error ]]; then
    jq --arg status "$status" --arg finishedAt "$(fitpilot_timestamp)" --arg error "$error" \
      '.status = $status | .finishedAt = $finishedAt | .error = $error' "$path" >"$temporary"
  else
    jq --arg status "$status" --arg finishedAt "$(fitpilot_timestamp)" \
      '.status = $status | .finishedAt = $finishedAt' "$path" >"$temporary"
  fi
  chmod 600 "$temporary"
  mv "$temporary" "$path"
}

# Emit a JSON object of SHA-256 hashes on stdout. Paths are passed as relative names.
fitpilot_hash_files() {
  local file json='{}'
  for file in "$@"; do
    json=$(jq --arg file "$file" --arg hash "$(fitpilot_sha256 "$file")" '. + {($file): $hash}' <<<"$json")
  done
  printf '%s\n' "$json"
}

# Query Prometheus with curl --get so PromQL is never interpreted by the shell.
fitpilot_prometheus_value() {
  local query=$1 response
  response=$(curl --silent --show-error --fail --max-time 5 --get \
    --data-urlencode "query=$query" http://127.0.0.1:9090/api/v1/query 2>/dev/null) || return 0
  jq -r '[.data.result[]?.value[1] | tonumber] | if length == 0 then null else max end' <<<"$response"
}

# Invoke curl and emit its JSON response. Tokens are supplied through an inherited
# configuration descriptor, not expanded into curl arguments or response logs.
fitpilot_http_json() {
  local method=$1 url=$2 body=${3-} token=${4-} token_header=${5:-Authorization: Bearer}
  local arguments=(--silent --show-error --fail-with-body --max-time 30 -X "$method" -H 'Accept: application/json')
  local header=''
  if [[ -n $token ]]; then
    [[ $token != *[$'\r\n"\\']* ]] || fitpilot_die "token contains unsupported header characters"
    if [[ $token_header == 'Authorization: Bearer' ]]; then
      header="Authorization: Bearer $token"
    else
      header="$token_header $token"
    fi
  fi
  if [[ -n $body ]]; then
    arguments+=(-H 'Content-Type: application/json' --data-binary "$body")
  fi
  local response status=0
  if [[ -n $header ]]; then
    response=$(curl --config <(printf 'header = "%s"\n' "$header") "${arguments[@]}" "$url" 2>&1) || status=$?
  else
    response=$(curl "${arguments[@]}" "$url" 2>&1) || status=$?
  fi
  if ((status != 0)); then
    printf '%s\n' "$response" >&2
    return "$status"
  fi
  jq -e . >/dev/null <<<"$response" || fitpilot_die "$method $url returned invalid JSON"
  printf '%s\n' "$response"
}
