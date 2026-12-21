import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { parseArgs } from 'node:util';
import { renderDiff } from './lib/diff.mjs';
import { unpricedModels } from './lib/unpriced.mjs';
import {
  announcedCheck,
  buildEachSheet,
  buildSheets,
  carriedFrom,
  CATALOG_VERSION,
  compareVersions,
  ENDING_WINDOW_DAYS,
  endingCheck,
  loadPages,
  loadSources,
  modelsEndingWhole,
  priceEndings,
  pricesEndingUnfollowed,
  PROVIDERS,
  readRelease,
  readSources,
  refreshing,
  releaseBefore,
  releaseDiff,
  renderSheet,
  REPORTS,
  sheetFileName,
  SHEETS,
  sourcesFileName,
  TESTDATA,
  versionParts,
} from './lib/sheets.mjs';

const USAGE = `usage:
  build.mjs --version <x.y.z> [--pages <dir>] [--only <provider>,<provider>]
                                                write a new release from the saved pages. With --only, read the pages
                                                of the providers it names, and carry every other sheet from the newest
                                                release, under its own date
  build.mjs --check --version <x.y.z>           rebuild a release from the pages it cites; exit 1 if a sheet differs
  build.mjs --diff [--pages <dir>]              compare the saved pages with the newest release; exit 1 on a page
                                                no parser reads or on any row change
  build.mjs --ending [--version <x.y.z>] [--on <yyyy-mm-dd>]
                                                name each price of a release, the newest by default, that ends
                                                within ${ENDING_WINDOW_DAYS} days of <yyyy-mm-dd>, today by default, with no
                                                later price, and each price a page announces that no sheet
                                                carries; exit 1 if one ends, or once an announced one has begun
  build.mjs --unpriced [--pages <dir>] [--on <yyyy-mm-dd>]
                                                name each text model LiteLLM's saved map prices and the newest
                                                release does not; exit 1 if there is one

<dir> holds SOURCES.json and the files it names, as npm run fetch writes them. It defaults to scripts/scrape/testdata.`;

function renderOmissions(version, omissions) {
  return [
    `# Catalog ${version}: what the sheets leave out`,
    '',
    'A price that is not on a provider page gets no row. Each entry says why it is absent.',
    '',
    '| Sheet | Item | Reason |',
    '| ----- | ---- | ------ |',
    ...omissions.map(({ provider, item, reason }) => `| ${provider} | ${item} | ${reason} |`),
    '',
  ].join('\n');
}

function renderLeftThePage(leftThePage, previous) {
  if (leftThePage.length === 0) return '';
  return [
    '',
    '## Left the page, kept in the sheet',
    '',
    `Each row below stays as ${previous} read it, with that page as its source: the page no longer lists its model or no longer states its terms, or its price ended by this sheet's date.`,
    '',
    ...leftThePage.map(({ row }) => `- \`${row.SkuPriceId}\``),
    '',
  ].join('\n');
}

function renderCarried(sheets, pages) {
  const carried = sheets.filter(({ Provider }) => carriedFrom(Provider, pages));
  if (carried.length === 0) return '';
  return [
    '',
    '## Carried, not read again',
    '',
    'The pages of these providers were not read for this release. Each sheet is the earlier one, row for row and under the day its pages were read.',
    '',
    '| Sheet | Read for | On |',
    '| ----- | -------- | -- |',
    ...carried.map(({ Provider, SheetDate }) => `| ${Provider} | ${carriedFrom(Provider, pages)} | ${SheetDate} |`),
    '',
  ].join('\n');
}

function renderUnfollowed(endings) {
  if (endings.length === 0) return '';
  return [
    '',
    '## Prices that end with no later price',
    '',
    'Each of these prices ends on a date, and the page states no price that follows it. From the day shown, the fallback of the sheet prices the model.',
    '',
    '| Sheet | Model | Priced at the fallback from |',
    '| ----- | ----- | --------------------------- |',
    ...endings.map(({ provider, model, from }) => `| ${provider} | \`${model}\` | ${from} |`),
    '',
  ].join('\n');
}

function renderEndings(endings) {
  if (endings.length === 0) return '';
  return [
    '',
    '## Every price that ends',
    '',
    'Each price below ends on the day shown. The row that follows it starts that day, for the same model, tier, region, token class and context range.',
    '',
    '| SkuPriceId | Ends | Followed by |',
    '| ---------- | ---- | ----------- |',
    ...endings.map(({ row, followers }) => {
      const next = followers.map(({ SkuPriceId }) => `\`${SkuPriceId}\``).join(', ');
      return `| \`${row.SkuPriceId}\` | ${row.EffectiveEnd} | ${next || 'none: the page states no later price'} |`;
    }),
    '',
  ].join('\n');
}

