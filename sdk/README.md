# Sphynx extension SDK

An extension describes its integrations in `manifest.json` & implements them with `defineExtension` in `src/index.ts`. Set `manifestVersion` to 1 & `protocol` to 2. Match each integration key in the code to its ID in the manifest. The dashboard generates a form for the settings & passes them to the integration in `ctx.settings`.

Start with [JSON library](examples/json-library) for storage or [release filter](examples/release-filter) for hooks, tasks & events. In the Sphynx repository, build an example with Node 26 or later.

```sh
npm run extension -- build sdk/examples/json-library --out /tmp/packages
npm run extension -- check /tmp/packages/json-library.sphynx
```

To use the SDK in another project, run `npm run sdk` & `npm pack ./sdk` in the Sphynx repository. Install the resulting package in your own project. There, use `npx sphynx-extension build .` to create the `.sphynx` file & `connectExtension` from `@sphynx/extension-sdk/testing` to exercise your integration in memory.

## Limits at run time

Sphynx starts each extension as its own Node process with 256 MB of heap & none of Sphynx's environment variables. The process can use the network. It can't write files or start other programs, & it reads only its own folder unless the manifest sets `"access": { "files": true }`, which the dashboard shows before anyone installs it. Save values that must survive a restart with `ctx.state`.

Log lines & `ExtensionError` messages go to the server log, so keep credentials, private addresses & raw service responses out of them.

## Time limits

Pass `ctx.signal` to every request & leave out a time limit of your own. The signal fires when Sphynx has no more use for the answer, & a shorter limit only throws away answers that were on their way.

| Call | Time |
| --- | --- |
| `discovery.search` | 20 seconds from the moment it gets its turn |
| `discovery.revision` | 3 seconds. Without an answer, Sphynx keeps the results it has |
| `storage.list` & tasks | 10 minutes, & for a listing that's 10 minutes a page |
| `storage.get` | 20 seconds |
| `storage.revision` & `storage.link` | 30 seconds |
| `acquisition.check` | 90 seconds |
| `acquisition.add` | 60 seconds |
| `acquisition.status` & `acquisition.cancel` | 30 seconds |
| `test` | 45 seconds |
| `configure` | 15 seconds |
| Events | 10 seconds |
| Hooks | 1.5 seconds, then Sphynx goes on without the hook |

A person stops waiting before your search has to. They wait 6.5 seconds if another source has found something or a backup can be asked, & 12 seconds if not. The search goes on without them, & their next try has its answer.

An extension that doesn't answer a ping within 10 seconds of a missed limit is stopped & started again. Code that computes for that long without an `await` looks the same as code that hangs.

## Errors

Let errors from `httpRequest` & `JSON.parse` through. The SDK gives each one its reason, which decides what people read & how soon Sphynx asks again:

| What happened | Reason |
| --- | --- |
| HTTP 401 | `auth` |
| HTTP 429 | `rate_limit`, with the wait from `Retry-After` |
| HTTP 408 or 5xx, no connection, or out of time | `unavailable` |
| Any other HTTP 4xx | `request` |
| A redirect, more than `maxBytes`, or text that isn't JSON | `invalid_response` |

Throw an `ExtensionError` yourself only where your service means something else, such as 403 for a wrong token. `fetch` doesn't throw when a service answers 429 or 500, so check `response.ok` if you use it directly.

## Limit requests

A discovery source gets 60 requests a minute, & each search counts as one. To let the administrator choose another number, add `requestsPerMinute` to the `discovery` part of the manifest with a `default` & a `max` of up to 3,000. Sphynx adds the form field & passes the choice in `ctx.settings.requestsPerMinute`. Advice for choosing goes in `tips`.

```json
"discovery": { "requestsPerMinute": { "default": 30, "max": 300, "tips": ["Your own server: try 300."] } }
```

Some searches send three requests & others send none. Define `limit` & call `ctx.slot()` before each request to count what you really send:

```ts
const source: Integration = {
  limit: ({ settings }) => ({ perMinute: settings.requestsPerMinute as number }),
  discovery: {
    async search(ctx, query) {
      await ctx.slot();
      const { text } = await httpRequest(fetch, searchUrl(query), { signal: ctx.signal, maxBytes: 2_000_000, label: 'Example search' });
      return read(text);
    },
  },
};
```

Background work waits in `slot()`, up to 15 seconds for a search. A viewer's request goes out right away, even past the limit, & background work makes up for it afterwards. If nothing may be sent, `slot()` throws an `ExtensionError` with the reason `busy`. Let it through, so Sphynx doesn't mistake your own limit for a broken service.

A quarter of the limit is kept for viewers. Return `reserve` to change that, & `key` when the service counts by account: instances with the same key share one budget, with the lowest limit any of them set. When a search throws `rate_limit`, the SDK stops sending for `retryAfterMs`, or 60 seconds without one. Set `limit: false` for a source that only reads local files.

Storage & acquisition integrations have no limit until they define one. Code that must queue or pause in its own way can use `ctx.budget`.

## Discovery and acquisition

Suppose you write an extension that adds public domain films from archive.org to a library, & one film has the ID `film-42`. Its discovery integration returns this ID as `releaseId` alongside a name & optional size. Its acquisition integration knows how to import that film. Give both the same `namespace` so Sphynx knows they share IDs & can distinguish this `film-42` from another service's `film-42`.

```json
{
  "id": "archive",
  "name": "Archive",
  "description": "Import a public domain film from archive.org.",
  "discovery": { "namespace": "example.archive" },
  "acquisition": { "namespace": "example.archive", "requests": true, "cancel": true }
}
```

A namespace starts with a lowercase letter & has up to 64 lowercase letters, digits, dots, underscores & hyphens. It decides which values `releaseId` can have:

| | With a namespace | Without one |
| --- | --- | --- |
| Shared with | Integrations that use the same namespace | Every other integration that has none |
| Length | 1 to 128 characters | 8 to 64 characters |
| Characters | ASCII letters, digits, dots, underscores & hyphens | ASCII letters & digits, but not all zeros |
| Upper & lower case | Different IDs | The same ID |

Saved playback positions depend on these values. Keep the namespace, IDs & storage references the same between versions of your extension. Searching must have no side effects.

### Choose what the importer offers

Set `check` in the acquisition manifest if the service can verify immediate playback. Implement `acquisition.check(ctx, releaseIds)` & return only the IDs that can be added & played right away. A service that takes time to prepare every file can omit it.

Set `requests: true` for a dedicated background importer. To require opt-in, set `requests` to a setting key such as `"allowSlowImports"` instead, & declare that key as a non-inherited `toggle` on the same integration with `default: false`. Sphynx offers this importer only after the administrator saves the toggle as true. Check the setting & the mode in `add` too.

### Implement the methods

| Method | What it does |
| --- | --- |
| `add(ctx, { releaseId, mode })` | Starts the import & returns a receipt. Only `mode: "import"` permits a background transfer. For `"playback"`, fail if the version is no longer immediately available |
| `status(ctx, { releaseId, receipt })` | Reports `queued`, `preparing`, `transferring`, `processing`, `ready`, `failed` or `cancelled`, with `progress` as a fraction from 0 to 1 when known |
| `cancel(ctx, { releaseId, receipt })` | Cancels the job. Declare `cancel` in the manifest if the service supports it, & throw an `ExtensionError` if the service refuses |

A receipt must still work after a restart. Include a durable job ID in it, & the expected file paths & sizes when available. Keep tokens, passwords & private links out. `add` must be safe to repeat if a connection drops.

Report `processing` if the transfer is complete but the file is still being prepared. Signed-in devices can read the active phase & fraction without contacting your integration. A cancelled `ctx.signal` ends only that particular call, not the job.

### Deliver the file

For an independent destination, publish complete files into the configured library. Sphynx matches the destination listing with the expected files before it offers playback.

If your importer adds files to a library in the same extension, declare it in `destinations` & use the same account & address for both, or the import lands where the library can't see it. Return the exact `item` reference & implement `storage.get`. Keep its `contentId` equal to the original `releaseId` within the same namespace.
