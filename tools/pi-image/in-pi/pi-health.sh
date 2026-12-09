#!/usr/bin/env bash
# The health recorder of the Chatter card. It runs on the Pi as root, outside Docker.
# Chatter (in its container) cannot see the power supply, the real network adapter, or the kernel log of the Pi.
# This script can, and the persistent journal (journald.conf.d/chatter.conf) keeps its lines after a power cut.
#
#   pi-health.sh record          prints one health line each 30 seconds, until it is stopped (chatter-pi-health.service).
#                                systemd puts each line in the journal, next to the kernel messages.
#   pi-health.sh line            prints one health line
#   pi-health.sh previous-boot   writes the end of the journal of the last start of the Pi to
#                                /opt/chatter/update/previous-boot.log (chatter-boot-log.service, at each start).
#                                The file of the start before becomes previous-boot.log.1.
#
# Chatter can read previous-boot.log (the update folder is read-only in its container) and puts it in the support bundle.
# This script never reads a file that Chatter writes, and never runs one: it reads only /proc, /sys, and the journal.
#
# A health line looks like this:
#   up=345.2 throttled=0x50005 mem_available_kb=45678 load=0.52/0.40/0.30 eth0=[up carrier=1 ipv4=yes rx_err=0 rx_drop=0 tx_err=0 tx_drop=0]
# throttled is the value of "vcgencmd get_throttled": bit 0 is under-voltage now, bit 16 is under-voltage since the start.
# ipv4=- tells that the address is unknown: there is no ip command, or it did not answer in time.
set -uo pipefail
export LC_ALL=C

# Only the tests set PI_HEALTH_ROOT: a folder that stands for "/" of the Pi.
ROOT="${PI_HEALTH_ROOT:-}"
UPDATE_DIR="$ROOT/opt/chatter/update"
PREVIOUS_BOOT_LOG="$UPDATE_DIR/previous-boot.log"
INTERVAL_SECONDS="${PI_HEALTH_INTERVAL:-30}"
# The most seconds for one command. During a brown-out, the VideoCore mailbox of the Pi can hang, and then vcgencmd
# never stops. A command that hangs must not stop the record loop.
COMMAND_TIMEOUT_SECONDS=3
# The last lines of the journal of the last start, and the most bytes of them. The two files take at most 2 MB.
PREVIOUS_BOOT_LINES=3000
PREVIOUS_BOOT_LIMIT_BYTES="${PI_HEALTH_LOG_LIMIT:-1048576}"
# The units of the journal that tell most about a stop of the Pi. The kernel messages, the messages of systemd itself,
# and each warning or error of all other units come too.
UNITS=(chatter.service chatter-update.service chatter-pi-health.service docker.service containerd.service
  NetworkManager.service dhcpcd.service systemd-networkd.service)

main() {
  case "${1:-}" in
    record) record ;;
    line) health_line ;;
    previous-boot) write_previous_boot_log ;;
    *) echo "Usage: pi-health.sh record|line|previous-boot" >&2; exit 2 ;;
  esac
}

record() {
  while true; do
    health_line
    sleep "$INTERVAL_SECONDS"
  done
}