function renderEnded(ended, sheetDate) {
  if (ended.length === 0) return '';
  return [
    '',
    '## Ended before this sheet',
    '',
    `These prices end on or before ${sheetDate}, the sheet date. They price no day the sheet covers, so the sheet leaves them out. Where the page dates the price that follows from the sheet date, the sheet carries it under the same SkuPriceId.`,
    '',
    '| SkuPriceId | Ended |',
    '| ---------- | ----- |',
    ...ended.map(({ row }) => `| \`${row.SkuPriceId}\` | ${row.EffectiveEnd} |`),
    '',
  ].join('\n');
}

// A model whose every price has ended, or ends, with no later price is named in the report's first lines.
function lapsingLead(models, sheetDate) {
  const list = (chosen) => chosen.map(({ provider, model, from }) => `- ${provider} \`${model}\`: ${from}`);
  const ended = models.filter(({ from }) => from <= sheetDate);
  const ending = models.filter(({ from }) => from > sheetDate);
  return [
    ...(ended.length === 0
      ? []
      : [
          'Every price of these models has ended with no later price. From the day shown, the fallback of the sheet prices them.',
          '',
          ...list(ended),
          '',
        ]),
    ...(ending.length === 0
      ? []
      : [
          'Every price of these models ends with no later price. From the day shown, the fallback of the sheet prices them.',
          '',
          ...list(ending),
          '',
        ]),
  ];
}

const renderReleaseDiff = (diff, labels) =>
  `${renderDiff(diff, labels)}${labels.previous ? renderLeftThePage(diff.leftThePage, labels.previous) : ''}`;

function writeRelease(version, directory, only) {
  if (existsSync(join(SHEETS, version)))
    throw new Error(`sheets/${version} exists. A published release never changes.`);
  if (compareVersions(version, CATALOG_VERSION) <= 0)
    throw new Error(`${version} is not newer than the newest release, ${CATALOG_VERSION}`);
  const fetched = readSources(directory);
  const sources = only ? refreshing(only, fetched, loadSources(CATALOG_VERSION), CATALOG_VERSION) : fetched;
  const pages = loadPages(sources, directory);
  const previous = readRelease(CATALOG_VERSION);
  const { sheets, omissions, ended } = buildSheets(pages, { version, previous });
  mkdirSync(join(SHEETS, version));
  for (const sheet of sheets) {
    writeFileSync(join(SHEETS, version, sheetFileName(sheet)), renderSheet(sheet));
    const from = carriedFrom(sheet.Provider, pages);
    console.log(`${sheetFileName(sheet)}: ${sheet.rows.length} rows${from ? `, carried from ${from}` : ''}`);
  }
  const labels = {
    version,
    previous: CATALOG_VERSION,
    lead: lapsingLead(modelsEndingWhole(sheets), sheets[0].SheetDate),
  };
  writeFileSync(
    join(REPORTS, `${version}-diff.md`),
    [
      renderReleaseDiff(releaseDiff(previous, sheets), labels),
      renderCarried(sheets, pages),
      renderEnded(ended, sheets[0].SheetDate),
      renderUnfollowed(pricesEndingUnfollowed(sheets)),
      renderEndings(priceEndings(sheets)),
    ].join(''),
  );
  writeFileSync(join(REPORTS, `${version}-omissions.md`), renderOmissions(version, omissions));
  writeFileSync(join(REPORTS, sourcesFileName(version)), `${JSON.stringify(sources, null, 2)}\n`);
}

function checkRelease(version, directory) {
  if (!existsSync(join(SHEETS, version))) throw new Error(`sheets/${version} does not exist`);
  const before = releaseBefore(version);
  const { sheets } = buildSheets(loadPages(loadSources(version), directory), {
    version,
    previous: before ? readRelease(before) : [],
  });
  const stale = sheets.filter((sheet) => {
    const path = join(SHEETS, version, sheetFileName(sheet));
    return !existsSync(path) || readFileSync(path, 'utf8') !== renderSheet(sheet);
  });
  for (const sheet of stale) console.error(`stale: ${version}/${sheetFileName(sheet)}`);
  return stale.length === 0;
}

