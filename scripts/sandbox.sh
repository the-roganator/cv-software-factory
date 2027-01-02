#!/usr/bin/env bash
# Runs a tool in a job that holds a secret as a second user with no way to the secret: on GitHub's Linux runners the
# job's own user has sudo, and can read the environment any process it started was given, so a tool must not be it.
#
#     scripts/sandbox.sh [--read PATH]... [--write DIR]... [--env NAME]... [--timeout SECONDS] [--log] -- command...
#
# The command gets a /tmp of its own, its home, gone after it; the tools of scripts/locked-tools.sh; the system,
# read-only; of the runner's home, only what --read and --write name; the variables --env names; the network; and the
# caller's input and output. Whatever it leaves running is killed when it ends, or at systemd's timeout. --log is for
# output that goes to the step's log: GitHub obeys the commands printed there, and it lets only annotations through. A
# --write folder is the runner's again afterwards, with no link or special file left in it.
# docs/COMPONENTS/SECURITY-SCANNING.md#the-tools-sandbox says what this stops.
set -euo pipefail

user=factory-tools
tools=/opt/factory-tools
search="$tools/bin:/usr/local/bin:/usr/bin:/bin"
timeout=600
log=""
reads=()
writes=()
names=()
while [ $# -gt 0 ]; do
  case "$1" in
    --read) reads+=("$(realpath -- "$2")"); shift 2 ;;
    --write) writes+=("$(realpath -- "$2")"); shift 2 ;;
    --env) names+=("$2"); shift 2 ;;
    --timeout) timeout="$2"; shift 2 ;;
    --log) log=yes; shift ;;
    --) shift; break ;;
    *) echo "sandbox.sh: unknown option $1" >&2; exit 2 ;;
  esac
done
refuse() { echo "sandbox.sh: $1" >&2; exit 2; }
[ $# -gt 0 ] || refuse "no command to run"
[[ "$timeout" =~ ^[1-9][0-9]*$ ]] || refuse "not a number of seconds: $timeout"
for name in ${names[@]+"${names[@]}"}; do
  [[ "$name" =~ ^[A-Za-z_][A-Za-z0-9_]*$ ]] || refuse "not a variable's name: $name"
done
# systemd-run would look a bare name up on root's PATH, which finds the runner image's own tool of that name.
if [[ "$1" != */* ]]; then
  found="$(PATH="$search" type -P -- "$1")" || refuse "no $1 to run"
  set -- "$found" "${@:2}"
fi

properties=(
  NoNewPrivileges=yes CapabilityBoundingSet= RestrictSUIDSGID=yes
  ProtectSystem=strict ReadOnlyPaths=/run ProtectHome=tmpfs PrivateTmp=yes PrivateDevices=yes
  ProtectProc=invisible ProtectKernelTunables=yes ProtectKernelModules=yes ProtectControlGroups=yes
  RestrictNamespaces=yes LockPersonality=yes PrivateIPC=yes TemporaryFileSystem=/dev/shm
  KillMode=control-group TimeoutStopSec=5 UMask=0022 "RuntimeMaxSec=$timeout" WorkingDirectory=/tmp
)
# What root answers on: Docker, and systemd itself.
for socket in /run/docker.sock /run/containerd /run/podman /run/dbus /run/systemd/private /run/snapd.socket; do
  properties+=("InaccessiblePaths=-$socket")
done
for path in ${reads[@]+"${reads[@]}"} ${writes[@]+"${writes[@]}"}; do
  case "$path" in
    *[:[:space:]%\\\"\']*) refuse "a path systemd would read otherwise: $path" ;;
  esac
  [ -e "$path" ] || refuse "no such path: $path"
done
for path in ${writes[@]+"${writes[@]}"}; do [ -d "$path" ] || refuse "not a folder: $path"; done
for path in ${reads[@]+"${reads[@]}"}; do properties+=("BindReadOnlyPaths=$path"); done
for path in ${writes[@]+"${writes[@]}"}; do properties+=("BindPaths=$path"); done

# With nothing kept between runs, each has a user of its own, which ends with it.
if [ ${#writes[@]} -eq 0 ]; then
  properties+=(DynamicUser=yes)
else
  id "$user" >/dev/null 2>&1 || sudo -n useradd --system --no-create-home --shell /usr/sbin/nologin "$user"
  properties+=("User=$user" "Group=$user")
  sudo -n chown -R "$user:$user" -- "${writes[@]}"
fi

arguments=(--quiet --pipe --wait --collect --service-type=exec --expand-environment=no)
for property in "${properties[@]}"; do arguments+=(--property="$property"); done
arguments+=(--setenv=HOME=/tmp --setenv=PATH="$search")
# git reads a checkout only of its own user's, unless told: each here is the runner's.
arguments+=(--setenv=GIT_CONFIG_COUNT=1 --setenv=GIT_CONFIG_KEY_0=safe.directory "--setenv=GIT_CONFIG_VALUE_0=*")
keep=""
# By name, so no value is on a command line.
for name in ${names[@]+"${names[@]}"}; do
  [ -n "${!name+set}" ] || continue
  keep+="${keep:+,}$name"
  arguments+=(--setenv="$name")
done

run() { sudo -n ${keep:+"--preserve-env=$keep"} systemd-run "${arguments[@]}" -- "$@"; }
status=0
if [ -n "$log" ]; then
  # A command is `::name` after any space at a line's start, which a carriage return begins too, or `##[name` anywhere
  # in it. What counts as space there is more than sed knows, so only an annotation at the first byte is let through.
  run "$@" 2>&1 | LC_ALL=C sed -u -E \
    -e $'s/\r/ /g' -e 's/##\[/# #[/g' \
    -e '/^::(error|warning|notice)( [^:]*)?::/!s/::/: :/g' ||
    status=$?
else
  run "$@" || status=$?
fi

if [ ${#writes[@]} -gt 0 ]; then
  sudo -n find "${writes[@]}" ! -type f ! -type d -delete
  sudo -n chown -R "$(id -u):$(id -g)" -- "${writes[@]}"
fi
exit "$status"
