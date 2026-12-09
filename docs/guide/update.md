# Update Chatter

An **Admin** updates Chatter in **Settings > Updates**. Chatter never updates by itself. Your machines, users, history, and alert rules stay after an update.

::: warning Do you already have a DOCKER-USER rule for port 3001?
Version 1.9.0 and newer open port 80. Older versions use only port 3001. An old `DOCKER-USER` rule for port 3001 does not stop port 80. Replace it with the new rule before you update. See [Limit who can reach Chatter](../security.md#limit-who-can-reach-chatter).
:::

## Pick how you installed Chatter

Click the way that you installed Chatter to see its steps.

- **Raspberry Pi card:** you put a Chatter card into a Raspberry Pi.
- **Computer with Docker:** you installed Docker and the Chatter Docker package on a Windows, Mac, or Linux computer.

::::: details Update on the Raspberry Pi card
You do not need to back up first. The update makes a backup for you. If the new version does not start, Chatter puts back the old version by itself.

1. Open **Settings > Updates**.
2. Get the update file. Do one of these:
   - **The Pi has internet:** click **Download version X**. If this fails, use the "no internet" way below.
   - **The Pi has no internet:** on a different computer, open the newest release on the GitHub **Releases** page. Download `chatter-update-<version>-armv7.tar`. In Chatter, click **Upload update file**, and pick that file.

   ![Settings, Updates on the Pi card: the installed version, the newest version, and the Download and Upload buttons](../images/chatter-updates-pi.png)
3. Click **Check the update file**. Chatter makes sure that the file is a real Chatter update, and that it fits this Pi. On a Pi, the check can take up to about 10 minutes. The page shows the time since the start, and the last sign of life of the update helper. A card from a newer card image also shows the step that the Pi does now.
4. Click **Install version X**. Then click **Install** in the box that opens.

   ![Update status: version 1.1.0 passed the check, with the Install button](../images/chatter-updates-pi-ready.png)
5. Wait some minutes. On a Pi, the install can take up to about 10 minutes. Chatter stops while it updates. During that time, it does not record machine data, and file transfers stop. The page shows **Chatter restarts…** and the minutes since the start. When Chatter is back, the page shows the result.

   If Chatter does not come back in 20 minutes, the page tells you what to do. Make sure that the Pi has power and a network connection. To see what the update helper did, connect to the Pi with SSH and run `journalctl -u chatter-update`.
:::::

::::: details Update on a computer with Docker
**Settings > Updates** also shows these steps.

![Settings, Updates on a computer: the steps to update with Docker](../images/chatter-updates-computer.png)

1. [Back up your data](#back-up).
2. Did you change `docker-compose.yml` or `vmalert/rules.yml`? Copy them to a safe place. Do you have a `.env` file in the `chatter` folder (for example, for `CHATTER_BIND_ADDRESS` or `CHATTER_WEB_PORT`)? Copy it too, and put it back in the new `chatter` folder after step 4.
3. Open the newest release on the GitHub **Releases** page. Download the same Docker package that you used to install Chatter: `amd64` or `arm64`. See [Install on a computer](../install/computer.md).
4. Unzip it to the same place as before. Its `chatter` folder must replace the old `chatter` folder. Keep the folder name `chatter`. Docker uses the name to find your data.
5. Did you copy files in step 2? Make the same changes again in the new files.
   - Do not copy an old `docker-compose.yml` over the new one. The new file can have new parts. For example, its `networks:` section keeps the history database away from your network.
   - Did you change `"3001:3001"` in an older `docker-compose.yml`, for example to `"127.0.0.1:3001:3001"`? Do not change the new line. Put `CHATTER_BIND_ADDRESS=127.0.0.1` in the `.env` file. See [Publish Chatter on one address](../security.md#publish-chatter-on-one-address).
   - Does a reverse proxy run on this computer, for example Caddy or nginx? Then also put `CHATTER_WEB_PORT=8080` in the `.env` file. The proxy uses port 80, so Chatter cannot use it. See [Use HTTPS](./https.md).
6. Open a terminal in the `chatter` folder. (A terminal is the window where you type commands.) Run these two commands:
   ```bash
   docker load -i images.tar
   docker compose up -d
   ```
7. Open Chatter in your browser, for example `http://localhost`, and make sure that it works. Chatter does not start? Then port 80 is not available. See [Port 80 is in use](#port-80-is-in-use).

::: info Did you start Chatter from this repository's docker-compose.yml?
Back up, then run `docker compose pull`, then `docker compose up -d`.
:::
:::::

## Back up and restore {#back-up}

An older version of Chatter cannot always read the data of a newer version. So if you want to go back to the old version after an update, you need a backup.

On the Raspberry Pi card, the update makes a backup for you. You only need these steps on a computer.

These steps back up all of Chatter. To back up the history of one machine only, see [Back up and restore the history of a machine](./get-started.md#back-up-and-restore-the-history-of-a-machine).

### Make a backup

Open a terminal in the `chatter` folder. Run these commands. They stop Chatter, copy your data into 2 files in this folder, and start Chatter again.

```bash
docker compose stop
docker run --rm -v chatter_chatterbox-data:/data -v "$PWD":/backup alpine tar czf /backup/chatterbox-data.tar.gz -C /data .
docker run --rm -v chatter_victoriametrics-data:/data -v "$PWD":/backup alpine tar czf /backup/victoriametrics-data.tar.gz -C /data .
docker compose start
```

You now have `chatterbox-data.tar.gz` and `victoriametrics-data.tar.gz`. Keep them in a safe place.

::: warning Keep the backups private:
`chatter.db` holds the FTP passwords of the machines as plain text. See [Security](../security.md#keep-chatter-db-private).
:::

### Restore a backup

Open a terminal in the folder that holds the 2 backup files. Run these commands. They delete the data that Chatter has now, and put the backup in its place.

```bash
docker compose stop
docker run --rm -v chatter_chatterbox-data:/data -v "$PWD":/backup alpine sh -c 'rm -rf /data/* /data/.[!.]* && tar xzf /backup/chatterbox-data.tar.gz -C /data'
docker run --rm -v chatter_victoriametrics-data:/data -v "$PWD":/backup alpine sh -c 'rm -rf /data/* /data/.[!.]* && tar xzf /backup/victoriametrics-data.tar.gz -C /data'
docker compose start
```

::: info Do the commands say that a volume does not exist?
The commands use `chatter_`, the name of the folder in the Docker package. If you started Chatter from a different folder, run `docker volume ls`. It shows the full names. Change `chatter_` in the commands to the start of those names.
:::

## More about updates

### If an update goes wrong {#if-an-update-goes-wrong}

- If the new version does not start in 5 minutes, the Pi puts back the old version and its data. The page then shows **The new version did not start, so the old version and its data came back**. Data from the minutes between the backup and the roll back is lost.
- Version 1.9.0 and newer use port 80. If port 80 is not available on the Pi, the new version does not start. See [Port 80 is in use](#port-80-is-in-use).
- If the power goes off during an install, the Pi puts back the old version at its next start.
- Before each install, the Pi backs up your data to `/opt/chatter/backups/`. It keeps the last 2 backups.
- Chatter refuses an update file when the free space is less than 2 times the file plus 200 MB. **Settings > Updates** shows the free space. Before it installs, the Pi checks again. It also needs space for the unpacked file and the backup.
- To see the update log, log in to the Pi with SSH and run `journalctl -u chatter-update`.

For how the Pi checks and installs an update file, see [Updates on the Pi card](../security.md#updates-on-the-pi-card).

### Port 80 is in use {#port-80-is-in-use}

Version 1.9.0 and newer open port 80, so the address needs no port number. Older versions use only port 3001. Port 3001 still works, for older bookmarks and tools.

When port 80 is not available, Chatter does not start. Then port 3001 does not answer either. Port 80 is not available in these cases:

- A different program uses port 80. Examples are IIS on Windows, a different web server, or a reverse proxy on the same computer.
- Docker cannot open port 80. Rootless Docker, rootless Podman and Docker Desktop for Linux cannot open a port below 1024.

To find the cause on a computer, read the output of `docker compose up -d`. Look for one of these texts: `address already in use`, `port is already allocated`, `ports are not available` or `cannot expose privileged port 80`.

To fix it, move Chatter to a different port with `CHATTER_WEB_PORT`. Use a free port, for example 8080. Do not use 3001, because Chatter uses it too. An update does not change the `.env` file, so Chatter keeps this port.

**Computer with Docker:**

1. Open the file `.env` in the `chatter` folder. If the file does not exist, make a new text file with the name `.env` in the `chatter` folder. On Windows, make sure that the name does not end with `.txt`.
2. Add the line `CHATTER_WEB_PORT=8080`.
3. In the `chatter` folder, run `docker compose up -d`.
4. Open `http://localhost:8080`.

Nothing puts back the old version on a computer. Chatter stays stopped until you do these steps.

**Raspberry Pi card:**

The update helper puts back the old version by itself (see [If an update goes wrong](#if-an-update-goes-wrong)). The old version uses only port 3001, so open it at `http://chatter.local:3001`.

1. Connect to the Pi with SSH, and run `sudo nano /opt/chatter/.env`. Add the line `CHATTER_WEB_PORT=8080`, and save the file.
2. In **Settings > Updates**, install the update again.
3. Open `http://chatter.local:8080`.

### Check for updates on GitHub

Chatter checks GitHub for a new version when it starts, and then once each day. To stop this, turn off **Check for updates on GitHub** in **Settings > Updates**. If **Download version X** fails, use **Upload update file**.

### Back up the Pi card by hand

You can use the [backup commands](#make-a-backup) on the Pi too. First run `cd /opt/chatter`. Then put `sudo` before each `docker`.
