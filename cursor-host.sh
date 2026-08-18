#!/bin/sh

set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
runtime_dir=${CURSOR_QA_RUNTIME_DIR:-"$script_dir/.cursor-qa-runtime"}
cursor_bin=${CURSOR_BIN:-"$HOME/.local/bin/agent"}
node_bin=${CURSOR_HOST_NODE_BIN:-$(command -v node || true)}
server_host=${CURSOR_HOST_BIND:-127.0.0.1}
server_port=${CURSOR_HOST_PORT:-4100}
server_workdir=${CURSOR_HOST_WORKDIR:-/tmp/cursor-qa-work}
default_model=${CURSOR_QA_MODEL:-auto}
default_mode=${CURSOR_QA_MODE:-ask}
token_file="$runtime_dir/host-token"
api_key_file="$runtime_dir/api-key"
env_file="$runtime_dir/docker.env"
pid_file="$runtime_dir/cursor-host.pid"
log_file="$runtime_dir/cursor-host.log"

usage() {
  cat <<'EOF'
Usage: ./cursor-host.sh <command>

Commands:
  start       Start the native macOS Cursor CLI proxy
  stop        Stop the proxy started by this script
  restart     Stop and start the proxy
  status      Show process and HTTP health
  logs        Follow the proxy log
  env-file    Print the Docker env-file path
  api-key     Print the generated outer OpenAI-compatible API bearer key
  host-token  Print the internal container-to-host bearer token

Optional environment variables:
  CURSOR_BIN                  Native macOS Cursor CLI path
  CURSOR_HOST_NODE_BIN        Native Node.js path
  CURSOR_HOST_BIND            Listener address (default 127.0.0.1)
  CURSOR_HOST_PORT            Listener port (default 4100)
  CURSOR_HOST_WORKDIR         Isolated empty workspace (default /tmp/cursor-qa-work)
  CURSOR_QA_MODEL             Default exact Cursor model id (default auto)
  CURSOR_QA_MODE              Read-only mode: ask or plan (default ask)
  CURSOR_QA_RUNTIME_DIR       PID/log/key directory

The proxy reuses the current macOS Cursor login. Every generated request uses
--print, --sandbox enabled, --trust, and --mode ask/plan. It never uses
--force or --yolo. The dedicated workspace also denies Read, Write, and Shell.
EOF
}

is_running() {
  [ -f "$pid_file" ] || return 1
  pid=$(sed -n '1p' "$pid_file")
  [ -n "$pid" ] || return 1
  kill -0 "$pid" 2>/dev/null || return 1
  process_command=$(ps -p "$pid" -o command= 2>/dev/null || true)
  case "$process_command" in
    *"cursor-host.js"*) return 0 ;;
    *) return 1 ;;
  esac
}

ensure_workspace() {
  if [ -L "$server_workdir" ]; then
    printf 'Cursor host workspace must not be a symlink: %s\n' "$server_workdir" >&2
    exit 1
  fi
  mkdir -p "$server_workdir/.cursor"
  chmod 700 "$server_workdir" "$server_workdir/.cursor"
  cat >"$server_workdir/.cursor/cli.json" <<'EOF'
{
  "permissions": {
    "allow": [],
    "deny": ["Shell(*)", "Read(**)", "Read(/**)", "Write(**)", "Write(/**)"]
  }
}
EOF
  chmod 600 "$server_workdir/.cursor/cli.json"
}

ensure_runtime() {
  umask 077
  mkdir -p "$runtime_dir"
  chmod 700 "$runtime_dir"
  ensure_workspace
  if [ ! -s "$token_file" ]; then
    openssl rand -hex 32 >"$token_file"
    chmod 600 "$token_file"
  fi
  if [ ! -s "$api_key_file" ]; then
    openssl rand -hex 32 >"$api_key_file"
    chmod 600 "$api_key_file"
  fi
  host_token=$(sed -n '1p' "$token_file")
  api_key=$(sed -n '1p' "$api_key_file")
  {
    printf 'CURSOR_BASE_URL=http://host.docker.internal:%s\n' "$server_port"
    printf 'CURSOR_HOST_TOKEN=%s\n' "$host_token"
    printf 'CURSOR_QA_API_KEY=%s\n' "$api_key"
    printf 'CURSOR_QA_MODEL=%s\n' "$default_model"
    printf 'CURSOR_QA_MODE=%s\n' "$default_mode"
  } >"$env_file"
  chmod 600 "$env_file"
}

