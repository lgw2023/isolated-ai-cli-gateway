#!/bin/sh

set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
runtime_dir=${OPENCODE_QA_RUNTIME_DIR:-"$script_dir/.opencode-qa-runtime"}
opencode_bin=${OPENCODE_BIN:-"$HOME/.opencode/bin/opencode"}
server_username=${OPENCODE_SERVER_USERNAME:-opencode}
server_host=${OPENCODE_HOST_BIND:-127.0.0.1}
server_port=${OPENCODE_HOST_PORT:-4096}
server_workdir=${OPENCODE_HOST_WORKDIR:-/tmp/opencode-qa-work}
sampler_config=${OPENCODE_SAMPLER_CONFIG:-"$script_dir/opencode-sampler-config.json"}
password_file="$runtime_dir/server-password"
api_key_file="$runtime_dir/api-key"
env_file="$runtime_dir/docker.env"
pid_file="$runtime_dir/opencode.pid"
log_file="$runtime_dir/opencode.log"

usage() {
  cat <<'EOF'
Usage: ./opencode-host.sh <command>

Commands:
  start       Start native macOS OpenCode as a password-protected server
  stop        Stop the server started by this script
  restart     Stop and start the server
  status      Show process and HTTP health
  logs        Follow the host OpenCode server log
  env-file    Print the Docker env-file path
  api-key     Print the generated outer OpenAI-compatible API bearer key
  password    Print the OpenCode server password (legacy alias)
  server-password
              Print the OpenCode server Basic Auth password

Optional environment variables:
  OPENCODE_BIN                 Native macOS binary path
  OPENCODE_HOST_BIND           Listener address (default 127.0.0.1)
  OPENCODE_HOST_PORT           Listener port (default 4096)
  OPENCODE_HOST_WORKDIR        Server working directory (default /tmp/opencode-qa-work)
  OPENCODE_SAMPLER_CONFIG      Dedicated sampler config (default project config)
  OPENCODE_QA_RUNTIME_DIR      PID/log/password directory

The script intentionally does not override HOME or XDG variables. OpenCode
therefore uses the current macOS user's normal configuration, credentials,
database, logs, plugins, and caches.
EOF
}

is_running() {
  [ -f "$pid_file" ] || return 1
  pid=$(sed -n '1p' "$pid_file")
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  process_command=$(ps -p "$pid" -o command= 2>/dev/null || true)
  case "$process_command" in
    *"$opencode_bin"*" serve "*) return 0 ;;
    *) return 1 ;;
  esac
}

ensure_runtime() {
  umask 077
  mkdir -p "$runtime_dir"
  if [ ! -s "$password_file" ]; then
    openssl rand -hex 32 >"$password_file"
    chmod 600 "$password_file"
  fi
  if [ ! -s "$api_key_file" ]; then
    openssl rand -hex 32 >"$api_key_file"
    chmod 600 "$api_key_file"
  fi
  password=$(sed -n '1p' "$password_file")
  api_key=$(sed -n '1p' "$api_key_file")
  {
    printf 'OPENCODE_BASE_URL=http://host.docker.internal:%s\n' "$server_port"
    printf 'OPENCODE_SERVER_USERNAME=%s\n' "$server_username"
    printf 'OPENCODE_SERVER_PASSWORD=%s\n' "$password"
    printf 'OPENCODE_QA_API_KEY=%s\n' "$api_key"
    printf 'OPENCODE_QA_MODEL=opencode-go/qwen3.7-plus\n'
    printf 'OPENCODE_QA_AGENT=chat-sampler\n'
  } >"$env_file"
  chmod 600 "$env_file"
}

health() {
  password=$(sed -n '1p' "$password_file")
  curl -fsS --max-time 2 \
    -u "$server_username:$password" \
    "http://127.0.0.1:$server_port/global/health"
}

start_server() {
  if is_running; then
    ensure_runtime
    printf 'OpenCode host server is already running (pid %s).\n' "$(sed -n '1p' "$pid_file")"
    return
  fi
  if [ ! -x "$opencode_bin" ]; then
    printf 'OpenCode binary is missing or not executable: %s\n' "$opencode_bin" >&2
    exit 1
  fi
  if [ ! -f "$sampler_config" ]; then
    printf 'OpenCode sampler config is missing: %s\n' "$sampler_config" >&2
    exit 1
  fi
  ensure_runtime
  mkdir -p "$server_workdir"
  password=$(sed -n '1p' "$password_file")
  (
    cd "$server_workdir"
    nohup env \
      OPENCODE_SERVER_USERNAME="$server_username" \
      OPENCODE_SERVER_PASSWORD="$password" \
      OPENCODE_CONFIG="$sampler_config" \
      "$opencode_bin" serve \
        --hostname "$server_host" \
        --port "$server_port" \
        >>"$log_file" 2>&1 &
    printf '%s\n' "$!" >"$pid_file"
  )

  attempt=0
  while [ "$attempt" -lt 80 ]; do
    if health >/dev/null 2>&1; then
      printf 'OpenCode host server ready: http://127.0.0.1:%s (pid %s)\n' \
        "$server_port" "$(sed -n '1p' "$pid_file")"
      printf 'Docker env file: %s\n' "$env_file"
      return
    fi
    if ! is_running; then
      printf 'OpenCode host server exited during startup. See %s\n' "$log_file" >&2
      exit 1
    fi
    attempt=$((attempt + 1))
    sleep 0.25
  done
  printf 'OpenCode host server did not become healthy. See %s\n' "$log_file" >&2
  exit 1
}

stop_server() {
  if ! is_running; then
    rm -f "$pid_file"
    printf 'OpenCode host server is not running.\n'
    return
  fi
  pid=$(sed -n '1p' "$pid_file")
  kill "$pid"
  attempt=0
  while kill -0 "$pid" 2>/dev/null && [ "$attempt" -lt 40 ]; do
    attempt=$((attempt + 1))
    sleep 0.25
  done
  if kill -0 "$pid" 2>/dev/null; then
    printf 'OpenCode host server did not stop within 10 seconds (pid %s).\n' "$pid" >&2
    exit 1
  fi
  rm -f "$pid_file"
  printf 'OpenCode host server stopped.\n'
}

status_server() {
  if ! is_running; then
    printf 'process: stopped\n'
    exit 1
  fi
  printf 'process: running (pid %s)\n' "$(sed -n '1p' "$pid_file")"
  if health; then
    printf '\nhttp: healthy\n'
  else
    printf 'http: unhealthy\n' >&2
    exit 1
  fi
}

command=${1:-help}
case "$command" in
  start)
    start_server
    ;;
  stop)
    stop_server
    ;;
  restart)
    stop_server
    start_server
    ;;
  status)
    status_server
    ;;
  logs)
    umask 077
    mkdir -p "$runtime_dir"
    touch "$log_file"
    exec tail -n 100 -f "$log_file"
    ;;
  env-file)
    if [ ! -s "$env_file" ]; then
      ensure_runtime
    fi
    printf '%s\n' "$env_file"
    ;;
  api-key)
    if [ ! -s "$api_key_file" ]; then
      ensure_runtime
    fi
    sed -n '1p' "$api_key_file"
    ;;
  password|server-password)
    if [ ! -s "$password_file" ]; then
      ensure_runtime
    fi
    sed -n '1p' "$password_file"
    ;;
  help|-h|--help)
    usage
    ;;
  *)
    printf 'Unknown command: %s\n' "$command" >&2
    usage >&2
    exit 2
    ;;
esac
