# Changelog

What changes in each version of Sphynx, newest first.

## [Unreleased]

## [0.8.1] - 2027-01-02

- **Automatic quality.** On an HDR screen, the version with the higher bitrate goes first, whichever kind of HDR it has. Dolby Vision leads only if its bitrate is within 20% of the highest. An 18 Mbps Dolby Vision file used to beat a 70 Mbps HDR10 one. Resolution & audio language still come first, & screens without HDR keep their order.

## [0.8.0] - 2027-01-01

- **Home shelves.** Each profile can choose which shelves Home has & in what order, through `/v1/account/home`. Recently added & Top 10 by popularity are new choices, turned off at first. Whether Recently added hides watched titles is saved there too. Its other devices load the new Home within seconds. Movies, TV & genre pages stay the same for everyone.
- **Fewer repeats.** Every shelf leads with titles that no shelf above it has. A trending new release could lead three or four of them. Repeats go last, & only when a shelf can't get to 24 titles without them, so no shelf gets shorter or goes missing.

## [0.7.0] - 2027-01-01

- **Pages.** Sphynx decides which tabs, genre pages & shelves there are, what's in them & in what order. Movies, TV & each genre fill their shelves from their own titles instead of from what Home shows, so 24 trending movies no longer leave TV without a trending shelf. `GET /v1/catalog` lists them as `pages` & no longer has `collections` or `recentlyAdded`.
- **Old apps.** A version of Catro that's too old for the server is told to update when it signs in, loads the library or starts a video. Live updates stop too. It stays signed in & can still send the progress it has saved.
- **Similar titles.** An app can ask for up to 12 titles from your library like the one on screen: TMDB's recommendations first, then titles that share its genres. If TMDB doesn't answer, the genres decide alone.

## [0.6.3] - 2027-01-01

- **Double episodes in two files.** Some releases split an episode that TMDB lists as one, such as a 104-minute season opener, into `S02E01.PART1` & `S02E01.PART2`. Sphynx took the larger file for the whole episode, so the first half could be missing. It now lists both halves, says which part each one is & puts any file with the whole episode first. Playing them one after the other needs an app that reads `nextPart`.
- **Marking episodes.** Marking an episode or season as played or unplayed no longer moves the show in Continue Watching. Marking season 1 while you were on S3E4 could send you to S2E1. Now it moves on only when you mark the episode you're on, & it passes over what you marked. The app has to send marks at position 0.
- **Removed shows.** Marking an episode of a show you removed from Continue Watching no longer brings it back. Neither does marking one in a show you last played more than 90 days ago. Playing it does.
- **Rewatching.** Continue Watching no longer skips a season you've seen when you get to it from an earlier one. An episode you rewatched offline counts too, once the device syncs, even if you left during its credits. Rewatching a file with two episodes goes on to the one after them.

## [0.6.2] - 2027-01-01

