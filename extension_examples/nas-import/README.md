# Import a video to WebDAV

[NAS import](../nas-import.sphynx) copies your own videos from an HTTPS catalog to an existing WebDAV library, one title at a time, after an administrator chooses **Add title**. The extension streams each import through the server running Sphynx. Once the file arrives, devices play it directly from storage.

## Set up the catalog

The catalog is a JSON file that lists the videos you want to copy. Host it alongside those videos, on the same HTTPS address, where the server running Sphynx can open both without signing in. A private network works.

Use a catalog you control or one from someone you trust. Redirects aren't followed, so a catalog can't send your server to another address.

```json
[
  {
    "key": "movie:45745",
    "releaseId": "sintel-hd",
    "name": "Sintel.2010.1080p.mp4",
    "sizeBytes": 527000000,
    "url": "films/sintel.mp4"
  }
]
```

| Field | Value |
| --- | --- |
| `key` | A TMDB key such as `movie:123` or `episode:123:1:2` |
| `releaseId` | An ID that's unique in the catalog & never changes. It has 1 to 100 letters without accents, digits, dots, underscores or hyphens |
| `name` | The file name to save, unique in the catalog. Include the film's title & year, or the show's name & episode number. Start with a letter or digit, use only letters, digits, spaces & `. _ ( ) ' [ ] -`, & end with a video extension |
| `sizeBytes` | The exact byte count of your video. Replace the example's 527000000 |
| `url` | The video's address, relative to the catalog. It must stay on the same HTTPS origin |

**One invalid entry makes the extension reject the whole catalog.** A comma or an ampersand in a file name is enough. A catalog can contain up to 5,000 entries & 2 MB of JSON.

## Set up the destination

The destination must support PROPFIND, HEAD, PUT, MOVE & DELETE. Your WebDAV service & any reverse proxy must accept PUT requests as large as your video files.

1. In Sphynx, add a WebDAV library with at least one playable video so the initial link test can run. Nextcloud can issue temporary playback links. Other WebDAV servers need to redirect file requests to temporary HTTPS links.
2. Download [nas-import.sphynx](../nas-import.sphynx). Open **Extensions → Install from file** & choose it.
3. Set up **NAS catalog** with the HTTPS address of the JSON file. The address can't contain a login or a query string.
4. Set up **Import to WebDAV** with the same catalog address. Choose the WebDAV library from step 1 & enter the writable address of that same folder. Use a dedicated account & app password with access only to that folder. The existing library can keep its read-only credentials.
5. Under **Sources → Library imports**, choose **Add title**. Search for a movie or episode & choose a version. You can close the dashboard during the transfer.

Step 4 tests the catalog & folder access without writing, so a problem with uploads shows up only at the first import. An import is refused if the destination already has a file with the same name.

The per-file limit is 20 GiB. Change it with **Maximum file size in GiB**, which goes from 1 to 1024. A transfer can take up to 12 hours.

## How a transfer finishes

The extension writes to `sphynx-<job ID>.part`, checks the byte count & moves the file into place with overwrites disabled. Sphynx checks the destination library before making the file available. Cancelling stops an active transfer & tries to remove the partial upload. Once the final move starts, it's too late to cancel.

A restart doesn't lose the import. Sphynx passes the saved job receipt back to the extension, which reports completion if the final file already has the expected size, & otherwise starts the transfer again from the beginning.

Keep the catalog entry, source video & destination unchanged while the import is pending. A server interruption can leave a partial file behind if cleanup fails.