# Prints one line. A value that cannot be read is left out, so the line never stops the loop.
health_line() {
  local parts=() value
  value="$(first_word "$ROOT/proc/uptime")" && parts+=("up=$value")
  value="$(throttled)" && parts+=("throttled=$value")
  value="$(meminfo_kb MemAvailable)" && parts+=("mem_available_kb=$value")
  value="$(load)" && parts+=("load=$value")
  local interface
  for interface in "$ROOT"/sys/class/net/*; do
    # Only the real network adapters (USB, Ethernet, WiFi) have a device. Docker's bridges and veth pairs do not.
    [ -e "$interface/device" ] || continue
    parts+=("$(interface_health "$interface")")
  done
  printf '%s\n' "${parts[*]}"
}

# "0x50005" from "throttled=0x50005". Fails when vcgencmd is not there (not a Pi) or gives no value.
throttled() {
  local output
  command -v vcgencmd > /dev/null || return 1
  output="$(timeout "$COMMAND_TIMEOUT_SECONDS" vcgencmd get_throttled 2> /dev/null)" || return 1
  [[ $output =~ ^throttled=(0x[0-9a-fA-F]+)$ ]] || return 1
  echo "${BASH_REMATCH[1]}"
}

meminfo_kb() {
  local name value
  while read -r name value _; do
    if [ "$name" = "$1:" ]; then
      echo "$value"
      return 0
    fi
  done < "$ROOT/proc/meminfo"
  return 1
} 2> /dev/null

load() {
  local one five fifteen
  read -r one five fifteen _ < "$ROOT/proc/loadavg" || return 1
  echo "$one/$five/$fifteen"
} 2> /dev/null

# "eth0=[up carrier=1 ipv4=yes rx_err=0 rx_drop=0 tx_err=0 tx_drop=0]"
interface_health() {
  local folder="$1" name operstate carrier ipv4
  name="${folder##*/}"
  operstate="$(first_word "$folder/operstate")" || operstate="-"
  # The kernel refuses to read carrier while the adapter is down
  carrier="$(first_word "$folder/carrier")" || carrier="-"
  ipv4="$(ipv4_of "$name")"
  printf '%s=[%s carrier=%s ipv4=%s rx_err=%s rx_drop=%s tx_err=%s tx_drop=%s]' "$name" "$operstate" "$carrier" "$ipv4" \
    "$(statistic "$folder" rx_errors)" "$(statistic "$folder" rx_dropped)" \
    "$(statistic "$folder" tx_errors)" "$(statistic "$folder" tx_dropped)"
}

# yes or no, or - when it is unknown
ipv4_of() {
  local addresses
  command -v ip > /dev/null || { echo "-"; return; }
  addresses="$(timeout "$COMMAND_TIMEOUT_SECONDS" ip -4 -o addr show dev "$1" 2> /dev/null)" || { echo "-"; return; }
  if grep -q ' inet ' <<< "$addresses"; then echo yes; else echo no; fi
}

statistic() {
  first_word "$1/statistics/$2" || echo "-"
}

first_word() {
  local word
  read -r word _ < "$1" || return 1
  [ -n "$word" ] || return 1
  echo "$word"
} 2> /dev/null

# The end of the journal of the last start, for Chatter. Written to a new file first, then renamed, so Chatter
# never reads half a file. Readable by all: it has no secret, and Chatter runs as another user.
# When the write fails (for example, the card is full), the files of the earlier starts stay as they are.
write_previous_boot_log() {
  local temporary
  [ -d "$UPDATE_DIR" ] || { echo "There is no $UPDATE_DIR." >&2; return 1; }
  # A power cut during an earlier write can leave a temporary file
  rm -f -- "$UPDATE_DIR"/.previous-boot.*
  temporary="$(mktemp "$UPDATE_DIR/.previous-boot.XXXXXX")" || return 1
  if ! {
    echo "# The end of the journal of the last start of the Pi. pi-health.sh wrote it at $(date -u +%Y-%m-%dT%H:%M:%SZ)."
    echo "# The time of a line before the clock of the Pi was set can be wrong. The order of the lines is correct."
    journal_of_last_start
  } | tail --bytes="$PREVIOUS_BOOT_LIMIT_BYTES" > "$temporary"; then
    echo "Could not write the journal of the last start to $temporary." >&2
    rm -f -- "$temporary"
    return 1
  fi
  chmod 644 "$temporary"
  if [ -f "$PREVIOUS_BOOT_LOG" ]; then mv --force -- "$PREVIOUS_BOOT_LOG" "$PREVIOUS_BOOT_LOG.1"; fi
  mv --force -- "$temporary" "$PREVIOUS_BOOT_LOG"
  sync -- "$PREVIOUS_BOOT_LOG" 2> /dev/null || true
}

# The kernel, systemd, the units in UNITS, and each warning or error, of the last start.
# Terms between "+" are joined with OR. In one term, matches of the same field are joined with OR too.
journal_of_last_start() {
  local unit units=()
  for unit in "${UNITS[@]}"; do units+=("_SYSTEMD_UNIT=$unit"); done
  journalctl --boot=-1 --no-pager --output=short-iso-precise --lines="$PREVIOUS_BOOT_LINES" \
    _TRANSPORT=kernel + _PID=1 + "${units[@]}" + PRIORITY=0 PRIORITY=1 PRIORITY=2 PRIORITY=3 PRIORITY=4 2>&1 \
    || echo "# journalctl found no journal of an earlier start. The journal keeps the starts after the first start of this card image."
}

main "$@"