- **Slow sources.** A source gets 20 seconds to answer a search instead of 6.5. An answer that comes after someone stopped waiting is saved, so their next try has it. Until now, it was thrown away & the search began again.
- **Only one source.** When there's no backup to ask, people wait up to 12 seconds for a source instead of 6.5.
- **Extensions that hang.** One that stops answering during a search is started again. Sphynx noticed that only in other calls.
- **Activity.** A failed search says what went wrong, such as `login refused` or `unexpected response`, & a slow source is listed with its time.
- **TMDB outages.** A source that needs an IMDb ID no longer counts as failing when TMDB doesn't answer.
- **Extension SDK 2.2.** Errors from `httpRequest` & `JSON.parse` get their reason by themselves, so a service that answers HTTP 429 gets its pause without extra code. `timeoutMs` is optional, & the [SDK guide](sdk/README.md#time-limits) lists how long each call may take.

## [0.6.1] - 2026-12-31

- **Original titles.** A show or movie that is released only under its title in its own language is found, as long as TMDB has no other show, or movie from the same year, under that name. The usual title is still searched first.
- **Files without a show name.** A file such as `1x01 Arrival.mkv` plays when its pack is listed as that season of the show & the file has the episode's number & title. It was refused if the storage service had named the pack after one of its files.
- **archive.org example.** An extension in `extension_examples` finds, adds & plays public domain films from archive.org without an account.

## [0.6.0] - 2026-12-30

- **Command line.** `./sphynx` does everything the dashboard does, such as `./sphynx sources add`, `scan`, `files` & `restore`. With Docker, it's `docker compose exec sphynx sphynx`. The server can keep running, & the earlier `node src/console.ts` commands still work.
- **Forgotten password.** `./sphynx password` replaces the administrator password without stopping the server.
- **Logs.** Each event is one line with its time, level & source, in color in a terminal & in `docker compose logs`. `SPHYNX_LOG_LEVEL` & `SPHYNX_LOG_FORMAT` change how much it shows & whether it's color, plain text or JSON.
- **Quieter logs.** API requests are listed only at the `debug` level, except those answered with 401, 403, 429 or a 5xx error.
- **Startup problems.** If a port is taken or not allowed, Sphynx names the port & the command that changes it.
- **Quick restarts.** Sphynx waits up to 5 seconds for a server that is still closing the database. Until now, it gave up at once.
- **One server per folder.** A second server on the same data folder now exits instead of overwriting the first one's settings.

## [0.5.0] - 2026-12-30

- **Request limits.** Extensions keep their own request limits through the SDK & count each request they send. Until now, Sphynx counted searches, so a search that sent three requests counted as one. Extensions built before this version are still counted by search.
- **Requests per minute.** Every source that lets you choose its limit has the same field for it. A number you saved before stays.
- **Extension forms.** A field can stay hidden until another one is filled in, such as a limit that only applies to a separate API key.

## [0.4.3] - 2026-12-29

- **Episode files.** Names that carry an audio layout, such as `DDP5.1` or `AAC2.0`, are matched in shows whose seasons are numbered differently on TMDB. They were read as half episodes & refused.
- **Wrong episodes.** A file whose title belongs to another episode is refused even when a tag such as `[R]` or `SD DVD` follows the title, or the wording differs a little. Half of a double episode no longer stands in for a different one.
- **Packs in another order.** When a pack has an episode under another number, the file with that episode's title opens.
- **Episode search.** An anime episode that files number without a season, such as `Show - 1225`, is also looked for in the show's full list of releases.
- **Double broadcasts.** Entries that TMDB lists as `duplicate` no longer shift every later episode onto the wrong file. They show as unavailable. Autoplay & Continue Watching pass over them.
- **Movie search.** A movie whose title ends in a year, such as Blade Runner 2049, is also searched with its release year.
- **Rechecks.** Two missing episodes in the same pack no longer cause each other to be checked again every 30 seconds.

## [0.4.2] - 2026-12-28

- **Continue Watching.** After you rewatch an episode, the next one in order comes up, even if you've already seen it. A show also stays there when you rewatch it after finishing or removing it, or when you leave an episode in its first 10 seconds.

## [0.4.1] - 2026-12-22

- **Sign-in.** Five wrong PINs now lock sign-in for up to 25 minutes instead of 15.

## [0.4.0] - 2026-12-22

The first release.

- **Libraries.** WebDAV folders, web folders & S3 buckets. Storage extensions add other services.
- **Catalog.** Titles, artwork, collections, people & search from TMDB.
- **Profiles.** Each viewer has a PIN, watch history, watchlist & recommendations. One server holds up to eight.
- **Playback.** Video goes straight from storage to the device. Playback can move from one device to another.
- **Extensions.** An SDK for storage, discovery, acquisition, hooks & events, on protocol 2.
- **Library imports.** An administrator can import a chosen version in the background from the dashboard.
- **Version.** The dashboard shows a build number after the version, such as 0.4.0.57.
- **Alerts.** Catro can tell viewers when a watchlisted title becomes available.
- **Setup.** Runs with Node.js 26 or the Docker image `ghcr.io/rootbloader/sphynx`, for `linux/amd64` & `linux/arm64`. You manage it from a dashboard or the console.
