#!/bin/sh

set -eu

script_dir=$(CDPATH= cd "$(dirname "$0")" && pwd)
accounts_root=${QA_ACCOUNT_LANES_ROOT:-"$HOME/.local/share/codex-qa/account-lanes"}
opencode_bin=${OPENCODE_BIN:-"$HOME/.opencode/bin/opencode"}
clean_path=${QA_ACCOUNT_LANES_PATH:-"$HOME/.opencode/bin:/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin:/usr/sbin:/sbin"}
host_user=${USER:-$(id -un)}
host_lang=${LANG:-en_US.UTF-8}

usage() {
  cat <<'EOF'
Usage: ./qa-account-lanes.sh <command> [account-a|account-b|all]

Commands:
  init [account]             Create only the new account volumes/directories/keys
  codex-login <account>      Device-login Codex into the account's private volume
  opencode-login <account>   Save an OpenCode Go API key in the private HOME/XDG tree
  opencode-relogin <account> Replace that account's OpenCode Go key, then restart its host
  codex-start <account>      Start the account's Codex CLI and API containers
  opencode-start <account>   Start the account's OpenCode host and API container
  start <account>            Start both Codex and OpenCode for one account
  stop <account>             Stop only that account's containers/processes
  status [account]           Show non-secret status; default is all accounts
  codex-api-key <account>    Print the account's Codex gateway bearer key
  opencode-api-key <account> Print the account's OpenCode gateway bearer key
  opencode-env <account>     Print the account's private Docker env-file path

Accounts and ports:
  account-a (account-a@example.com):
    Codex tested default gpt-5.6-sol, API 127.0.0.1:18010
    OpenCode Go tested default opencode-go/qwen3.7-plus, host 14097, API 127.0.0.1:18012
  account-b (account-b@example.com):
    Codex tested default gpt-5.6-sol, API 127.0.0.1:18011
    OpenCode Go tested default opencode-go/qwen3.7-plus, host 14098, API 127.0.0.1:18013

Current model catalog: 6 Codex models and 18 OpenCode Go models per account.
See multi-account-qa-usage.md for the complete account-by-model matrix and
the safe refresh command. Catalog visibility is not per-model invocation proof.

The existing default containers, volumes, runtime directory, and ports are
never used or changed by this script. Resource names use the account email
prefixes, never the full email addresses.
EOF
}

die() {
  printf 'qa-account-lanes: %s\n' "$*" >&2
  exit 1
}

require_account() {
  account_prefix=${1:-}
  case "$account_prefix" in
    account-a)
      codex_api_port=18010
      opencode_host_port=14097
      opencode_api_port=18012
      ;;
    account-b)
      codex_api_port=18011
      opencode_host_port=14098
      opencode_api_port=18013
      ;;
    *)
      die "account must be account-a or account-b"
      ;;
  esac

  account_root="$accounts_root/$account_prefix"
  opencode_root="$account_root/opencode"
  opencode_home="$opencode_root/home"
  opencode_config_home="$opencode_root/xdg-config"
  opencode_data_home="$opencode_root/xdg-data"
  opencode_cache_home="$opencode_root/xdg-cache"
  opencode_state_home="$opencode_root/xdg-state"
  opencode_tmpdir="$opencode_root/tmp"
  opencode_runtime_dir="$opencode_root/runtime"
  opencode_workdir="$opencode_root/work"
  opencode_sampler_dir="$opencode_root/sampler"
  opencode_sampler_config="$opencode_sampler_dir/opencode-sampler-config.json"
  opencode_host_runner="$opencode_runtime_dir/opencode-lane-host.sh"
  opencode_auth_file="$opencode_data_home/opencode/auth.json"
  opencode_launch_label="com.codexqa.codex-qa.opencode-$account_prefix"
  opencode_launch_plist="$HOME/Library/LaunchAgents/$opencode_launch_label.plist"

  codex_auth_volume="codex-qa-auth-$account_prefix"
  codex_key_volume="codex-qa-api-key-$account_prefix"
  codex_cli_container="codex-qa-$account_prefix"
  codex_api_container="codex-qa-api-$account_prefix"
  opencode_api_container="opencode-qa-api-$account_prefix"
}

