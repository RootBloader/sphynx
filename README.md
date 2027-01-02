# Sphynx

<a href="Design/"><img src="Design/Sphynx.svg" width="128" height="128" alt="Sphynx logo"></a>

**Sphynx** is a self-hosted media server that adds titles, artwork, search & watch history to videos you keep somewhere else, such as Nextcloud, a web folder or an S3 bucket. Catro is its app for iPhone, iPad, Mac & Apple TV, & you can [get the beta on TestFlight](https://testflight.apple.com/join/PjRZq8wH).

Video doesn't pass through Sphynx during playback. The server hands your device a temporary link, & the file goes straight from storage to the player; only an optional import extension moves files, by copying them into your library beforehand.

**To set up a server, follow the [guide](docs/GUIDE.md).** It uses Node.js 26 or the Docker image `ghcr.io/rootbloader/sphynx`. This page is the reference for settings, extensions & the API.

[Screenshots](#screenshots) · [Server](#server) · [Extensions](#extensions) · [API](#api) · [Development](#development)

## Screenshots

### Dashboard

<table>
  <tr>
    <td align="center" colspan="3" width="50%"><a href="screenshots/dashboard-overview.png"><img src="screenshots/dashboard-overview.png" alt="Sphynx dashboard, Overview"></a><br><b>Overview</b></td>
    <td align="center" colspan="3" width="50%"><a href="screenshots/dashboard-people.png"><img src="screenshots/dashboard-people.png" alt="Sphynx dashboard, People"></a><br><b>People</b></td>
  </tr>
  <tr>
    <td align="center" colspan="3" width="50%"><a href="screenshots/dashboard-extensions.png"><img src="screenshots/dashboard-extensions.png" alt="Sphynx dashboard, Extensions"></a><br><b>Extensions</b></td>
    <td align="center" colspan="3" width="50%"><a href="screenshots/dashboard-settings.png"><img src="screenshots/dashboard-settings.png" alt="Sphynx dashboard, Settings"></a><br><b>Settings</b></td>
  </tr>
</table>

### Catro

<table>
  <tr>
    <td align="center" colspan="3" width="50%"><a href="screenshots/catro-mac-home.webp"><img src="screenshots/catro-mac-home.webp" alt="Catro on Mac, Home"></a><br><b>Mac</b></td>
    <td align="center" colspan="3" width="50%"><a href="screenshots/catro-mac-continue.webp"><img src="screenshots/catro-mac-continue.webp" alt="Catro on Mac, Continue from Apple TV"></a><br><b>Continue from Apple TV</b></td>
  </tr>
  <tr>
    <td align="center" colspan="3" width="50%"><a href="screenshots/catro-mac-television.webp"><img src="screenshots/catro-mac-television.webp" alt="Catro on Mac, Television"></a><br><b>Television</b></td>
    <td align="center" colspan="3" width="50%"><a href="screenshots/catro-mac-series.webp"><img src="screenshots/catro-mac-series.webp" alt="Catro on Mac, Series"></a><br><b>Series</b></td>
  </tr>
  <tr>
    <td align="center" colspan="2" width="33%"><a href="screenshots/catro-apple-tv-home.webp"><img src="screenshots/catro-apple-tv-home.webp" alt="Catro on Apple TV, Home"></a><br><b>Apple TV</b></td>
    <td align="center" colspan="2" width="33%"><a href="screenshots/catro-apple-tv-details.webp"><img src="screenshots/catro-apple-tv-details.webp" alt="Catro on Apple TV, Details"></a><br><b>Details</b></td>
    <td align="center" colspan="2" width="33%"><a href="screenshots/catro-apple-tv-movies.webp"><img src="screenshots/catro-apple-tv-movies.webp" alt="Catro on Apple TV, Movies"></a><br><b>Movies</b></td>
  </tr>
</table>

<table>
  <tr>
    <td align="center" width="20%"><a href="screenshots/catro-iphone-duo-home.webp"><img src="screenshots/catro-iphone-duo-home.webp" alt="Catro on iPhone Duo, Home"></a><br><b>iPhone Duo</b></td>
    <td align="center" width="40%"><a href="screenshots/catro-iphone-duo-unfolded.webp"><img src="screenshots/catro-iphone-duo-unfolded.webp" alt="Catro on iPhone Duo, Unfolded"></a><br><b>Unfolded</b></td>
    <td align="center" width="40%"><a href="screenshots/catro-iphone-duo-television.webp"><img src="screenshots/catro-iphone-duo-television.webp" alt="Catro on iPhone Duo, Television"></a><br><b>Television</b></td>
  </tr>
</table>

<sub>Sprite Fright, Charge, Spring & Sintel © [Blender Foundation](https://studio.blender.org/films/), [CC BY](https://creativecommons.org/licenses/by/4.0/). Artwork from TMDB.</sub>

## Server

Sphynx is one Node.js 26 service with a SQLite database & no native modules. It listens on two ports.

| Port | Use |
| --- | --- |
| 941 (HTTPS) | The API for Catro. Change it under **Settings → Network** |
| 8788 (HTTP) | The dashboard, reachable only from the server itself, at `http://127.0.0.1:8788` |

The dashboard answers to that one address. Anything else, including `localhost` & a tunnel on a different local port, gets a 403 & "Use the local dashboard." To move it, run `npm start -- --admin-port PORT`. Add `--no-open` to stop the first start from opening a browser.

| Folder | Contents |
| --- | --- |
| [src/api](src/api/) | Routes, authentication & request schemas |
| [src/services](src/services/) | Libraries, playback, progress & accounts |
| [src/catalog](src/catalog/) | TMDB metadata, matching & browsing |
| [src/extensions](src/extensions/) | Runs & supervises extensions |
| [src/config](src/config/) | Encrypted settings, profiles & keys |
| [src/admin](src/admin/), [public](public/) | Dashboard |
| [src/console](src/console/) | Command line, which uses the dashboard's own routes |
| [migrations](migrations/) | The database schema, & later changes applied in order at startup |

### Libraries

A library is a place that already holds your videos. Sphynx lists its files & matches their names to TMDB; a scan never changes a file. The included extensions need an `https://` address with at least one video behind it, so they can't read a folder on the server's own disk unless something else serves that folder over HTTPS.

| Library | Needs |
| --- | --- |
| WebDAV folder | Nextcloud, or a server that redirects to temporary HTTPS links. Most plain WebDAV servers don't |
| Web folder | An HTTPS folder that lists its files & opens without a password. Anyone with a file's address can open it |
| S3 bucket | A read-only key that can list the bucket & read its files. Playback links last 12 hours unless you change it, & anyone with a link can open that video until then |
| Other services | A [storage extension](#write-one) & its connection settings |

Sphynx checks WebDAV every minute & other libraries every 5 minutes, unless their extension suggests another interval. You can change it for each library. A failed check removes nothing: Sphynx keeps the videos it already knows.

Seeking needs a host that supports range requests, & the viewer's device must be able to reach that host itself, because Sphynx only supplies the link.

A WebDAV or web folder library holds up to 10,000 videos in 1,000 folders, 16 levels deep. An S3 bucket holds up to 50,000 videos. These limits stop a scan that would otherwise never finish, such as one through folders that link to each other. One server can have 32 sources.

Search, collections & actor pages also show TMDB titles that may be unavailable. To hide those, turn on **Only show titles you can play** under **Settings → Search and Continue Watching**.

### New titles

Discovery extensions find versions of a movie or episode. Acquisition extensions can add a version to a library, in one or both of these ways:

- **Immediate playback.** Sphynx checks that the service can supply a playable version right away. When someone presses Play, the service may add the chosen version to the library.
- **Background import.** An administrator chooses a version & destination under **Sources → Library imports**, & can close the dashboard while the transfer runs. Sphynx saves the receipt & checks the destination before offering playback. A transfer can take hours & use a lot of data, so nobody else can start one.

The [NAS import example](extension_examples/nas-import/) copies your own videos from an HTTPS catalog you control into a WebDAV library. The extension runs on your server & every file passes through it, so plan for the bandwidth of both the incoming file & the outgoing upload.

The first discovery source is the primary. When someone opens a title, backups are searched if earlier sources found nothing playable; background checks for watchlisted titles use them too, unless you turn off **Use this backup for watchlist scanning**.

A slow source gets 6.5 seconds while a backup can still be asked or another source has found something, & 12 seconds when there's nothing else. If its answer arrives later, up to 20 seconds after the search began, Sphynx saves it, & the next try has it at once.

A source gets up to 60 requests a minute unless its extension sets another limit. If the source has a **Requests per minute** field, match it to the rate your service allows.

### Configuration

Everything the dashboard does also works from the command line while the server runs. With the server stopped, you can still change settings, people, sources & extensions, or restore a backup. At home, run `./sphynx` in the `sphynx` folder; on Windows, that's `node sphynx`. With Docker, run this in the folder with `compose.yml`:

```sh
docker compose exec sphynx sphynx status
```

A command that takes a FILE needs it inside the container, in `/data`. The guide shows how to [copy one in or out](docs/GUIDE.md#files-in-docker).

| Command | Use |
| --- | --- |
| `./sphynx status` | What's running, what needs attention & how each source is doing |
| `./sphynx setup` | Choose the administrator password, the first PIN & the TMDB token |
| `./sphynx sources add` | Connect a library or another source. Sphynx asks for each setting |
| `./sphynx scan` | Look for new files now. Add a library's name to scan only that one |
| `./sphynx files` | List the videos that weren't recognized & why |
| `./sphynx people add NAME` | Add a viewer. `people pin NAME` changes a PIN |
| `./sphynx set port 8787` | Change a setting. `settings` lists all of them with their limits |
| `./sphynx password` | Replace the administrator password, also when you forgot it |
| `./sphynx extensions install FILE` | Install or update an extension |
| `./sphynx backup FILE` | Save everything in one file. `restore FILE` puts it back |
| `./sphynx help` | List every command. `help sources` shows only those about sources |

A name can be shortened: `./sphynx sources test mov` finds the source called Movies. Leave the name out to pick from a list. Sphynx asks before it removes anything, & always asks for passwords, PINs & keys at a hidden prompt, because your shell saves the commands you type.

For scripts, `--json` prints the data instead of a table, `--yes` answers the "Are you sure?" questions & a failed command exits with code 1.

The console needs no administrator password. It proves to the server that it can read the encryption key, so run it from the account that runs Sphynx.

Data is in `data/`, beside the `sphynx` file. To keep it somewhere else, set `SPHYNX_DATA_DIR`, or add `--data-dir PATH` to both `npm start --` & `./sphynx`. A second server on the same folder waits 10 seconds for the first to stop, then exits.

| Variable | Use |
| --- | --- |
| `SPHYNX_LOG_LEVEL` | `debug`, `info`, `warn` or `error`. The default is `info` |
| `SPHYNX_LOG_FORMAT` | `color`, `plain` or `json`. The default is `color` in a terminal & in the Docker image, & `plain` anywhere else |
| `SPHYNX_DATA_DIR` | The data folder. The Docker image uses `/data` |
| `SPHYNX_DOCKER_DASHBOARD` | Makes the dashboard reachable through Docker's port mapping. Publish it on `127.0.0.1` only |
| `SPHYNX_CONTAINER_PORT` | The API port for the Docker health check, if it isn't 941 |
| `BACKUP_KEEP` | How many copies `node src/backup.ts` keeps when it runs. All by default |

`node src/backup.ts` copies the database into `data/backups/` while the server runs, so you can put it on a schedule. In Docker, run `docker compose exec sphynx node src/backup.ts /data`. These copies don't include the encryption key. The server's daily cleanup deletes the oldest ones beyond **Settings → Backups → Automatic backups to keep**, which is 7 by default & keeps all of them at 0.

### Logs

Sphynx writes one line per event to its standard output, with the time, the level & the part of the server it came from:

```text
[2026-12-30 14:32:07] [INF] [Library] 3 new items found (412 ms)
[2026-12-30 14:32:09] [WRN] [API] GET /v1/account/status 401 (code UNAUTHORIZED, from 192.0.2.10, 2 ms)
```

Levels have their own color: green for `INF`, yellow for `WRN` & red for `ERR`. With Docker, `docker compose logs -f sphynx` shows the same colors. A terminal leaves out the date.

At `info`, the log has everything from the dashboard's activity list, what extensions report & each API request answered with 401, 403, 429 or a 5xx error. `debug` adds every other request & the background jobs that had nothing to do. To collect logs with another program, set `SPHYNX_LOG_FORMAT` to `json`, which writes one JSON object per line.

### Security

Settings are encrypted with AES-256-GCM. PINs & the administrator password are stored as scrypt hashes. Titles, device names & watch history aren't encrypted, so keep `data/` & its backups private.

The encryption key is kept apart from the database:

| System | Where the key is |
| --- | --- |
| macOS | The login Keychain. The entry depends on the data folder's path, so moving the folder loses the key unless you exported it |
| Windows | `data/.secrets/master.dpapi`, protected by DPAPI for the Windows account that runs Sphynx |
| Linux & Docker | `data/.secrets/master.key` |

**Without the key, the server won't start & nobody can recover its settings.** A file from **Download backup** contains the key, & so does one from `./sphynx key export FILE`. Copies made by **Back up now** don't.

Sphynx always serves HTTPS with a certificate of its own, made on the first start, valid for 10 years & kept in `data/tls`. Catro accepts the first certificate it sees & from then on only that one. Sign in for the first time on a network you trust.

For a certificate that browsers & devices already trust, put a proxy such as Caddy in front. Forward to `https://sphynx:941`, pass on `X-Forwarded-For` & allow requests to stay open for 40 seconds, because devices wait up to 25 for updates.

| Sign-in | Limits |
| --- | --- |
| Viewers | Five wrong PINs lock sign-in for the rest of a 25-minute window. The count covers the whole server, so a stranger's guesses also stop your viewers from signing in with theirs. Devices already signed in keep working |
| Devices | A session ends after 30 idle days or 180 days in total. Each profile keeps its 25 most recently used devices |
| Dashboard | Six wrong passwords in 15 minutes lock it. A session ends after 30 idle minutes or 8 hours |

Anyone who can reach the API port can read `/ready`, `/v1/server/info` & `/openapi.json` without signing in, which includes the server's version. Everything about your library needs a session.

Sphynx itself contacts only `api.themoviedb.org`; extensions contact the services you set up in them. Catro loads artwork from `image.tmdb.org` & video from your storage, so both see the viewer's IP address. The [log](#logs) lists API requests answered with 401, 403, 429 or a 5xx error, with their path & the device's IP address. At the `debug` level it lists all of them. PINs, tokens & search text are left out.

## Extensions

An extension connects Sphynx to a service. WebDAV, web folders & S3 are included, & **Extensions → Install from file** adds others. The [examples](extension_examples/) are ready to install: one [plays public domain films from archive.org](extension_examples/archive-org/), & [NAS import](extension_examples/nas-import/) copies your own videos to WebDAV. You can also write your own.

**An extension is code that runs on your server.** Each runs in its own process, sees only its own settings & can use the network. It can't write files or start programs, & it reads only its own folder unless it asks for file access, which the dashboard shows before you install it.

Node's permission model sets these limits. They catch mistakes & won't stop hostile code, so install only files from people you trust.

### Write one

The [SDK guide](sdk/README.md) covers discovery, acquisition & namespaces. Extensions use protocol 2.

An extension is a folder with a `manifest.json` & `src/index.ts`. Copy [json-library](sdk/examples/json-library/) for a library, or [release-filter](sdk/examples/release-filter/) for hooks, events & tasks. Then build & check it from the root of this repository, & install the `.sphynx` file on the dashboard or with `./sphynx extensions install FILE`.

```sh
npm run extension -- build sdk/examples/json-library --out /tmp/packages
npm run extension -- check /tmp/packages/json-library.sphynx
```

```ts
import { defineExtension } from '@sphynx/extension-sdk';

defineExtension({
  integrations: {
    // The key matches the integration ID in the manifest.
    list: {
      async test(ctx) { /* Check the settings before they are saved. */ },
      storage: {
        async *list(ctx) { /* Yield files. */ },
        async link(ctx, file) { return { url: 'https://…', expiresInMs: 900_000 }; },
      },
    },
  },
});
```

| Part | Does |
| --- | --- |
| `storage` | Lists a library & returns links. `revision` can skip a listing when nothing changed |
| `discovery` | Searches a service for versions of a title |
| `acquisition` | Checks immediate availability or handles explicit background imports, progress & cancellation |
| Hooks | `discovery.results`, `sources.order`, `library.identify`, `metadata.title` |
| Events | `server.started`, `library.synced`, `acquisition.completed`, `progress.updated` |

Every field is documented in [manifest.ts](sdk/src/manifest.ts), [extension.ts](sdk/src/extension.ts) & [protocol.ts](sdk/src/protocol.ts). Get these four right first:

- Return a direct HTTPS link the player can open by itself.
- Throw if a listing is incomplete. An empty listing means the library is empty, & its titles disappear.
- Keep each file's `ref` stable, because watch history depends on it.
- Pass `ctx.signal` to every request & let errors through. The SDK turns an HTTP 401 or 429 into the reason that sets the wording & retry time. Throw an `ExtensionError` where your service means something else.

To test without a server, use `connectExtension` from `@sphynx/extension-sdk/testing`. To work in a project of your own, see the [SDK guide](sdk/README.md).

## API

The [OpenAPI schema](docs/openapi.json) has every field, & a running server serves it at `/openapi.json`. All paths below start with `/v1`. `GET /ready` checks the server itself.

The API can change until Sphynx reaches 1.0. The [changelog](CHANGELOG.md) lists each change.

Send the session token as `Authorization: Bearer TOKEN`. Titles use TMDB IDs: `movie:123`, `tv:42` & `episode:42:1:3` for show, season & episode.

| Request | Use |
| --- | --- |
| **Connect** | |
| `GET /server/info` | Name, version, API version & TLS status with the certificate fingerprint. No sign-in |
| `POST /connection/pair` | Sign in with a PIN & device details |
| `POST /connection/requests` | Ask a signed-in device for approval. Poll `GET /connection/requests/{id}` for the result |
| `DELETE /connection` | Sign out |
| **Account** | |
| `GET /account/status` | Current profile & connection |
| `PUT /account/pin` | Change your own PIN in Catro on iPhone, iPad or Mac. Signs out the profile's other devices. The dashboard can change anyone's PIN under **People** |
| `GET`, `PUT`, `DELETE /account/photo` | Profile photo, a base64 JPEG up to 512 KiB |
| `POST /account/devices/approve`, `/deny` | Answer another device's six-digit code |
| `GET`, `PUT`, `DELETE /account/home` | The shelves this profile has on [Home](#home), their order & whether watched titles are hidden |
| `POST /account/reset` | Clear history, watchlist, Home's arrangement & alert settings |
| `GET`, `PUT /account/notifications` | Alert settings |
| `PUT /account/notifications/inbox` | Collect & acknowledge alerts |
| `DELETE /account/notifications/device` | Stop alerts on this device |
| **Browse** | |
| `GET /catalog` | Available titles & the [pages](#pages) that show them. `?since=VERSION` returns only the titles that changed |
| `GET /content?q=TEXT` | Search titles, people & collections. Includes titles that may be unavailable unless the server hides them |
| `GET /content?key=KEY` | Details, seasons & playable versions |
| `GET /content?key=KEY&view=sources` | Playable versions & any active server preparation for a movie or episode |
| `GET /content?key=KEY&view=preparation` | Last reported preparation status for the movie or episode, without a new search |
| `POST /content/downloads` | Check up to 32 episodes of one season, streamed as NDJSON |
| `GET /collections/{id}`, `/people/{id}` | Movie collection, or a person's credits |
| `GET /similar/{key}` | Up to 12 available titles like this one, best first |
| `GET /watchlist`, `PUT /watchlist/{key}` | Read or change the watchlist |
| **Play** | |
| `POST /playback/resolve` | Get a temporary link for a version |
| `GET`, `POST /progress` | Read changes or report positions |
| `POST /progress/keep-alive` | Hold a paused video open near its end |
| `GET /history` | Recently finished titles |
| `GET`, `POST /playback/presence` | What the profile's devices are playing |
| `POST /playback/presence/{session}/takeover` | Continue on this device |
| `GET /changes` | Wait up to 25 seconds for something to change |

### Errors

```json
{ "error": { "code": "VERSION_UNAVAILABLE", "message": "…", "retryable": false, "userMessage": "…" } }
```

Show `userMessage` to the viewer & follow `retryable` & the `Retry-After` header. `VERSION_UNAVAILABLE` means only that version failed, so try another.

An app that's too old for the server gets a 426 `UPDATE_REQUIRED` when it signs in, loads the catalog, asks for changes or starts a video. It stays signed in & can still send the progress it has saved. Sphynx reads `Name/x.y.z` in the `User-Agent` header & checks only the apps listed in [clientVersion.ts](src/api/middleware/clientVersion.ts). For now that's Catro.

### Pages

The catalog lists every tab & genre page in order, each with its shelves & a `grid` of all its titles. Show them as they come. Names, order & contents can change with the server, but a page's `id` & a shelf's `id` within it don't.

A shelf has its titles in `keys`, unless its `content` is `continue`, `watchlist` or `downloads`. Those are always listed. The app fills them from `continueWatching`, the watchlist & the device, & hides them while they're empty. After a history reset, drop `continueWatching` & the shelves marked `personal`.

Each shelf of a page leads with titles that no shelf before it has. Titles that are on one already come last, & only if there aren't 24 others. A `ranked` shelf keeps its order, so the shelves above it put its titles last. `continue`, `watchlist` & `downloads` don't count: a title on the watchlist can still lead another shelf.

`pages` & `continueWatching` are always complete, also with `since`.

### Home

Each profile can choose its own Home shelves. `GET /account/home` lists all it can have from top to bottom, including the ones that are off, such as `recent` & `top-10` at first. To change them, `PUT` the list back in the new order:

```json
{ "shelves": [{ "id": "continue", "shown": true }, { "id": "recent", "shown": true }, { "id": "trending", "shown": false }] }
```

One that's left out is turned off & goes last. `DELETE` brings back the standard shelves, & so does a history reset. The other pages are the same for everyone.

`hideWatched` says whether to hide watched titles on the shelves marked `hidesWatched`. `PUT` it by itself to change it. It's missing until a device saves it, so each device keeps its own setting until then.

The catalog & `GET /progress` both have a `homeVersion` once a profile has changed Home. When they differ, another device changed it: load the catalog & `/account/home` again.

### Playback

1. Load the versions with `GET /content?key=KEY`.
2. Send `{"key": "movie:123", "versionId": "…"}` to `/playback/resolve`.
3. Open the returned link exactly as it is. Don't save it, log it or send it the session token.
4. If the link fails or expires, resolve again with `refresh: true`.

Add `automatic=true` to a content request to get versions in the best order for the device. `audioLanguage`, `maxHeight`, `supportsHDR` & `preferHDR` refine it.

A version with `part` holds only that part of a double episode. When it ends, play the version whose `id` is in `nextPart`, with the same `key`, before you go to the next episode. A version without `part` has the whole episode, & those come first.

### Server preparation

An existing version stays playable while another is being prepared. During a background import, a source list can include a `preparation` object:

```json
{
  "availability": "unavailable",
  "sources": [],
  "preparation": { "state": "transferring", "progress": 0.67 }
}
```

The state is `queued`, `preparing`, `transferring` or `processing`. `progress` is optional & runs from 0 to 1. It can reach 1 before the library has verified the file, so take what's playable from `availability` & `sources`, not from the fraction.

While the title is on screen & has an active preparation, check `view=preparation` about every 15 seconds. It needs a session & returns only the `preparation` object of the oldest active import for that movie or episode. `{"preparation":null}` means there's no active import: the job may have finished, failed or been cancelled, so refresh the sources once to see what's playable.

### Progress

- Report every 10 seconds & after seeking. Send `stopped: true` on exit & `completed: true` at the end.
- Keep unsent updates with their original time & send up to 100 at once. The newest time wins.
- A video counts as finished if you stop near its end: the last 8% of a film, because film credits run longer, or the last 5% of anything else. The window is between 2 & 10 minutes long. `GET /progress?since=VERSION` returns the rule as `finishWindow`. Videos of two minutes or less have no such window.
- While paused inside that window, call `/progress/keep-alive` every 15 seconds, & send the window you use as `finishWindowSeconds` with each update. Sphynx finishes a video whose player goes quiet there for 35 seconds, which allows for a missed call. Without `finishWindowSeconds` it never does.
- Send `hidden: true` to remove a title from Continue Watching without losing its position.
- To mark an episode as played or unplayed, send `completed` with `positionSeconds: 0`. Continue Watching stays on the episode someone last played for 10 seconds or more, & passes over the ones they marked as played. A show they removed stays removed until they play it, or mark the suggested episode as unplayed.
- `rewatch` is true while someone is playing an episode again after finishing it, & after they finish it again. They get every episode after it, including the ones they only marked. Send it with an update if the device was offline when the episode was finished or marked.
- Each reset raises the profile's `generation`. Send it as `X-Profile-Generation` when you write progress, the watchlist, Home's shelves or alert settings. On a 409 `PROFILE_RESET`, drop local history & queued updates, then load everything again.

### Staying up to date

Send the last versions you have to `/changes?catalog=…&progress=…&presence=…&wait=25`. It answers as soon as one differs, or after the `wait` you asked for, & you then reload the changed part from its usual path. `/catalog` & `/watchlist` support ETags.

Sphynx doesn't push alerts. Catro collects them while it's open & when iOS allows a background refresh. An alert expires after seven days.

## Development

You need Node.js 26 & OpenSSL. `npm run dev` restarts the server whenever a source file changes.

```sh
npm ci
npm run dev
npm run check
```

`npm run check` runs type checking, the tests & the API schema comparison, & checks that the built files in `extension_examples` match their source. After changing a route, run `npm run --silent openapi > docs/openapi.json`.

After changing an included extension, run `npm run extensions` & restart. After changing the NAS import example, raise the version in its `manifest.json`, run `npm run examples` & commit the new `.sphynx` file. A change to shared code can also put that file out of date, & the check tells you.

To try your changes in Docker, build an image from your clone:

```sh
docker build -t sphynx-server --build-arg SPHYNX_BUILD=$(( $(cat SPHYNX_BUILD_BASE) + $(git rev-list --count HEAD) )) .
```

Then set `image: sphynx-server` in `compose.yml` & run `docker compose up -d --wait` on the same machine. `SPHYNX_BUILD` is the build number. An image has no Git history to count, so without it the dashboard shows `0.4.0` instead of a number such as `0.4.0.57`.

Pull requests are welcome. Run the tests first & say what you tested.

## Releasing

A push to `main` that changes `SPHYNX_VERSION` publishes a release with no further step. GitHub doesn't run the tests, so run them before pushing.

1. Put the new number in `SPHYNX_VERSION`, then run `npm run --silent openapi > docs/openapi.json` to update the API document.
2. In `CHANGELOG.md`, change `[Unreleased]` to `[x.y.z] - YYYY-MM-DD` & add an empty `[Unreleased]` above it. Commit all three files as `Release x.y.z`.
3. Run `npm run check`. Don't push if it fails.
4. Push.

The Release workflow builds the Docker image for `linux/amd64` & `linux/arm64`, pushes it to `ghcr.io/rootbloader/sphynx` as `x.y.z` & `latest`, then publishes the GitHub release with that changelog section. The build number starts at 7 and increases with each commit.

Each [release](https://github.com/RootBloader/sphynx/releases) includes `sphynx-debian-sources.tar` with the Debian source packages for both platforms. The workflow reads the installed versions from the same Docker stage as the server and stops before pushing the image if a source package is missing. The archive contains one copy when both platforms match.

If the image fails to build, nothing is published. While the section still says `Unreleased`, the workflow stops without publishing. It also fails if the section is empty, if `docs/openapi.json` has another version or if a newer version is already released. Fix the cause, push, then run the workflow by hand from the Actions tab, because a push that leaves `SPHYNX_VERSION` alone doesn't start it.

## License

© 2026 Thomas Finnell. Sphynx is available under the [MIT License](LICENSE). [NOTICE](NOTICE) covers the libraries it includes.