health() {
  host_token=$(sed -n '1p' "$token_file")
  curl -fsS --max-time 3 \
    -H "Authorization: Bearer $host_token" \
    "http://127.0.0.1:$server_port/healthz"
}

start_server() {
  if is_running; then
    ensure_runtime
    printf 'Cursor host proxy is already running (pid %s).\n' "$(sed -n '1p' "$pid_file")"
    return
  fi
  [ -x "$cursor_bin" ] || {
    printf 'Cursor CLI is missing or not executable: %s\n' "$cursor_bin" >&2
    exit 1
  }
  [ -n "$node_bin" ] && [ -x "$node_bin" ] || {
    printf 'Native Node.js is required to run cursor-host.js.\n' >&2
    exit 1
  }
  [ -f "$script_dir/cursor-host.js" ] || {
    printf 'Cursor host proxy source is missing: %s\n' "$script_dir/cursor-host.js" >&2
    exit 1
  }
  if ! "$cursor_bin" status --format json >/dev/null 2>&1; then
    printf 'Cursor CLI is not authenticated; run %s login first.\n' "$cursor_bin" >&2
    exit 1
  fi
  ensure_runtime
  host_token=$(sed -n '1p' "$token_file")
  : >"$log_file"
  nohup env \
    CURSOR_BIN="$cursor_bin" \
    CURSOR_HOST_BIND="$server_host" \
    CURSOR_HOST_PORT="$server_port" \
    CURSOR_HOST_TOKEN="$host_token" \
    CURSOR_HOST_WORKDIR="$server_workdir" \
    CURSOR_QA_MODEL="$default_model" \
    CURSOR_QA_MODE="$default_mode" \
    "$node_bin" "$script_dir/cursor-host.js" \
    >>"$log_file" 2>&1 &
  printf '%s\n' "$!" >"$pid_file"

  attempt=0
  while [ "$attempt" -lt 80 ]; do
    if health >/dev/null 2>&1; then
      printf 'Cursor host proxy ready: http://127.0.0.1:%s (pid %s)\n' \
        "$server_port" "$(sed -n '1p' "$pid_file")"
      printf 'Docker env file: %s\n' "$env_file"
      return
    fi
    if ! is_running; then
      printf 'Cursor host proxy exited during startup. See %s\n' "$log_file" >&2
      exit 1
    fi
    attempt=$((attempt + 1))
    sleep 0.25
  done
  printf 'Cursor host proxy did not become healthy. See %s\n' "$log_file" >&2
  exit 1
}

stop_server() {
  if ! is_running; then
    rm -f "$pid_file"
    printf 'Cursor host proxy is not running.\n'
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
    printf 'Cursor host proxy did not stop within 10 seconds (pid %s).\n' "$pid" >&2
    exit 1
  fi
  rm -f "$pid_file"
  printf 'Cursor host proxy stopped.\n'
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
  start) start_server ;;
  stop) stop_server ;;
  restart) stop_server; start_server ;;
  status) status_server ;;
  logs)
    umask 077
    mkdir -p "$runtime_dir"
    touch "$log_file"
    exec tail -n 100 -f "$log_file"
    ;;
  env-file)
    [ -s "$env_file" ] || ensure_runtime
    printf '%s\n' "$env_file"
    ;;
  api-key)
    [ -s "$api_key_file" ] || ensure_runtime
    sed -n '1p' "$api_key_file"
    ;;
  host-token)
    [ -s "$token_file" ] || ensure_runtime
    sed -n '1p' "$token_file"
    ;;
  help|-h|--help) usage ;;
  *)
    printf 'Unknown command: %s\n' "$command" >&2
    usage >&2
    exit 2
    ;;
esac