require_command() {
  command -v "$1" >/dev/null 2>&1 || die "required command is missing: $1"
}

require_image() {
  docker image inspect "$1" >/dev/null 2>&1 || die "required Docker image is missing: $1"
}

ensure_opencode_dirs() {
  umask 077
  mkdir -p \
    "$opencode_home" \
    "$opencode_config_home" \
    "$opencode_data_home" \
    "$opencode_cache_home" \
    "$opencode_state_home" \
    "$opencode_tmpdir" \
    "$opencode_runtime_dir" \
    "$opencode_workdir" \
    "$opencode_sampler_dir"
  chmod 700 "$account_root" "$opencode_root" \
    "$opencode_home" "$opencode_config_home" "$opencode_data_home" \
    "$opencode_cache_home" "$opencode_state_home" "$opencode_tmpdir" \
    "$opencode_runtime_dir" "$opencode_workdir" "$opencode_sampler_dir"
}

run_opencode_clean() {
  ensure_opencode_dirs
  env -i \
    HOME="$opencode_home" \
    USER="$host_user" \
    LOGNAME="$host_user" \
    PATH="$clean_path" \
    LANG="$host_lang" \
    TERM="${TERM:-xterm-256color}" \
    TMPDIR="$opencode_tmpdir" \
    XDG_CONFIG_HOME="$opencode_config_home" \
    XDG_DATA_HOME="$opencode_data_home" \
    XDG_CACHE_HOME="$opencode_cache_home" \
    XDG_STATE_HOME="$opencode_state_home" \
    OPENCODE_BIN="$opencode_bin" \
    OPENCODE_HOST_PORT="$opencode_host_port" \
    OPENCODE_HOST_WORKDIR="$opencode_workdir" \
    OPENCODE_QA_RUNTIME_DIR="$opencode_runtime_dir" \
    OPENCODE_SAMPLER_CONFIG="$script_dir/opencode-sampler-config.json" \
    "$@"
}

run_opencode_host() {
  run_opencode_clean "$script_dir/opencode-host.sh" "$@"
}

opencode_health() {
  [ -s "$opencode_runtime_dir/server-password" ] || return 1
  server_password=$(sed -n '1p' "$opencode_runtime_dir/server-password")
  curl -fsS --max-time 2 \
    -u "opencode:$server_password" \
    "http://127.0.0.1:$opencode_host_port/global/health" \
    >/dev/null 2>&1
}

launch_domain() {
  printf 'gui/%s' "$(id -u)"
}

opencode_launch_loaded() {
  launchctl print "$(launch_domain)/$opencode_launch_label" >/dev/null 2>&1
}

