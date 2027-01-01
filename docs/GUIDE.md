# Set up a Sphynx server

Sphynx adds artwork, search & watch history to videos you keep somewhere else. This guide gets a server running, connects Catro to it, & covers backups, updates & removal; settings, limits & the API are in the [README](../README.md).

You need:

- A place that holds your videos & has an `https://` address: Nextcloud, a web folder that lists its files without a password, or an S3 bucket. Sphynx can't read a folder on its own disk, & most plain WebDAV servers don't work. The [library table](../README.md#libraries) says why
- A free [TMDB](https://www.themoviedb.org/settings/api) account, for titles & artwork. Copy the long read access token, not the short API key
- A computer that stays on, or a VPS with a domain name

## 1. Start the server

### At home

These steps use Node.js. To use Docker instead, see the [end of the next section](#on-a-vps-with-docker).

Install [Node.js 26](https://nodejs.org), Git & OpenSSL, then run:

```sh
git clone https://github.com/RootBloader/sphynx.git
cd sphynx
npm ci
npm start
```

The first start opens the dashboard. Your settings, database & certificate go into a new `data` folder here, so leave this folder where it is; on macOS, moving it loses the encryption key.

On Linux, a normal account often can't use port 941. Sphynx then exits with "Sphynx isn't allowed to open port 941 here." Choose a higher port & start again:

```sh
./sphynx set port 8787
npm start
```

Sphynx runs until you close the terminal. To start it with the computer, have your system run `npm start -- --no-open` in this folder, from the same account that set it up, because the encryption key belongs to that account. On macOS that account must also be logged in, since the key is in its login Keychain.

### On a VPS with Docker

You need Docker Engine 28 or newer, ports 80 & 443 open & a domain whose DNS record points to the server. Older Docker versions can expose the dashboard to other computers on the same network. Caddy gets the certificate for your domain.

One file is enough. It downloads the published image, `ghcr.io/rootbloader/sphynx`, which runs on `linux/amd64` & `linux/arm64`.

1. On the server, make a folder & download the Compose file into it.

   ```sh
   mkdir sphynx
   cd sphynx
   curl -fL https://raw.githubusercontent.com/RootBloader/sphynx/main/compose.example.yml -o compose.yml
   ```

2. Near the end of `compose.yml`, replace `sphynx.example.com` with your domain.
3. Start it.

   ```sh
   docker compose up -d --wait
   ```

4. On your own computer, open a tunnel to the dashboard & leave it running. Keep both port numbers, because the dashboard refuses any address except `127.0.0.1:8788`.

   ```sh
   ssh -NT -L 127.0.0.1:8788:127.0.0.1:8788 user@server
   ```

If you'd rather stay in the terminal, skip the tunnel & [set it up there](#in-the-terminal).

The container restarts by itself after a crash, & whenever Docker starts. Your data is in a Docker volume, not in this folder.

Docker at home needs no domain & no tunnel. Download the file as in step 1. In `compose.yml`, uncomment `- "941:941"` & remove the `caddy` service, its `caddy-data` volume & the `configs` section. Then start it as in step 3 & open the dashboard on the same computer.

## 2. Set it up

Open the dashboard at <http://127.0.0.1:8788> right after the first start, because whoever opens it first chooses the password. `localhost` doesn't work here. The dashboard asks for:

1. An administrator password of at least 8 characters
2. A library
3. Your TMDB token
4. A six-digit PIN for the first profile

You can skip a step & finish it later. **Overview** lists what's left. Add other viewers under **People**, up to eight in all. Each gets their own PIN, watchlist & history.

### In the terminal

The command line does the same without a browser. Run these in the `sphynx` folder & answer the questions:

```sh
./sphynx setup
./sphynx sources add
./sphynx status
```

With Docker, use `docker compose exec sphynx sphynx` instead of `./sphynx`, such as `docker compose exec sphynx sphynx setup`. `./sphynx help` lists every command, & the [README](../README.md#configuration) explains the most common ones.

## 3. Connect Catro

On iPhone, iPad or Mac, choose **Add Server**, then **Sphynx**. On Apple TV, choose **Sphynx**, then **Manual Login**, or **Sign in with iPhone** once your phone is signed in. Enter the server's address & your PIN.

| Server | Address to enter |
| --- | --- |
| At home | The computer's address, such as `192.168.1.50` |
| VPS | Your domain, such as `sphynx.example.com` |

Add the port if it isn't 941 at home or 443 on a VPS, for example `192.168.1.50:8787`. The home address works only on your own network.

## Optional background imports

The included extensions only read your libraries. To copy videos from your own HTTPS catalog to a NAS, follow the [NAS import setup](../extension_examples/nas-import/README.md). With that or another import extension installed, import a title from the dashboard:

1. Go to **Sources → Library imports → Add title**.
2. Choose a movie or episode.
3. Check the version & destination, then confirm.

Some extensions keep background imports off until you turn them on in their settings.

The dashboard & the title's page in Catro show progress when the service reports it. Other versions stay playable. A transfer can reach 100% while the server is still checking the file, & the server keeps checking for up to seven days.

Changing the service or destination settings would interrupt a transfer, so finish or cancel it first. If the service can't cancel, or a cancellation fails, choose **Stop** to stop tracking the import. The service may still finish the transfer.

## Stay safe

- Keep the dashboard on port 8788 private. Use the SSH tunnel to reach it from elsewhere.
- A VPS sign-in page is open to the internet, protected by a six-digit PIN. Five wrong attempts lock sign-in for everyone until a 25-minute window ends. To limit who can reach it, restrict port 443 in your provider's firewall. Docker bypasses firewalls such as `ufw`.
- At home, connect each device for the first time on your own network. Catro remembers the certificate it sees then & refuses any other.
- Install only extensions from people you trust. They run as code on your server.

## Back up

Back up from the dashboard, under **Settings → Backups**.

| Backup | What it's for |
| --- | --- |
| **Back up now** | Saves a copy on the server. Choose **Restore** next to it to go back. It only works on this server, because it doesn't include the encryption key |
| **Download backup** | One file with your settings, people, watch history, catalog, keys, certificate & extensions. It works on any server. Videos aren't included. Keep it somewhere safe |

In the terminal, `./sphynx backup` does the first & `./sphynx backup FILE` the second. The file is locked with your administrator password from that moment. Without that password, it can't be opened.

**Download a file now & then.** The settings are encrypted, & if the server's disk or Docker volume is lost, its key & every copy on it go too. Sphynx makes backups by itself only before an update changes the database, before a catalog rebuild & before a restore, & all of those stay on the same server.

To restore on a new server, open its dashboard, choose **Restore from a backup** on the first page & select the file. On a server that's already set up, use **Settings → Backups → Restore from a file**. In the terminal, run `./sphynx restore FILE` on either. Sphynx saves the current state first, then restarts. Devices stay signed in if the server keeps the same address.

### Files in Docker

The dashboard downloads & uploads files through your browser, so nothing extra is needed there. The command line only sees files inside the container. Save a backup in `/data`, then copy it out & delete the copy inside:

```sh
docker compose exec sphynx sphynx backup /data/my.sphynxbackup
docker compose cp sphynx:/data/my.sphynxbackup .
docker compose exec sphynx rm /data/my.sphynxbackup
```

To restore one, send it in first. `docker compose cp` would make root its owner, & Sphynx, which doesn't run as root, couldn't open it.

```sh
docker compose exec -T sphynx sh -c 'cat > /data/my.sphynxbackup' < my.sphynxbackup
docker compose exec sphynx sphynx restore /data/my.sphynxbackup
```

The first of these also works for an extension's `.sphynx` file, followed by `sphynx extensions install`.

## Update

1. Download a backup.
2. At home without Docker, stop the server.
3. In the `sphynx` folder, get & start the new version.

   | Setup | Run |
   | --- | --- |
   | At home | `git pull`, then `npm ci`, then `npm start` |
   | Docker | `docker compose pull`, then `docker compose up -d --wait` |

Your data stays, as long as you update this folder at home instead of replacing it. Before an update changes the database, Sphynx leaves a copy beside it named `app.db.pre-vN.bak`, where `N` is the number of the first change. The dashboard shows the version & a build number, such as `0.4.0.57`.

Docker installs the newest release because `compose.yml` says `:latest`. To stay on one version, change that to a tag such as `:0.4.0`.

**An older version doesn't undo a database change.** It starts on the newer database without a warning, so changing the tag alone isn't a way back. Start the older version with an empty data folder or volume, then restore the backup you downloaded before the update.

## Remove Sphynx

This deletes your settings, people & watch history. Your videos stay where they are.

- **At home.** Stop the server & delete the `sphynx` folder. On macOS, also delete the `io.github.rootbloader.sphynx` item in Keychain Access.
- **Docker.** Run `docker compose down -v` in the `sphynx` folder, then `docker image rm ghcr.io/rootbloader/sphynx:latest`, & delete the folder with `compose.yml`. Without `-v`, the first command keeps your data.

## If something is wrong

`./sphynx status` lists what needs attention, & `./sphynx activity` what happened recently. The [log](../README.md#logs) has more: at home it's in the terminal that runs Sphynx, & with Docker, `docker compose logs -f sphynx` shows it.

| Problem | Try this |
| --- | --- |
| The dashboard says "Use the local dashboard" | Open exactly <http://127.0.0.1:8788>, & use port 8788 on both sides of the SSH tunnel. |
| Catro can't find the server | Check the address & port, that the device is on the same network, & that a firewall on the server isn't blocking the port. On Apple devices, allow Local Network access for Catro. |
| Catro says the server's certificate changed | The server was set up again without its backup, or something else is answering at that address. Find out which. If the server is yours, sign out in Catro & sign in again. Signing out deletes that device's downloads & any progress it hasn't sent. |
| Nobody can sign in with a PIN | Someone entered five wrong PINs. Wait 25 minutes. |
| A video is missing | Under **Sources**, follow the link to review unrecognized videos. It shows why each file wasn't matched. Clear names work best: `Movie (2020).mkv` or `Show (2020) S01E02.mkv`. |
| A title is unavailable, then plays on the next try | Its source took more than 12 seconds to answer, or 6.5 with a backup. Sphynx kept the answer for the next try. `./sphynx activity` names the source & its time. |
| New videos take too long to appear | Open the library under **Sources** & choose **Scan now**, or shorten its interval. |
| Someone forgot their PIN | Set a new one under **People**. Their devices must sign in again. |
| You forgot the administrator password | Run `./sphynx password`, or with Docker, `docker compose exec sphynx sphynx password`. The server can keep running. |
| The server says "Encryption key missing" | If you moved the folder on macOS, move it back. Otherwise rename `data`, start again & choose **Restore from a backup** with a file you downloaded. |
