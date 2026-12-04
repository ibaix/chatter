#!/usr/bin/env bash
# Tests for in-pi/pi-health.sh, the health recorder of the Pi card: the health line, the loop, and previous-boot.log.
# It runs in a Debian 13 container (see in-linux.sh), with a fake "/" of a Pi (PI_HEALTH_ROOT) and fake vcgencmd, ip
# and journalctl.
# Run:  tools/pi-image/test/pi-health.test.sh
set -uo pipefail
if [ "${IN_TEST_CONTAINER:-}" != 1 ]; then exec "$(dirname "$0")/in-linux.sh" "$0"; fi

RECORDER=/pi-image/in-pi/pi-health.sh
failures=0
sandboxes=()
trap 'rm -rf "${sandboxes[@]}"' EXIT

check() {
  local description="$1"
  shift
  if "$@"; then
    echo "ok   - $description"
  else
    echo "FAIL - $description"
    failures=$((failures + 1))
  fi
}

contains() {
  grep -qF -- "$2" <<< "$1"
}

# A fake Pi: a USB network adapter eth0 with an address, a WiFi adapter that is down, Docker's bridge, and the fake commands.
# Sets $sandbox, $root and $bin.
set_up() {
  sandbox="$(mktemp -d)"
  sandboxes+=("$sandbox")
  root="$sandbox/root"
  bin="$sandbox/bin"
  mkdir -p "$root/proc" "$root/opt/chatter/update" "$bin"
  echo "345.67 1200.00" > "$root/proc/uptime"
  printf 'MemTotal:  427588 kB\nMemFree:  12340 kB\nMemAvailable:  45678 kB\n' > "$root/proc/meminfo"
  echo "0.52 0.40 0.30 2/180 4321" > "$root/proc/loadavg"
  make_interface eth0 up 1 yes
  make_interface wlan0 down "" yes
  make_interface docker0 up 1 no
  echo 3 > "$root/sys/class/net/eth0/statistics/rx_errors"

  cat > "$bin/vcgencmd" << 'EOF'
#!/bin/sh
echo "throttled=0x50005"
EOF
  cat > "$bin/ip" << 'EOF'
#!/bin/sh
# ip -4 -o addr show dev <name>: only eth0 has an IPv4 address
[ "$6" = eth0 ] && echo "2: eth0    inet 192.168.0.50/24 brd 192.168.0.255 scope global eth0"
exit 0
EOF
  cat > "$bin/journalctl" << 'EOF'
#!/bin/sh
echo "args: $*"
echo "2026-12-04T10:00:00.000000+00:00 chatter kernel: hwmon hwmon1: Undervoltage detected!"
echo "2026-12-04T10:00:05.000000+00:00 chatter pi-health.sh[99]: up=45.1 throttled=0x50005"
EOF
  chmod +x "$bin"/*
}

# make_interface <name> <operstate> <carrier, or empty for none> <has a device: yes or no>
make_interface() {
  local folder="$root/sys/class/net/$1" statistic
  mkdir -p "$folder/statistics"
  echo "$2" > "$folder/operstate"
  if [ -n "$3" ]; then echo "$3" > "$folder/carrier"; fi
  if [ "$4" = yes ]; then mkdir -p "$folder/device"; fi
  for statistic in rx_errors rx_dropped tx_errors tx_dropped; do echo 0 > "$folder/statistics/$statistic"; done
}

run_recorder() {
  PATH="$bin:$PATH" PI_HEALTH_ROOT="$root" "$RECORDER" "$@"
}

test_the_line_has_the_power_the_memory_the_load_and_each_real_network_adapter() {
  set_up
  local line
  line="$(run_recorder line)"

  check "the line has the uptime" contains "$line" "up=345.67"
  check "the line has the throttled flags of vcgencmd" contains "$line" "throttled=0x50005"
  check "the line has MemAvailable" contains "$line" "mem_available_kb=45678"
  check "the line has the load" contains "$line" "load=0.52/0.40/0.30"
  check "the line has the USB adapter, its carrier, its IPv4 address and its errors" \
    contains "$line" "eth0=[up carrier=1 ipv4=yes rx_err=3 rx_drop=0 tx_err=0 tx_drop=0]"
  check "an adapter that is down has no carrier value and no address" contains "$line" "wlan0=[down carrier=- ipv4=no"
  check "Docker's bridge is not a real adapter, so it is not in the line" bash -c "! grep -q docker0 <<< '$line'"
  check "the line is one line" test "$(wc -l <<< "$line")" -eq 1
}

test_a_value_that_cannot_be_read_is_left_out() {
  set_up
  rm "$bin/vcgencmd" "$root/proc/meminfo"
  local line
  line="$(run_recorder line)"
  check "no vcgencmd (not a Pi): no throttled value" bash -c "! grep -q throttled <<< '$line'"
  check "no meminfo: no memory value" bash -c "! grep -q mem_available <<< '$line'"
  check "the other values are still there" contains "$line" "load=0.52/0.40/0.30"
}

test_record_prints_a_line_at_each_interval() {
  set_up
  PATH="$bin:$PATH" PI_HEALTH_ROOT="$root" PI_HEALTH_INTERVAL=0.2 "$RECORDER" record > "$sandbox/record.log" &
  local recorder=$! tries=0
  # Waits until there are 3 lines, at most 10 seconds, so a slow test computer does not make the test fail.
  while [ "$(grep -c 'up=345.67' "$sandbox/record.log")" -lt 3 ] && [ "$tries" -lt 100 ]; do
    sleep 0.1
    tries=$((tries + 1))
  done
  kill "$recorder"
  wait "$recorder" 2> /dev/null
  check "record prints a line at each interval" test "$(grep -c 'up=345.67' "$sandbox/record.log")" -ge 3
}

test_a_command_that_hangs_does_not_stop_the_line() {
  set_up
  # During a brown-out, the VideoCore mailbox of the Pi can hang, and then vcgencmd never stops.
  cat > "$bin/vcgencmd" << 'EOF'
#!/bin/sh
exec sleep 60
EOF
  cat > "$bin/ip" << 'EOF'
#!/bin/sh
exec sleep 60
EOF
  local line start elapsed
  start="$(date +%s)"
  line="$(timeout 20 env PATH="$bin:$PATH" PI_HEALTH_ROOT="$root" "$RECORDER" line)"
  elapsed=$(($(date +%s) - start))
  check "the line comes within 10 seconds" test "$elapsed" -le 10
  check "a vcgencmd that hangs gives no throttled value" bash -c "! grep -q throttled <<< '$line'"
  check "an ip that hangs gives an unknown address" contains "$line" "eth0=[up carrier=1 ipv4=- rx_err=3"
  check "the other values are still there" contains "$line" "mem_available_kb=45678"
}

test_no_ip_command_gives_an_unknown_address() {
  set_up
  rm "$bin/ip"
  if command -v ip > /dev/null; then
    echo "skip - the test container has an ip command"
    return
  fi
  local line
  line="$(run_recorder line)"
  check "no ip command: the address is unknown, not missing" contains "$line" "eth0=[up carrier=1 ipv4=- rx_err=3"
}

test_previous_boot_writes_the_journal_of_the_last_start_for_chatter() {
  set_up
  local log="$root/opt/chatter/update/previous-boot.log"
  run_recorder previous-boot

  check "previous-boot.log has the kernel messages" grep -q "Undervoltage detected!" "$log"
  check "previous-boot.log has the health lines" grep -q "pi-health.sh\[99\]: up=45.1" "$log"
  check "it asks the journal for the last start only" grep -q -- "--boot=-1" "$log"
  check "it asks for the kernel, systemd, the Chatter units, and each warning" \
    grep -q -- "_TRANSPORT=kernel + _PID=1 + _SYSTEMD_UNIT=chatter.service .* + PRIORITY=0 PRIORITY=1 PRIORITY=2 PRIORITY=3 PRIORITY=4" "$log"
  check "Chatter (another user) can read it" test "$(stat --format %a "$log")" = 644
  check "no temporary file stays" test -z "$(find "$root/opt/chatter/update" -name '.previous-boot.*')"

  run_recorder previous-boot
  check "the file of the start before becomes previous-boot.log.1" grep -q "Undervoltage detected!" "$log.1"
}

test_previous_boot_is_cut_to_its_limit() {
  set_up
  cat > "$bin/journalctl" << 'EOF'
#!/bin/sh
yes "a long journal line" | head -n 1000
echo "the last line"
EOF
  PATH="$bin:$PATH" PI_HEALTH_ROOT="$root" PI_HEALTH_LOG_LIMIT=1000 "$RECORDER" previous-boot
  local log="$root/opt/chatter/update/previous-boot.log"
  check "the file is cut to the limit" test "$(stat --format %s "$log")" -le 1000
  check "the file keeps the end of the journal" test "$(tail -n 1 "$log")" = "the last line"
}

test_previous_boot_removes_the_temporary_files_of_a_power_cut() {
  set_up
  local update="$root/opt/chatter/update"
  echo "half a file" > "$update/.previous-boot.AbC123"
  run_recorder previous-boot
  check "a temporary file from an earlier start is removed" test ! -e "$update/.previous-boot.AbC123"
  check "no temporary file stays" test -z "$(find "$update" -name '.previous-boot.*')"
}

test_previous_boot_keeps_the_good_file_when_the_write_fails() {
  set_up
  local update="$root/opt/chatter/update" status=0
  echo "the good file" > "$update/previous-boot.log"
  echo "the file before" > "$update/previous-boot.log.1"
  # A fake tail that fails, as when the card is full
  cat > "$bin/tail" << 'EOF'
#!/bin/sh
echo "tail: write error: No space left on device" >&2
exit 1
EOF
  chmod +x "$bin/tail"
  run_recorder previous-boot 2> /dev/null || status=$?
  check "previous-boot fails" test "$status" -eq 1
  check "previous-boot.log stays the good file" test "$(cat "$update/previous-boot.log")" = "the good file"
  check "previous-boot.log.1 stays the file before" test "$(cat "$update/previous-boot.log.1")" = "the file before"
  check "no temporary file stays" test -z "$(find "$update" -name '.previous-boot.*')"
}

test_previous_boot_fails_when_there_is_no_update_folder() {
  set_up
  rm -r "$root/opt/chatter/update"
  local status=0 output
  output="$(run_recorder previous-boot 2>&1)" || status=$?
  check "previous-boot fails" test "$status" -eq 1
  check "it tells that there is no update folder" contains "$output" "There is no $root/opt/chatter/update."
}

test_previous_boot_tells_when_there_is_no_earlier_journal() {
  set_up
  cat > "$bin/journalctl" << 'EOF'
#!/bin/sh
echo "Specifying boot ID or boot offset has no effect, no persistent journal was found." >&2
exit 1
EOF
  run_recorder previous-boot
  check "the file says that there is no journal of an earlier start" \
    grep -q "journalctl found no journal of an earlier start" "$root/opt/chatter/update/previous-boot.log"
}

test_the_recorder_never_touches_the_inbox() {
  check "pi-health.sh does not name the inbox, where Chatter writes" bash -c "! grep -q inbox '$RECORDER'"
}

test_shellcheck() {
  check "shellcheck finds no problem in pi-health.sh" shellcheck "$RECORDER"
}

test_the_line_has_the_power_the_memory_the_load_and_each_real_network_adapter
test_a_value_that_cannot_be_read_is_left_out
test_record_prints_a_line_at_each_interval
test_a_command_that_hangs_does_not_stop_the_line
test_no_ip_command_gives_an_unknown_address
test_previous_boot_writes_the_journal_of_the_last_start_for_chatter
test_previous_boot_is_cut_to_its_limit
test_previous_boot_removes_the_temporary_files_of_a_power_cut
test_previous_boot_keeps_the_good_file_when_the_write_fails
test_previous_boot_fails_when_there_is_no_update_folder
test_previous_boot_tells_when_there_is_no_earlier_journal
test_the_recorder_never_touches_the_inbox
test_shellcheck

if [ "$failures" -ne 0 ]; then
  echo "$failures check(s) failed"
  exit 1
fi
echo "All checks passed"
