# Optional extensions

A `.sphynx` file runs as code on your server, so install only files from people you trust. To add one, open **Extensions → Install from file** on the Sphynx dashboard.

| Package | What it provides |
| --- | --- |
| [archive.org](archive-org.sphynx) | [Find, add & play public domain films, without an account](archive-org/README.md) |
| [NAS import](nas-import.sphynx) | [Search an HTTPS catalog of your own videos & copy them into a WebDAV folder](nas-import/README.md) |

## Building

After changing an example, raise the version in its `manifest.json`, then run `npm run examples` at the repository root to rebuild the `.sphynx` file. The [SDK guide](../sdk/README.md) covers the protocol & testing tools.