ensure_opencode_launch_plist() {
  ensure_opencode_dirs
  mkdir -p "$HOME/Library/LaunchAgents"
  install -m 700 "$script_dir/opencode-lane-host.sh" "$opencode_host_runner"
  install -m 600 "$script_dir/opencode-sampler-config.json" "$opencode_sampler_config"
  install -m 600 "$script_dir/opencode-chat-sampler-prompt.txt" \
    "$opencode_sampler_dir/opencode-chat-sampler-prompt.txt"
  plutil -create xml1 "$opencode_launch_plist"
  plutil -insert Label -string "$opencode_launch_label" "$opencode_launch_plist"
  plutil -insert ProgramArguments -array "$opencode_launch_plist"
  plutil -insert ProgramArguments.0 -string "$opencode_host_runner" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables -dictionary "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_HOME -string "$opencode_home" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_CONFIG_HOME -string "$opencode_config_home" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_DATA_HOME -string "$opencode_data_home" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_CACHE_HOME -string "$opencode_cache_home" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_STATE_HOME -string "$opencode_state_home" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_TMPDIR -string "$opencode_tmpdir" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_RUNTIME_DIR -string "$opencode_runtime_dir" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_WORKDIR -string "$opencode_workdir" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_BIN -string "$opencode_bin" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_PORT -string "$opencode_host_port" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_SAMPLER_CONFIG -string "$opencode_sampler_config" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_USER -string "$host_user" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_PATH -string "$clean_path" "$opencode_launch_plist"
  plutil -insert EnvironmentVariables.OPENCODE_ACCOUNT_LANG -string "$host_lang" "$opencode_launch_plist"
  plutil -insert WorkingDirectory -string "$opencode_workdir" "$opencode_launch_plist"
  plutil -insert StandardOutPath -string "$opencode_runtime_dir/opencode.log" "$opencode_launch_plist"
  plutil -insert StandardErrorPath -string "$opencode_runtime_dir/opencode.log" "$opencode_launch_plist"
  plutil -insert RunAtLoad -bool true "$opencode_launch_plist"
  plutil -insert KeepAlive -bool true "$opencode_launch_plist"
  plutil -insert ProcessType -string Interactive "$opencode_launch_plist"
  plutil -insert ThrottleInterval -integer 5 "$opencode_launch_plist"
  chmod 600 "$opencode_launch_plist"
  plutil -lint "$opencode_launch_plist" >/dev/null
}

start_opencode_host() {
  run_opencode_host env-file >/dev/null
  ensure_opencode_launch_plist
  launchctl enable "$(launch_domain)/$opencode_launch_label"
  if opencode_launch_loaded; then
    if opencode_health; then
      printf 'OpenCode account %s host is already running on 127.0.0.1:%s.\n' "$account_prefix" "$opencode_host_port"
      return
    fi
    launchctl bootout "$(launch_domain)/$opencode_launch_label"
  fi
  launchctl bootstrap "$(launch_domain)" "$opencode_launch_plist"

  attempt=0
  while [ "$attempt" -lt 80 ]; do
    if opencode_health; then
      printf 'OpenCode account %s host ready: http://127.0.0.1:%s\n' "$account_prefix" "$opencode_host_port"
      return
    fi
    attempt=$((attempt + 1))
    sleep 0.25
  done
  die "OpenCode account $account_prefix host did not become healthy; see $opencode_runtime_dir/opencode.log"
}

stop_opencode_host() {
  if opencode_launch_loaded; then
    launchctl bootout "$(launch_domain)/$opencode_launch_label"
    printf 'OpenCode account %s host stopped.\n' "$account_prefix"
  else
    printf 'OpenCode account %s host is already stopped.\n' "$account_prefix"
  fi
  launchctl disable "$(launch_domain)/$opencode_launch_label"
}

volume_exists() {
  docker volume inspect "$1" >/dev/null 2>&1
}

volume_has_file() {
  volume_name=$1
  file_path=$2
  image_name=$3
  volume_exists "$volume_name" || return 1
  docker run --rm \
    -v "$volume_name:/state:ro" \
    --entrypoint sh \
    "$image_name" \
    -c "test -s /state/$file_path" \
    >/dev/null 2>&1
}

codex_auth_ready() {
  volume_has_file "$codex_auth_volume" auth.json codex-qa:minimal
}

codex_key_ready() {
  volume_has_file "$codex_key_volume" api-key codex-qa:api
}

ensure_codex_resources() {
  require_image codex-qa:minimal
  require_image codex-qa:api
  docker volume create "$codex_auth_volume" >/dev/null
  docker volume create "$codex_key_volume" >/dev/null
  if ! codex_key_ready; then
    docker run --rm \
      -v "$codex_key_volume:/key" \
      --entrypoint sh \
      codex-qa:api \
      -c 'set -eu; umask 077; od -An -N32 -tx1 /dev/urandom | tr -d " \n" > /key/api-key; chmod 600 /key/api-key'
  fi
}

init_account() {
  require_account "$1"
  ensure_codex_resources
  ensure_opencode_dirs
  run_opencode_host env-file >/dev/null
  printf 'account %s initialized (no account login was performed)\n' "$account_prefix"
}

