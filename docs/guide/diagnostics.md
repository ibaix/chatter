# Diagnostics

Use these tools to find a problem with no SSH to the Pi. An Admin can use all of them. Each user can see the connection of a machine.

## If a machine shows Offline

1. Open the machine, then the **Settings** tab, then the **Connection** section.
   It shows the time of the last good poll, since when the machine is offline, the last error with its time, and the last 10 connection changes.
2. Click **Test connection**. Chatter does these steps, each in at most 3 seconds:
   - **Address**: a DNS lookup of the host name. An IP address needs no lookup.
   - **Port**: a connection to each port of the machine (data, Q commands, MTConnect agent, FOCAS, OPC UA, FTP).
   - **Answer**: one short question in the protocol of the machine (Brother, Haas and MTConnect). It reads only.

   Chatter stops the polls of the machine during the test, because some controls accept only one connection. After the test, the polls start again.
   The test does not use ping, because the Chatter container cannot send ping, and many controls block it.
   Chatter allows one test of a machine in each 10 seconds.
3. Read the result of each step and its hint:

| Result | What it tells you |
| --- | --- |
| Address failed | Chatter cannot find the host name. Use the IP address of the machine. |
| Port: no route | The address is wrong, the cable is out, or the machine is on another network. |
| Port: no answer in 3 s | The machine is off, or a firewall blocks the port. |
| Port: refused | The machine is on, but nothing listens on this port. Check the port, and the setting on the control. |
| Answer: connected, no reply | **Another program may be connected.** A Brother control serves only one connection. Stop the other program, for example a second Chatter. |

4. Click **Reconnect**. Chatter disconnects the machine and polls it at once.
   If a poll has not ended, Chatter says so and does not start a second poll. 1 minute after the start of that poll, Chatter stops the wait for it and polls the machine again.

### Another Chatter on the network

**Find machines** also looks for other Chatter servers on port 3001. It shows each one as "Chatter 1.2.0 at 192.168.1.30".
If another Chatter polls the same machine, it takes the connection of the machine. A Brother control serves only one connection. Then one of the two Chatter servers shows the machine as offline.
A common cause is a Chatter on a laptop for tests. Stop it, or remove the machine from it.

### After a start of the Pi

The network of a Pi can need some time after a start. For the first 2 minutes after Chatter starts, a machine that Chatter cannot reach because there is no route to it yet stays **Connecting**. It does not show as Offline.

## If the computer stops {#if-the-computer-stops}

Sometimes the whole computer stops, not only Chatter. For example, a Pi with a weak power supply turns off, or its memory is full.
Then the log stops in the middle of its lines, and Docker shows no crash of Chatter.

