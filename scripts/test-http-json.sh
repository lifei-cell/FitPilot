#!/usr/bin/env bash
set -Eeuo pipefail
root=$(cd -- "$(dirname -- "${BASH_SOURCE[0]}")/.." && pwd)
# shellcheck source=lib/common.sh
source "$root/scripts/lib/common.sh"
temporary=$(mktemp -d)
server_pid=
cleanup() {
  local status=$?
  trap - EXIT INT TERM
  if [[ -n $server_pid ]]; then kill "$server_pid" 2>/dev/null || true; wait "$server_pid" 2>/dev/null || true; fi
  rm -rf -- "$temporary"
  exit "$status"
}
trap cleanup EXIT INT TERM
python3 -I - "$temporary" <<'PY' &
import http.server
import json
import pathlib
import sys

root = pathlib.Path(sys.argv[1])
class Handler(http.server.BaseHTTPRequestHandler):
    def do_POST(self):
        body = self.rfile.read(int(self.headers.get("Content-Length", 0)))
        (root / "headers.json").write_text(json.dumps({
            "auth": self.headers.get("Authorization"),
            "body": json.loads(body),
        }))
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.end_headers()
        self.wfile.write(b'{"code":0}')
    def log_message(self, *args):
        pass

server = http.server.HTTPServer(("127.0.0.1", 0), Handler)
(root / "port").write_text(str(server.server_port))
server.handle_request()
PY
server_pid=$!
for ((attempt = 0; attempt < 100; attempt++)); do
  [[ -f $temporary/port ]] && break
  sleep 0.05
done
[[ -f $temporary/port ]] || fitpilot_die 'loopback HTTP fixture did not start'
port=$(<"$temporary/port")
fitpilot_http_json POST "http://127.0.0.1:$port" '{"value":"中文 & value"}' 'secret-token' >"$temporary/response"
wait "$server_pid"
server_pid=
jq -e '.auth == "Bearer secret-token" and .body.value == "中文 & value"' "$temporary/headers.json" >/dev/null
jq -e '.code == 0' "$temporary/response" >/dev/null
status=0
fitpilot_http_json POST 'http://127.0.0.1:1' '{}' $'bad\ntoken' >/dev/null 2>&1 || status=$?
((status != 0))
printf '%s\n' 'HTTP_JSON_REGRESSION=PASS'