// The first line of the log says what moved: a page no parser reads, a row, or both.
function diffNewest(directory) {
  const release = readRelease(CATALOG_VERSION);
  // A reading is compared as read: the first-read days a release states are not part of it.
  const sources = readSources(directory).map(({ firstSeen, ...source }) => source);
  const pages = loadPages(sources, directory);
  const { sheets, failures } = buildEachSheet(pages, { version: CATALOG_VERSION, previous: release });
  const read = new Set(sheets.map(({ Provider }) => Provider));
  const diff = releaseDiff(
    release.filter(({ Provider }) => read.has(Provider)),
    sheets,
  );
  const moved = diff.added.length + diff.removed.length + diff.changed.length + diff.leftThePage.length;
  const retrieved = pages['anthropic-pricing'].retrievedAt;
  const verdict = [failures.length > 0 && 'page shape changed', moved > 0 && 'prices changed'].filter(Boolean);
  if (verdict.length === 0) {
    console.log(`The pages retrieved ${retrieved} build to the rows of ${CATALOG_VERSION}.`);
    return true;
  }
  console.log(verdict.join(' and '));
  for (const { provider, message } of failures) console.log(`The ${provider} parser cannot read its page: ${message}`);
  console.log('');
  console.log(renderReleaseDiff(diff, { version: `pages retrieved ${retrieved}`, previous: CATALOG_VERSION }));
  const compared = failures.length > 0 ? `The sheets that built (${[...read].join(', ')})` : 'The pages';
  console.log(
    moved === 0
      ? `${compared} build to the rows of ${CATALOG_VERSION}.`
      : `${moved} rows differ from ${CATALOG_VERSION}. A new release carries them.`,
  );
  return false;
}

// Reads one release alone, so a price that will lapse is known before its day, whatever the pages say.
function checkEnding(version, on) {
  if (!existsSync(join(SHEETS, version))) throw new Error(`sheets/${version} does not exist`);
  const sheets = readRelease(version);
  const { lines, summary } = endingCheck(sheets, on);
  const announced = announcedCheck(sheets, on);
  const window = `within ${ENDING_WINDOW_DAYS} days of ${on}`;
  if (lines.length === 0) console.log(`No price of ${version} ends ${window} without a later price.`);
  else {
    console.log(`prices of ${version} end ${window} with no later price`);
    for (const line of lines) console.log(line);
    console.log(summary);
  }
  for (const { line } of announced) console.log(line);
  return lines.length === 0 && !announced.some(({ due }) => due);
}

// Reads no provider page, so a page no parser reads never hides a model that is new on it.
function checkUnpriced(directory, on) {
  const source = readSources(directory).find(({ id }) => id === 'litellm-map');
  if (!source) throw new Error('no saved litellm-map: run fetch.mjs --only litellm-map');
  const map = JSON.parse(readFileSync(join(directory, source.file), 'utf8'));
  const found = unpricedModels(readRelease(CATALOG_VERSION), map, on);
  if (found.length === 0) {
    console.log(`${CATALOG_VERSION} prices every text model LiteLLM's map lists for the providers compared with it.`);
    return true;
  }
  console.log(`models with no price in ${CATALOG_VERSION}`);
  for (const { provider, model } of found) console.log(`${provider} ${model}: no sheet prices it`);
  console.log(
    "LiteLLM's map names these models and is never the source of a price. Read each on its provider's page, then release a sheet that carries it, or name it in known-unpriced.mjs with the reason it is left out.",
  );
  return false;
}

function providersOf(text) {
  const names = text.split(',');
  const unknown = names.filter((name) => !PROVIDERS.includes(name));
  if (unknown.length > 0) throw new Error(`--only takes ${PROVIDERS.join(', ')}, not ${unknown.join(', ')}`);
  return names;
}

function dayOf(text) {
  const time = Date.parse(`${text}T00:00:00Z`);
  if (!/^\d{4}-\d{2}-\d{2}$/.test(text) || Number.isNaN(time) || new Date(time).toISOString().slice(0, 10) !== text)
    throw new Error(`not a day: ${JSON.stringify(text)}`);
  return text;
}

let options;
try {
  ({ values: options } = parseArgs({
    options: {
      version: { type: 'string' },
      pages: { type: 'string', default: TESTDATA },
      check: { type: 'boolean', default: false },
      diff: { type: 'boolean', default: false },
      ending: { type: 'boolean', default: false },
      unpriced: { type: 'boolean', default: false },
      on: { type: 'string' },
      only: { type: 'string' },
    },
  }));
  const modes = [options.check, options.diff, options.ending, options.unpriced].filter(Boolean).length;
  if (modes > 1) throw new Error('--check, --diff, --ending and --unpriced are separate modes');
  if (options.only !== undefined) {
    if (modes > 0) throw new Error('--only goes with --version alone');
    options.only = providersOf(options.only);
  }
  if (options.ending) options.version ??= CATALOG_VERSION;
  options.on = dayOf(options.on ?? new Date().toISOString().slice(0, 10));
  if (!options.diff && !options.unpriced) versionParts(options.version);
} catch (error) {
  console.error(`${error.message}\n\n${USAGE}`);
  process.exit(2);
}

const directory = resolve(options.pages);
try {
  if (options.diff) process.exit(diffNewest(directory) ? 0 : 1);
  if (options.unpriced) process.exit(checkUnpriced(directory, options.on) ? 0 : 1);
  if (options.ending) process.exit(checkEnding(options.version, options.on) ? 0 : 1);
  if (options.check) process.exit(checkRelease(options.version, directory) ? 0 : 1);
  writeRelease(options.version, directory, options.only);
} catch (error) {
  console.error(error.message);
  process.exit(1);
}
