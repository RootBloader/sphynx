# Public domain films from archive.org

[archive.org](../archive-org.sphynx) is a library & a search in one package, & it needs no account. It lists public domain films, finds others when someone looks for them & plays them straight from archive.org. Your server stores no video.

## Set it up

1. Download [archive-org.sphynx](../archive-org.sphynx). In Sphynx, open **Extensions → Install from file** & choose it.
2. Add **archive.org Library**. Sphynx turns on **Add from archive.org** with it.
3. Wait for the first list. At 60 requests a minute it takes about 8 minutes, & films appear as they're found.

## What fills the shelves

Sphynx builds its shelves from titles it can play, & few of TMDB's popular titles are in the public domain. So the library keeps the 200 feature films watched most on archive.org this week, & updates them once a day. Change the number under **Featured films**, from 0 to 500. With 0, it lists only what people add.

Any other film can be added in two ways:

- Search for it in Catro & press **Play**.
- Choose **Add title** under **Sources → Library imports** on the dashboard.

Films that people add stay in the library. Featured films leave when others are watched more, unless someone added them.

The extension covers films only. Shorts can be searched for, but a featured film is at least 40 minutes long.

## Which films it offers

Only films in the public domain in the United States:

- Films released at least 96 calendar years ago. In 2026 that's 1930 & earlier, & films from 1931 join on January 1, 2027.
- 232 later films that Wikidata lists as public domain, such as *Night of the Living Dead* from 1968. Volunteers edit Wikidata, so look into a later film yourself before you rely on that.

The extension checks this before it contacts archive.org, so it never looks up a protected title there. The rule covers the film itself, not a newer soundtrack or restoration in someone's upload. Other countries have their own terms.

It skips trailers, clips, colorized versions, films split into parts & uploads that hold several films.

## Update the film list

`src/films.ts` comes from Wikidata, whose data is released under CC0. To read it again, run this at the repository root:

```sh
node extension_examples/archive-org/update-films.ts
```

Read the later films it adds before you commit them, because each one is offered as public domain. Then raise the version in `manifest.json` & run `npm run examples -- archive-org`.
