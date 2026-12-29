# Changelog

What changes in each version of Sphynx, newest first.

## [Unreleased]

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
