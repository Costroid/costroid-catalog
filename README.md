# Costroid catalog

Open, dated price sheets for LLM providers. [Costroid](https://github.com/Costroid/costroid), the cost check for pull requests, prices token counts against a pinned version of these sheets.

| Path                | What it holds                                                            |
| ------------------- | ------------------------------------------------------------------------ |
| `schema/v0.1/`      | The sheet schema, with columns named after FOCUS pricing columns         |
| `sheets/<version>/` | One dated file per provider. Every price row carries its source          |
| `reports/`          | The sources, cross-check, diff and omissions of each release             |
| `scripts/scrape/`   | The job that rebuilds a sheet from saved provider pages, with its tests  |

## Why it exists

A cost figure is only as good as its price. Each price here names the page it came from, the date it was read and a hash of that page, so any figure can be traced to its source.

## Sources

Provider pages and third-party price lists are not published here, because their text belongs to their owners. `reports/<version>-sources.json` records the pages a release was built from: each page's URL, retrieval time and SHA-256. Every price row carries the same URL, date and digest.

`scripts/scrape/testdata/SOURCES.json` is the last local fetch. `npm run fetch` saves the current pages beside it and rewrites it. The committed copy names the pages of release 0.1.0, which predates the per-release record.

A page read later may differ, because providers change them. `npm test` runs the sheet tests when the saved pages are the ones the newest release cites. Without them, those tests skip by name and the validator checks rows against `SOURCES.json` and each release's `reports/<version>-sources.json` alone.

## Install

```sh
git clone https://github.com/Costroid/costroid-catalog
cd costroid-catalog
npm ci
```

Node.js 22 or later.

## First command

```sh
node scripts/validate.mjs
```

It checks every sheet against the schema and prints one line per sheet with its row count.

## A price of zero

A unit price is 0 only where the provider's page prints the price as free, and the row's `Note` quotes the page. An empty cell or a dash is no price, and the sheet has no row for it.

## Fallback

Each sheet's fallback row prices a model the sheet does not name, and is the highest price a lookup can reach for its token class: the highest unit price of the sheet, or, where a fast tier lists no price for a cache class, that tier's input price times the prompt cache multiplier for the class (a multiplier that names the model before one that names none), whichever is higher; a regional multiplier applies on top.

## Versions

A release is a directory under `sheets/`. A published release never changes in place. A customer pins a version.

A release can read some providers' pages and carry the other sheets from the release before: `npm run build -- --version <x.y.z> --only anthropic`. A carried sheet keeps its rows, its sources and its `SheetDate`, so the date on each sheet is the day its provider's pages were read. `reports/<version>-sources.json` marks each page that was not read again with `carriedFrom`, and `reports/<version>-diff.md` lists the carried sheets.

Each release from 0.2.0 on has a tag, `v<version>`. Release 0.1.0 predates tags.

## Licence

Apache-2.0. Costroid does not relicense this repository. Contributions are under the [Developer Certificate of Origin](CONTRIBUTING.md).