codex_login() {
  require_account "$1"
  ensure_codex_resources
  if codex_auth_ready; then
    die "$codex_auth_volume already contains auth.json; refusing to overwrite it"
  fi
  printf 'Starting Codex device login for isolated account %s.\n' "$account_prefix"
  printf 'Select the matching account in the browser.\n'
  docker run --rm -it \
    --read-only \
    --tmpfs /codex-home:rw,nosuid,nodev,size=256m,mode=700 \
    --tmpfs /tmp:rw,nosuid,nodev,size=64m,mode=1777 \
    -e CODEX_HOME=/codex-home \
    -v "$codex_auth_volume:/auth" \
    --entrypoint sh \
    codex-qa:minimal \
    -c 'set -eu; codex login --device-auth; test -s /codex-home/auth.json; install -m 600 /codex-home/auth.json /auth/auth.json'
  codex_auth_ready || die "Codex login finished without a readable auth.json"
  printf 'Codex account %s authentication saved in %s.\n' "$account_prefix" "$codex_auth_volume"
}

opencode_login() {
  require_account "$1"
  replace_existing=${2:-no}
  [ -x "$opencode_bin" ] || die "OpenCode binary is missing or not executable: $opencode_bin"
  ensure_opencode_dirs
  if [ -s "$opencode_auth_file" ] && [ "$replace_existing" != yes ]; then
    die "account $account_prefix already contains OpenCode credentials; refusing to overwrite them"
  fi
  host_was_loaded=no
  if opencode_launch_loaded; then
    host_was_loaded=yes
  fi
  printf 'Starting OpenCode Go API-key login for isolated account %s.\n' "$account_prefix"
  printf 'Paste the key for this account; input is handled by OpenCode.\n'
  run_opencode_clean "$opencode_bin" auth login --pure --provider 'OpenCode Go'
  [ -s "$opencode_auth_file" ] || die "OpenCode login finished without an isolated auth.json"
  printf 'OpenCode account %s authentication saved under its private XDG data directory.\n' "$account_prefix"
  run_opencode_clean "$opencode_bin" auth list --pure
  if [ "$host_was_loaded" = yes ]; then
    launchctl kickstart -k "$(launch_domain)/$opencode_launch_label"
    attempt=0
    while [ "$attempt" -lt 80 ]; do
      if opencode_health; then
        printf 'OpenCode account %s host restarted with the updated credential.\n' "$account_prefix"
        return
      fi
      attempt=$((attempt + 1))
      sleep 0.25
    done
    die "OpenCode account $account_prefix host did not recover after credential replacement"
  fi
}

container_exists() {
  docker container inspect "$1" >/dev/null 2>&1
}

container_running() {
  [ "$(docker container inspect -f '{{.State.Running}}' "$1" 2>/dev/null || true)" = true ]
}

check_account_container() {
  container_name=$1
  expected_role=$2
  actual_account=$(docker container inspect -f '{{index .Config.Labels "codex-qa.account-prefix"}}' "$container_name" 2>/dev/null || true)
  actual_role=$(docker container inspect -f '{{index .Config.Labels "codex-qa.account-role"}}' "$container_name" 2>/dev/null || true)
  [ "$actual_account" = "$account_prefix" ] && [ "$actual_role" = "$expected_role" ] \
    || die "container name collision: $container_name is not this script's account $account_prefix $expected_role container"
}

start_existing_container() {
  container_name=$1
  expected_role=$2
  if ! container_exists "$container_name"; then
    return 1
  fi
  check_account_container "$container_name" "$expected_role"
  if container_running "$container_name"; then
    printf '%s is already running.\n' "$container_name"
  else
    docker start "$container_name" >/dev/null
    printf '%s started.\n' "$container_name"
  fi
  return 0
}

wait_for_health() {
  url=$1
  label=$2
  attempt=0
  while [ "$attempt" -lt 40 ]; do
    if curl -fsS --max-time 2 "$url" >/dev/null 2>&1; then
      printf '%s healthy: %s\n' "$label" "$url"
      return 0
    fi
    attempt=$((attempt + 1))
    sleep 0.5
  done
  die "$label did not become healthy: $url"
}