Chatter writes a [heartbeat](#heartbeat) to the card, and a new card image keeps the [journal of the Pi](#pi-health) on the card.
To find the cause:

1. Start the computer again.
2. Wait until Chatter shows. In **Settings > Diagnostics**, download the support bundle **at once**. The Pi can stop again after some minutes.
3. Open the bundle. Read these files first:
   - `log/chatter.log`: the `[heartbeat]` line near the start. It tells how the last run ended: a normal stop, a stop of Chatter only, or a stop of the whole computer. It also tells the last values before the stop: the free memory (`memAvailableKb`), the under-voltage alarm (`underVoltage`), and the FANUC call that ran (`focasInFlight`).
   - `heartbeat/heartbeat.log`: the last heartbeat lines before the stop.
   - `pi/previous-boot.log` (a new card image only): the journal of the Pi until the stop. Look for `Undervoltage detected`, `usb` and `eth0` (the network adapter), and `Out of memory`.
4. To get more lines before the next stop, turn on **Detailed heartbeat** in **Settings > Diagnostics**.

```
2026-12-04T10:05:12.000Z WARN  [heartbeat] The computer restarted after the last heartbeat, and Chatter did not stop normally computerRestarted=true lastLineAt=2026-12-04T10:01:58.000Z memAvailableKb=21000 underVoltage=true focasInFlight="fanuc_1 connect 192.168.0.101 (9.0 s)"
```

::: tip The card in another computer
A Mac and Windows cannot read the Linux part of the card without an extra program. So use the support bundle.
On a Linux computer, or on a second Pi, the files are on the second partition of the card:
- The heartbeat: `var/lib/docker/volumes/chatter_chatterbox-data/_data/flight/heartbeat.log`
- The journal: `var/log/journal/`. Read it with `journalctl --directory=<the card>/var/log/journal`.
- The journal of the last start: `opt/chatter/update/previous-boot.log`
:::

## Settings > Diagnostics

### This computer

This panel shows the version of Chatter, the time when it started, and the address of this page.
On the Pi card, it also shows the host name, the name on the network (for example `chatter.local`), each address, the gateway, and if SSH is on.

::: info A new card image is necessary
The network facts, **Restart the Pi**, and the **Update helper log** come from the update helper of the Pi.
An update of Chatter does not change the helper. Only a new card image brings them. On an older card, the page shows the address of this page only.
:::

### Restart

- **Restart Chatter**: Chatter stops, and Docker starts it again. This takes about 1 minute. It works only when Chatter runs in Docker.
- **Restart the Pi**: the update helper restarts the Pi. This takes about 2 minutes. The helper does not restart the Pi while it checks or installs an update, and it restarts the Pi at most once in 15 minutes. A checked update file must be checked again after the restart.

Each restart asks you first. Chatter writes each restart, with your user name, in the log.
The page asks each 2 seconds if Chatter is back. After 5 minutes, it tells you what to check.

### Server log

- **Download the log**: the last 2000 lines (at most 600 000 characters) of the log, as a text file. Choose a level and a machine first, if you want.
- **Show the live log**: the lines as they come. The page keeps the last 500 lines. If the browser is too slow, Chatter drops lines and tells how many. At most 3 live logs can be open at the same time.
- **Debug level for 15 minutes**: the log has more lines. It turns off by itself after 15 minutes.

Chatter also keeps the log in the data volume (`logs/chatter.log`, 2 files of 1 MB), so the lines from before a restart stay. The support bundle has these files. To turn the file off, set `LOG_FILE=off` in the `environment:` of the `chatterbox` service.
For more about the log, see [Server logs](./logs.md).

### Heartbeat

Chatter writes the health of Chatter and of the computer to a file, one line each 30 seconds. Each line goes to the card at once, so the last lines stay after a power cut or a crash of the computer.
At each start, Chatter reads the last line, and writes in the log how the last run ended (see [If the computer stops](#if-the-computer-stops)).

- **Detailed heartbeat**: a line each 2 seconds, and a line at the start and at the end of each FANUC connect and disconnect. Use it to find why the computer stops. It stays on after a restart. After 7 days, it goes back to a line each 30 seconds, because it writes more to the card. The panel shows the end time. Turn it off when you know the cause.
- **Download the heartbeat**: the two heartbeat files, as one text file.

Each line is one JSON object. A heartbeat line (`"kind":"beat"`) has these values. Chatter leaves out a value that the computer does not give, for example on a Mac or on Windows.

| Value | What it is |
| --- | --- |
| `t`, `up`, `sysUp` | The time (UTC), the seconds since Chatter started, and the seconds since the computer started |
| `boot` | The first 8 characters of the boot ID of Linux. It changes at each start of the computer. |
| `rssKb`, `heapKb`, `externalKb`, `arrayBuffersKb` | The memory of Chatter |
| `loopMaxMs`, `loopP99Ms` | The longest wait of Chatter for its event loop since the last line. A high value tells that Chatter or the computer was too busy. |
| `threads`, `fds` | The threads and the open files of Chatter |
| `memAvailableKb`, `memFreeKb`, `swapFreeKb`, `dirtyKb` | The memory of the computer (`/proc/meminfo`) |
| `load` | The load of the computer: 1, 5 and 15 minutes |
| `psi` | The percent of time that tasks waited for the CPU, the memory, or the disk in the last 10 seconds (`some` and `full`) |
| `cpuTempC` | The temperature of the CPU |
| `underVoltage` | `true` when a Raspberry Pi has too little voltage at the time of the line. A short dip between two lines does not show here. The health lines of the Pi show it (see [The health of the Pi](#pi-health)). |
| `focasTcp` | The connections to FANUC controls (port 8193), by state. `SYN_SENT` tells that a control does not answer. |
| `focas` | The FOCAS call that runs now for each FANUC machine, its host, and how long it runs (`ms`) |

Other lines: `start` (with the full `bootId` and the version), `stop` (a normal stop), `focas` (a FANUC connect or disconnect, in the detailed mode), and `dropped` (lines that the card was too slow to write).

The files are `flight/heartbeat.log` and `flight/heartbeat.log.1` in the data volume, at most 2 files of 2 MB. They keep about 2 days of lines, or about 4 hours in the detailed mode.
To set the mode with no web app, set `HEARTBEAT=detailed` in the `environment:` of the `chatterbox` service. Then the switch cannot turn it off, and the detailed mode has no end time. `HEARTBEAT=off` turns the heartbeat off.

The heartbeat costs little. It reads some files in `/proc` and `/sys`, and it starts no program. In a day, it writes about 2,880 lines (about 1.5 MB). In the detailed mode, it writes about 43,200 lines (about 22 MB).

### Support bundle

**Download the support bundle** gives one `.tar.gz` file. Send it to the person who helps you. It has:

- The version, the time since the start, the memory, and the free space
- The status of each machine, and its last connection changes
- The notification channels (their type and name only) and the status of the newest messages, for example a `429` error of ntfy
- The answers of VictoriaMetrics and vmalert
- The files of the update helper (on the Pi card)
- The server log
- The audit log (`logs/audit.log`): each change and each login try, with the user and the address. See [Audit log](./logs.md#audit-log).
- The [heartbeat](#heartbeat) files
- On a new Pi card image: the journal of the last start of the Pi (`pi/previous-boot.log`), and of the start before it (`pi/previous-boot.log.1`). See [The health of the Pi](#pi-health).

It does not have the passwords and tokens that are saved in the settings. But the error texts and the log lines can contain addresses or phone numbers. The bundle is for your own support. Read it before you send it to another person. See [Security](../security.md#diagnostics).

### Update helper log

On the Pi card, this panel (also on the **Updates** tab) shows what the update helper did in each check, install and restart, with the time of each step.
Before, this needed SSH and `journalctl -u chatter-update`.

## The health of the Pi {#pi-health}

A new card image adds these to the Pi. The Chatter container cannot see the power supply, the network adapter, or the kernel log of the Pi. So these parts run outside Docker.

- **The journal stays on the card.** Without this, the Pi keeps the journal only in memory, and a power cut loses it. The card keeps at most 20 MB of journal. The Pi writes the journal to the card within 5 seconds. A message such as `Undervoltage detected!` goes to the card at once.
- **A health line each 30 seconds.** `chatter-pi-health.service` writes a line to the journal: the under-voltage flags (`vcgencmd get_throttled`), the free memory, the load, and for each network adapter its state, its cable signal (`carrier`), its IPv4 address, and its errors. For example:

  ```
  up=345.67 throttled=0x50005 mem_available_kb=45678 load=0.52/0.40/0.30 eth0=[up carrier=1 ipv4=yes rx_err=0 rx_drop=0 tx_err=0 tx_drop=0]
  ```

  `throttled=0x0` is good. Bit 0 (`0x1`) is under-voltage now. Bit 16 (`0x10000`) is under-voltage at a time since the start of the Pi. Bit 16 stays on, so it shows also a short dip that the `underVoltage` value of the heartbeat does not show.
  `ipv4=-` tells that the address is unknown, because the `ip` command did not answer.
- **The journal of the last start, for the support bundle.** At each start, the Pi writes the end of the journal of the last start to `previous-boot.log`. It has the kernel, systemd, the Chatter services, Docker, the network, and each warning or error. The support bundle has it, so you need no SSH.

With SSH, read the same lines with `journalctl --boot=-1` (the last start) or `journalctl -u chatter-pi-health`.

An update of Chatter does not bring these parts to an older card, because an update file never changes the files outside Docker. Only a new card image brings them.
