# Install on a computer

Chatter runs on Windows, Mac, or Linux, with Docker. It needs no internet.
For a Raspberry Pi, see [Install on a Raspberry Pi](./raspberry-pi.md).

## System requirements

| | You need |
|---|---|
| **Computer** | Windows, Mac, or Linux, with an Intel, AMD, or 64-bit ARM processor |
| **Docker** | [Docker Desktop](https://www.docker.com/products/docker-desktop/) (Windows or Mac) or Docker Engine 28 or later (Linux) |
| **FANUC machines** | The `amd64` package. A Mac with Apple silicon runs it with emulation. See [FANUC machines](../guide/fanuc.md). |

::: warning Docker Engine 28 or later
On Linux, an older Docker Engine lets other computers reach the alert port 3002 of Chatter. This port has no login, so a person can send false alerts. To see the version, run `docker version`. See [Security](../security.md#keep-victoriametrics-and-vmalert-closed).
:::

## Install

1. Open the newest release on the GitHub **Releases** page. Download the Docker package for your computer:

   | Your processor | Download |
   |---|---|
   | Intel or AMD (most Windows and Linux computers) | `chatter-<version>-docker-amd64.zip` |
   | 64-bit ARM, such as a Mac with Apple silicon | `chatter-<version>-docker-arm64.zip`. It cannot read FANUC machines: for FANUC, use the `amd64` package. |

   ::: info Not sure?
   The table **Which file do I need?** on the release page tells which file is for which computer.
   :::

2. Unzip it. Open a terminal in its `chatter` folder.

   ::: warning Warning:
   Keep the folder name `chatter`. Docker uses the name to find your data.
   :::

3. Load the images, then start Chatter:
   ```bash
   docker load -i images.tar
   docker compose up -d
   ```
4. Open `http://localhost`. From another computer on your network, use `http://<this computer's IP>`.

   Chatter uses port 80, so the address needs no port number. Is port 80 not available, for example because IIS or a web server uses it? Then Chatter does not start. See [Port 80 is in use](../guide/update.md#port-80-is-in-use). Port 3001 also works, for older bookmarks and tools.

   Chatter answers on all the addresses of this computer. Does the computer have two networks, for example one for the office and one for the machines? To open Chatter on one network only, set `CHATTER_BIND_ADDRESS` to an IP address in a `.env` file. See [Publish Chatter on one address](../security.md#publish-chatter-on-one-address). When you update Chatter, keep the `.env` file in the `chatter` folder.
5. Do the steps in [Get started](../guide/get-started.md).

`chatter/README.txt` in the package has the same steps.

> [!WARNING]
> **Chatter runs already from a folder of this repo?** Do not install the package. It starts a new Chatter with no machines and no users.
> Update the old Chatter in its own folder: run `docker compose pull`, then `docker compose up -d`.