codex_start() {
  require_account "$1"
  ensure_codex_resources
  codex_auth_ready || die "Codex account $account_prefix is not logged in; run codex-login $account_prefix first"

  if ! start_existing_container "$codex_cli_container" codex-cli; then
    docker run -d \
      --name "$codex_cli_container" \
      --label "codex-qa.account-prefix=$account_prefix" \
      --label 'codex-qa.account-role=codex-cli' \
      --restart unless-stopped \
      --read-only \
      --tmpfs /codex-home:rw,nosuid,nodev,size=256m,mode=700 \
      --tmpfs /work:rw,nosuid,nodev,size=128m,mode=700 \
      --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777 \
      --workdir /work \
      -e CODEX_HOME=/codex-home \
      -v "$codex_auth_volume:/auth:ro" \
      --entrypoint sh \
      codex-qa:minimal \
      -c 'set -eu; install -m 600 /auth/auth.json /codex-home/auth.json; exec sleep infinity' \
      >/dev/null
    printf '%s created and started.\n' "$codex_cli_container"
  fi

  if ! start_existing_container "$codex_api_container" codex-api; then
    docker run -d \
      --name "$codex_api_container" \
      --label "codex-qa.account-prefix=$account_prefix" \
      --label 'codex-qa.account-role=codex-api' \
      --restart unless-stopped \
      --init \
      --read-only \
      --tmpfs /codex-home:rw,nosuid,nodev,size=256m,mode=700 \
      --tmpfs /work:rw,nosuid,nodev,size=128m,mode=700 \
      --tmpfs /tmp:rw,nosuid,nodev,size=128m,mode=1777 \
      --workdir /work \
      -e CODEX_HOME=/codex-home \
      -e CODEX_QA_API_KEY_FILE=/api-key/api-key \
      -e CODEX_API_MAX_CONCURRENCY=5 \
      -v "$codex_auth_volume:/auth:ro" \
      -v "$codex_key_volume:/api-key:ro" \
      -p "127.0.0.1:$codex_api_port:8000" \
      codex-qa:api \
      >/dev/null
    printf '%s created and started.\n' "$codex_api_container"
  fi
  wait_for_health "http://127.0.0.1:$codex_api_port/healthz" "$codex_api_container"
}

opencode_start() {
  require_account "$1"
  require_image opencode-qa:api
  [ -x "$opencode_bin" ] || die "OpenCode binary is missing or not executable: $opencode_bin"
  [ -s "$opencode_auth_file" ] || die "OpenCode account $account_prefix is not logged in; run opencode-login $account_prefix first"
  start_opencode_host
  opencode_env_file=$(run_opencode_host env-file)

  if ! start_existing_container "$opencode_api_container" opencode-api; then
    docker run -d \
      --name "$opencode_api_container" \
      --label "codex-qa.account-prefix=$account_prefix" \
      --label 'codex-qa.account-role=opencode-api' \
      --restart unless-stopped \
      --init \
      --read-only \
      --tmpfs /tmp:rw,nosuid,nodev,size=64m,mode=1777 \
      --env-file "$opencode_env_file" \
      -e OPENCODE_API_MAX_CONCURRENCY=5 \
      -p "127.0.0.1:$opencode_api_port:8001" \
      opencode-qa:api \
      >/dev/null
    printf '%s created and started.\n' "$opencode_api_container"
  fi
  wait_for_health "http://127.0.0.1:$opencode_api_port/healthz" "$opencode_api_container"
}

stop_account_container() {
  container_name=$1
  expected_role=$2
  if ! container_exists "$container_name"; then
    printf '%s does not exist.\n' "$container_name"
    return
  fi
  check_account_container "$container_name" "$expected_role"
  if container_running "$container_name"; then
    docker stop "$container_name" >/dev/null
    printf '%s stopped.\n' "$container_name"
  else
    printf '%s is already stopped.\n' "$container_name"
  fi
}

stop_account() {
  require_account "$1"
  stop_account_container "$codex_cli_container" codex-cli
  stop_account_container "$codex_api_container" codex-api
  stop_account_container "$opencode_api_container" opencode-api
  stop_opencode_host
}

container_state() {
  container_name=$1
  if ! container_exists "$container_name"; then
    printf 'absent'
  else
    docker container inspect -f '{{.State.Status}}' "$container_name"
  fi
}

status_account() {
  require_account "$1"
  printf '\nAccount %s\n' "$account_prefix"
  if codex_auth_ready; then
    printf '  Codex auth: ready (%s)\n' "$codex_auth_volume"
  else
    printf '  Codex auth: not logged in (%s)\n' "$codex_auth_volume"
  fi
  printf '  Codex CLI: %s (%s)\n' "$(container_state "$codex_cli_container")" "$codex_cli_container"
  printf '  Codex API: %s (%s, 127.0.0.1:%s)\n' \
    "$(container_state "$codex_api_container")" "$codex_api_container" "$codex_api_port"

  if [ -s "$opencode_auth_file" ]; then
    printf '  OpenCode auth: ready (private HOME/XDG)\n'
  else
    printf '  OpenCode auth: not logged in (private HOME/XDG)\n'
  fi
  if opencode_launch_loaded && opencode_health; then
    printf '  OpenCode host: running (127.0.0.1:%s)\n' "$opencode_host_port"
  elif opencode_launch_loaded; then
    printf '  OpenCode host: loaded but unhealthy (127.0.0.1:%s)\n' "$opencode_host_port"
  else
    printf '  OpenCode host: stopped (127.0.0.1:%s)\n' "$opencode_host_port"
  fi
  printf '  OpenCode API: %s (%s, 127.0.0.1:%s)\n' \
    "$(container_state "$opencode_api_container")" "$opencode_api_container" "$opencode_api_port"
}

print_codex_key() {
  require_account "$1"
  codex_key_ready || die "Codex API key is missing; run init $account_prefix"
  docker run --rm \
    -v "$codex_key_volume:/key:ro" \
    --entrypoint sh \
    codex-qa:api \
    -c 'cat /key/api-key'
}

print_opencode_key() {
  require_account "$1"
  run_opencode_host api-key
}

print_opencode_env() {
  require_account "$1"
  run_opencode_host env-file
}

command_name=${1:-help}
account_arg=${2:-}
require_command docker
require_command curl
require_command launchctl
require_command plutil

case "$command_name" in
  init)
    case "${account_arg:-all}" in
      all)
        init_account account-a
        init_account account-b
        ;;
      account-a|account-b)
        init_account "$account_arg"
        ;;
      *) die "init account must be account-a, account-b, or all" ;;
    esac
    ;;
  codex-login)
    codex_login "$account_arg"
    ;;
  opencode-login)
    opencode_login "$account_arg"
    ;;
  opencode-relogin)
    opencode_login "$account_arg" yes
    ;;
  codex-start)
    codex_start "$account_arg"
    ;;
  opencode-start)
    opencode_start "$account_arg"
    ;;
  start)
    codex_start "$account_arg"
    opencode_start "$account_arg"
    ;;
  stop)
    stop_account "$account_arg"
    ;;
  status)
    case "${account_arg:-all}" in
      all)
        status_account account-a
        status_account account-b
        ;;
      account-a|account-b)
        status_account "$account_arg"
        ;;
      *) die "status account must be account-a, account-b, or all" ;;
    esac
    ;;
  codex-api-key)
    print_codex_key "$account_arg"
    ;;
  opencode-api-key)
    print_opencode_key "$account_arg"
    ;;
  opencode-env)
    print_opencode_env "$account_arg"
    ;;
  help|-h|--help)
    usage
    ;;
  *)
    printf 'Unknown command: %s\n' "$command_name" >&2
    usage >&2
    exit 2
    ;;
esac
