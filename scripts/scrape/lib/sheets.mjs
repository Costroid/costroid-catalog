import { ANNOUNCED } from '../announced.mjs';
import { createHash } from 'node:crypto';
import { existsSync, readdirSync, readFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { compareDecimals, multiplyDecimals } from './decimal.mjs';
import { diffSheets } from './diff.mjs';
import { makeRowFactory, TOKENS } from './rows.mjs';
import { PAGES } from '../sources.mjs';
import * as anthropic from '../parsers/anthropic.mjs';
import * as copilot from '../parsers/copilot.mjs';
import * as cursor from '../parsers/cursor.mjs';
import * as google from '../parsers/google.mjs';
import * as openai from '../parsers/openai.mjs';

const HERE = dirname(fileURLToPath(import.meta.url));
export const ROOT = join(HERE, '..', '..', '..');
export const TESTDATA = join(HERE, '..', 'testdata');
export const SHEETS = join(ROOT, 'sheets');
export const REPORTS = join(ROOT, 'reports');
export const SCHEMA_VERSION = '0.1';

const PARSERS = [anthropic, openai, google, copilot, cursor];
const VERSION = /^(\d+)\.(\d+)\.(\d+)$/;
const readJson = (path) => JSON.parse(readFileSync(path, 'utf8'));

export function versionParts(text) {
  const match = VERSION.exec(text ?? '');
  if (!match) throw new Error(`not a release version: ${JSON.stringify(text)}`);
  return match.slice(1).map(Number);
}

export function compareVersions(left, right) {
  const [a, b] = [versionParts(left), versionParts(right)];
  return a[0] - b[0] || a[1] - b[1] || a[2] - b[2];
}

export function releases() {
  return readdirSync(SHEETS)
    .filter((name) => VERSION.test(name))
    .sort(compareVersions);
}

// The newest published release: the one the saved pages are checked against.
export const CATALOG_VERSION = releases().at(-1);

// The provider names a release can refresh on their own.
export const PROVIDERS = PARSERS.map(({ META }) => META.sheet);

export const releaseBefore = (version) =>
  releases()
    .filter((release) => compareVersions(release, version) < 0)
    .at(-1);

export function readRelease(version) {
  return readdirSync(join(SHEETS, version))
    .filter((name) => name.endsWith('.json'))
    .sort()
    .map((name) => readJson(join(SHEETS, version, name)));
}

// What `npm run fetch` saved last: each page's URL, retrieval time, SHA-256 and size.
export function readSources(directory = TESTDATA) {
  return readJson(join(directory, 'SOURCES.json'));
}

export const sourcesFileName = (version) => `${version}-sources.json`;

// The pages a release was built from. Release 0.1.0 predates the per-release record and cites the committed SOURCES.json.
export function loadSources(version = CATALOG_VERSION) {
  const path = join(REPORTS, sourcesFileName(version));
  return existsSync(path) ? readJson(path) : readSources();
}

// The sources of a release that reads the pages of the named providers and carries every other sheet from the
// release before. A page not read keeps the entry of the release that read it, which carriedFrom names.
export function refreshing(providers, fetched, before, version) {
  const fresh = new Set(PAGES.filter(({ provider }) => providers.includes(provider)).map(({ id }) => id));
  const pages = new Set(PAGES.map(({ id }) => id));
  return fetched.map((source) => {
    if (!pages.has(source.id) || fresh.has(source.id)) return source;
    const earlier = before.find(({ id }) => id === source.id);
    if (!earlier) throw new Error(`${version} records no reading of ${source.id}, so its sheet cannot be carried`);
    return { ...earlier, carriedFrom: earlier.carriedFrom ?? version };
  });
}

// A carried page is not read again, so it has no text and its saved bytes are not needed.
export function loadPages(sources = loadSources(), directory = TESTDATA) {
  const pages = {};
  const providerPages = new Set(PAGES.map(({ id }) => id));
  for (const source of sources.filter(({ id }) => providerPages.has(id))) {
    if (source.carriedFrom) {
      pages[source.id] = source;
      continue;
    }
    const bytes = readFileSync(join(directory, source.file));
    const sha256 = createHash('sha256').update(bytes).digest('hex');
    if (sha256 !== source.sha256) throw new Error(`${source.file}: hash differs from the source record`);
    pages[source.id] = { ...source, text: bytes.toString('utf8') };
  }
  return pages;
}

export function sheetFileName({ Provider, SheetDate }) {
  return `${Provider}-${SheetDate}.json`;
}

// A model the page no longer prices keeps its rows from the previous release, with the provenance they had there.
function keptFrom(previous, onPage) {
  if (!previous) return [];
  const priced = new Set(onPage.filter(({ RowType }) => RowType === 'unit_price').map(({ ModelId }) => ModelId));
  const present = new Set(onPage.map(({ SkuPriceId }) => SkuPriceId));
  return previous.rows.filter(
    ({ RowType, ModelId, SkuPriceId }) =>
      RowType !== 'fallback' && ModelId !== undefined && !priced.has(ModelId) && !present.has(SkuPriceId),
  );
}

// A model the page no longer lists keeps its whole entry as the earlier sheet read it, so a row that names the
// models it applies to keeps each kept model the earlier sheet's row named, in the place that row gave it. A model
// the page still prices takes its place in the row from the page. An empty list applies to every model.
function namingKeptModels(row, previous, keptModels) {
  const models = row.AppliesToModels;
  if (!Array.isArray(models) || models.length === 0) return row;
  const before = previous?.rows.find(({ SkuPriceId }) => SkuPriceId === row.SkuPriceId)?.AppliesToModels ?? [];
  const named = [...models];
  before.forEach((model, at) => {
    if (!keptModels.has(model) || named.includes(model)) return;
    const next = before.slice(at + 1).find((later) => named.includes(later));
    named.splice(next === undefined ? named.length : named.indexOf(next), 0, model);
  });
  return named.length === models.length ? row : { ...row, AppliesToModels: named };
}

const FALLBACK_BASIS =
  'Highest price a lookup can reach for the token class: every unit price row of the sheet, in every model, tier, region, context tier and section, models the page no longer lists included, and every fast-tier input price times the prompt cache multiplier for a class that tier does not list.';

const isTokenPrice = (row) => row.RowType === 'unit_price' && row.PricingUnit === TOKENS;
const rangeOf = (row) => [row.ContextTierMinInputTokens, row.ContextTierMaxInputTokens].join(' ');
const undated = (row) => row.SkuPriceId.replace(/:from-\d{4}-\d{2}-\d{2}$/, '');
const sameRate = (a, b) => rateOf(a) === rateOf(b) && rangeOf(a) === rangeOf(b);
const sharesDays = (a, b) =>
  (a.EffectiveEnd === null || b.EffectiveStart < a.EffectiveEnd) &&
  (b.EffectiveEnd === null || a.EffectiveStart < b.EffectiveEnd);

// Where a fast tier lists no price for a cache class, a lookup composes one: the tier's global input price
// times the prompt cache multiplier for the class, a multiplier that names the model before one that names none.
export function composedPrices(rows) {
  const multipliers = rows.filter((row) => row.RowType === 'multiplier' && row.ModifierKind === 'prompt_cache');
  const classes = [...new Set(multipliers.flatMap(({ AppliesToTokenClasses }) => AppliesToTokenClasses))];
  const listed = new Set(
    rows
      .filter(isTokenPrice)
      .map((row) => [row.ModelId, row.ServiceTier, row.RegionId, rangeOf(row), row.TokenClass].join(' ')),
  );
  const inputs = rows.filter(
    (row) =>
      isTokenPrice(row) &&
      row.ServiceTier === 'fast' &&
      row.RegionId === 'global' &&
      row.TokenClass === 'input_uncached',
  );
  return inputs.flatMap((input) =>
    classes
      .filter((TokenClass) => !listed.has([input.ModelId, 'fast', 'global', rangeOf(input), TokenClass].join(' ')))
      .flatMap((TokenClass) => {
        const applying = multipliers.filter(
          (row) => row.AppliesToTokenClasses.includes(TokenClass) && sharesDays(row, input),
        );
        const multiplier =
          applying.find(({ AppliesToModels }) => AppliesToModels.includes(input.ModelId)) ??
          applying.find(({ AppliesToModels }) => AppliesToModels.length === 0);
        if (!multiplier) return [];
        return [
          {
            TokenClass,
            ListUnitPrice: multiplyDecimals(input.ListUnitPrice, multiplier.Multiplier),
            source: input,
            setBy: `${input.SkuPriceId} times ${multiplier.SkuPriceId}`,
          },
        ];
      }),
  );
}

// The rate for a model the sheet does not name: per token class, the highest price a lookup can reach,
// listed or composed, so an unknown model is never priced below a known one. What sets it is its source.
export function boundingFallback(factory, rows) {
  const candidates = [
    ...rows.filter(isTokenPrice).map((row) => ({ ...row, source: row, setBy: row.SkuPriceId })),
    ...composedPrices(rows),
  ];
  const highest = new Map();
  for (const candidate of candidates) {
    const best = highest.get(candidate.TokenClass);
    if (!best || compareDecimals(candidate.ListUnitPrice, best.ListUnitPrice) > 0)
      highest.set(candidate.TokenClass, candidate);
  }
  if (highest.size === 0) throw new Error('the sheet has no unit price to bound');
  return [...highest.keys()].sort().map((TokenClass) => {
    const { ListUnitPrice, source, setBy } = highest.get(TokenClass);
    return factory.fallback(
      { url: source.SourceUrl, retrievedAt: source.RetrievalDate, sha256: source.SourceSha256 },
      { TokenClass, ListUnitPrice, FallbackBasis: `${FALLBACK_BASIS} Set by ${setBy}.` },
    );
  });
}

function previousOf(version) {
  const before = releaseBefore(version);
  return before ? readRelease(before) : [];
}

// A page's sources entry can state the first reading that recorded its bytes: a daily watch run, its day and the
// digest it printed. That day must fall after the earlier sheet's date and on or before this sheet's.
function firstReadDay(page, earlier, sheetDate) {
  const { day, sha256 } = page.firstSeen;
  if (sha256 !== page.sha256) throw new Error(`${page.url}: first read with digest ${sha256}, not ${page.sha256}`);
  if (!earlier || day <= earlier.SheetDate || day > sheetDate)
    throw new Error(
      `${page.url}: first read ${day}, which is not after the earlier sheet date ${earlier?.SheetDate ?? '(none)'} and on or before ${sheetDate}`,
    );
  return day;
}

// The release whose reading of a provider's pages this one carries, and null when it read them itself.
export function carriedFrom(provider, pages) {
  const own = PAGES.filter((page) => page.provider === provider).map(({ id }) => pages[id]);
  const releases = new Set(own.map((page) => page?.carriedFrom ?? null));
  if (releases.size > 1) throw new Error(`${provider}: some of its pages are carried and some are not`);
  return [...releases][0];
}

// A carried sheet is the earlier release's, row for row and under its own date. Only the release it is in changes.
function carrySheet(provider, from, { version, previous }) {
  const earlier = previous.find(({ Provider }) => Provider === provider);
  if (!earlier) throw new Error(`${provider}: the release before ${version} has no sheet to carry`);
  return {
    ended: [],
    sheet: { ...earlier, CatalogVersion: version },
    omissions: [
      {
        provider,
        item: 'Every item the earlier report names',
        reason: `The page was not read for this release. The sheet is the one of ${from}, and reports/${from}-omissions.md names what it leaves out.`,
      },
    ],
  };
}

function buildSheet(parser, pages, { version, previous, sheetDate }) {
  const { sheet } = parser.META;
  const carried = carriedFrom(sheet, pages);
  if (carried) return carrySheet(sheet, carried, { version, previous });
  return readSheet(parser, pages, { version, previous, sheetDate: sheetDate ?? dayRead(sheet, pages) });
}

// A sheet is dated by the day its provider's pages were read.
function dayRead(provider, pages) {
  const { id } = PAGES.find((page) => page.provider === provider);
  return pages[id].retrievedAt.slice(0, 10);
}

function readSheet(parser, pages, { version, previous, sheetDate }) {
  const { sheet, serviceProviderName } = parser.META;
  const factory = makeRowFactory({ provider: sheet, serviceProviderName, sheetDate });
  const earlier = previous.find(({ Provider }) => Provider === sheet);
  // A price a page changed with no day of its own changes on the first day a reading recorded the page's bytes, or
  // on the sheet date where the sources state no earlier reading.
  const readDays = new Map(
    PAGES.filter(({ provider }) => provider === sheet)
      .map(({ id }) => pages[id])
      .filter((page) => page?.firstSeen)
      .map((page) => [page.url, firstReadDay(page, earlier, sheetDate)]),
  );
  const changeDay = (url) => readDays.get(url) ?? sheetDate;
  const parsed = parser.parse(pages, factory, earlier);
  // The sheet's own fallback replaces any a parser states for its page alone.
  const onPage = parsed.rows.filter(({ RowType }) => RowType !== 'fallback');
  const ended = ({ EffectiveEnd }) => EffectiveEnd !== null && EffectiveEnd <= sheetDate;
  const earlierRows = earlier?.rows ?? [];
  // A release prices every request it is pinned for, whatever its day, so a price of the earlier sheet that ends
  // by this sheet's date is carried as that sheet read it, with its own start and end. It comes before the price
  // that follows it, so a reader that takes the first row holding on a day finds it for the days it held.
  const carried = earlierRows.filter((row) => row.RowType === 'unit_price' && ended(row));
  const carriedIds = new Set(carried.map(({ SkuPriceId }) => SkuPriceId));
  const earlierIds = new Set(earlierRows.map(({ SkuPriceId }) => SkuPriceId));
  const kept = keptFrom(earlier, onPage);
  const keptModels = new Set(kept.map(({ ModelId }) => ModelId));
  const stated = [...onPage.map((row) => namingKeptModels(row, earlier, keptModels)), ...kept];
  // The price of the earlier sheet that holds on the sheet date for the same rate as a price the page states with
  // no start of its own, having started on an earlier day.
  const holdingFor = (row) =>
    row.RowType === 'unit_price' && row.EffectiveStart === sheetDate
      ? earlierRows.find(
          (prior) =>
            prior.RowType === 'unit_price' &&
            !ended(prior) &&
            prior.EffectiveStart < sheetDate &&
            undated(prior) === undated(row) &&
            sameRate(prior, row),
        )
      : undefined;
  const samePrice = (a, b) => compareDecimals(a.ListUnitPrice, b.ListUnitPrice) === 0;
  // At the same price, a dated price continues: the row keeps its SkuPriceId and its start, so a later reading never
  // ends a price and starts it again.
  const isDated = (row) => row.SkuPriceId === `${undated(row)}:from-${row.EffectiveStart}`;
  // At a different price, the earlier row ends on the day of the change and is carried as the earlier sheet read it,
  // and the page's price starts that day under the dated SkuPriceId, so a published id never names two prices.
  const replacedOn = new Map();
  // A price that starts on the sheet date also takes the dated SkuPriceId when it follows a carried price, or when
  // the earlier sheet already named it so.
  const dated = (row, day = sheetDate) => `${row.SkuPriceId}:from-${day}`;
  const following = (row) =>
    row.RowType === 'unit_price' &&
    row.EffectiveStart === sheetDate &&
    (carriedIds.has(row.SkuPriceId) || earlierIds.has(dated(row)));
  const current = stated
    .filter((row) => !ended(row))
    .map((row) => {
      const prior = holdingFor(row);
      const day = changeDay(row.SourceUrl);
      const changed = { ...row, SkuPriceId: dated(row, day), EffectiveStart: day };
      if (prior && samePrice(prior, row)) {
        if (isDated(prior)) return { ...row, SkuPriceId: prior.SkuPriceId, EffectiveStart: prior.EffectiveStart };
        return following(row) ? changed : row;
      }
      if (prior) replacedOn.set(prior.SkuPriceId, day);
      return prior || following(row) ? changed : row;
    });
  // A price of the earlier sheet that the page no longer lists, for a model the page still prices, ends on the
  // sheet date: the page states the model's prices and this one is not among them. It is carried as the earlier
  // sheet read it, with that end, so a request made before the sheet date still finds it.
  const listed = new Set([...carried, ...current].map(({ SkuPriceId }) => SkuPriceId));
  const pricedTiers = new Set(
    current.filter(({ RowType }) => RowType === 'unit_price').map((row) => `${row.ModelId} ${row.ServiceTier}`),
  );
  const priced = new Set(current.filter(({ RowType }) => RowType === 'unit_price').map(({ ModelId }) => ModelId));
  const closed = earlierRows
    .filter(
      (row) => row.RowType === 'unit_price' && !ended(row) && priced.has(row.ModelId) && !listed.has(row.SkuPriceId),
    )
    .map(({ SourceUrl, RetrievalDate, SourceSha256, ...row }) => {
      const what = pricedTiers.has(`${row.ModelId} ${row.ServiceTier}`)
        ? 'this price'
        : row.ServiceTier === 'fast'
          ? 'fast mode'
          : `the ${row.ServiceTier} tier`;
      // The end is the first day a reading found the page with another price, not a day the provider stated.
      const day = replacedOn.get(row.SkuPriceId) ?? changeDay(SourceUrl);
      const Note = replacedOn.has(row.SkuPriceId)
        ? `The page read ${day} states another price. The page gives no day for the change.`
        : `The page read ${day} no longer lists ${what} for this model.`;
      return { ...row, EffectiveEnd: day, Note, SourceUrl, RetrievalDate, SourceSha256 };
    });
  const rows = [...carried, ...closed, ...current];
  return {
    // A price that ended by the sheet date and that no earlier sheet carried has no day of its own to price.
    ended: stated
      .filter((row) => ended(row) && !carriedIds.has(row.SkuPriceId))
      .map((row) => ({ provider: sheet, row })),
    sheet: {
      $schema: `../../schema/v${SCHEMA_VERSION}/catalog.schema.json`,
      SchemaVersion: SCHEMA_VERSION,
      CatalogVersion: version,
      Provider: sheet,
      ServiceProviderName: serviceProviderName,
      SheetDate: sheetDate,
      rows: [...rows, ...boundingFallback(factory, rows)],
    },
    omissions: parsed.omissions.map((entry) => ({ provider: sheet, ...entry })),
  };
}

function buildOptions({ version = CATALOG_VERSION, previous = previousOf(version), sheetDate } = {}) {
  versionParts(version);
  return { version, previous, sheetDate };
}

// With no options, the build of the newest release from its own pages.
export function buildSheets(pages, options) {
  const resolved = buildOptions(options);
  const built = PARSERS.map((parser) => buildSheet(parser, pages, resolved));
  return {
    sheets: built.map(({ sheet }) => sheet),
    omissions: built.flatMap(({ omissions }) => omissions),
    ended: built.flatMap(({ ended }) => ended),
  };
}

// Builds every sheet whose parser reads its page, and names each parser that cannot, with its error.
export function buildEachSheet(pages, options) {
  const resolved = buildOptions(options);
  const sheets = [];
  const ended = [];
  const failures = [];
  for (const parser of PARSERS) {
    try {
      const built = buildSheet(parser, pages, resolved);
      sheets.push(built.sheet);
      ended.push(...built.ended);
    } catch (error) {
      failures.push({ provider: parser.META.sheet, message: error.message });
    }
  }
  return { sheets, ended, failures };
}

const rateOf = (row) => [row.ModelId, row.ServiceTier, row.RegionId, row.TokenClass, row.PricingUnit].join(' ');
const sharesContext = (a, b) =>
  Math.max(a.ContextTierMinInputTokens ?? -1, b.ContextTierMinInputTokens ?? -1) <
  Math.min(a.ContextTierMaxInputTokens ?? Infinity, b.ContextTierMaxInputTokens ?? Infinity);

// Each unit price that ends on a date, with the rows that follow it: the same model, tier, region, class
// and context range, starting on that day.
export function priceEndings(sheets) {
  return sheets.flatMap(({ Provider, rows }) => {
    const prices = rows.filter(({ RowType }) => RowType === 'unit_price');
    return prices
      .filter(({ EffectiveEnd }) => EffectiveEnd !== null)
      .map((row) => ({
        provider: Provider,
        row,
        followers: prices.filter(
          (next) =>
            next.EffectiveStart === row.EffectiveEnd && rateOf(next) === rateOf(row) && sharesContext(next, row),
        ),
      }));
  });
}

// A unit price that ends on a date with no row following it. From that day the sheet names no price
// for the model, so its fallback prices it.
export function pricesEndingUnfollowed(sheets, wanted = () => true) {
  const found = new Map();
  for (const { provider, row, followers } of priceEndings(sheets)) {
    if (followers.length > 0 || !wanted(provider, row)) continue;
    const { ModelId: model, EffectiveEnd: from } = row;
    found.set(`${provider} ${model} ${from}`, { provider, model, from });
  }
  return [...found.values()];
}

// The models whose every unit price ends with no row following it, and the day the last of them ends.
export function modelsEndingWhole(sheets) {
  const unfollowed = new Set(
    priceEndings(sheets)
      .filter(({ followers }) => followers.length === 0)
      .map(({ row }) => row),
  );
  return sheets.flatMap(({ Provider, rows }) => {
    const byModel = new Map();
    for (const row of rows.filter(({ RowType }) => RowType === 'unit_price'))
      byModel.set(row.ModelId, [...(byModel.get(row.ModelId) ?? []), row]);
    return [...byModel]
      .filter(([, prices]) => prices.every((row) => unfollowed.has(row)))
      .map(([model, prices]) => ({
        provider: Provider,
        model,
        from: prices
          .map(({ EffectiveEnd }) => EffectiveEnd)
          .sort()
          .at(-1),
      }));
  });
}

const DAY_MS = 24 * 60 * 60 * 1000;
const daysFrom = (from, to) => Math.round((Date.parse(`${to}T00:00:00Z`) - Date.parse(`${from}T00:00:00Z`)) / DAY_MS);
const plural = (count, word) => `${count} ${word}${count === 1 ? '' : 's'}`;

// The days of warning the ending check gives before a price lapses.
export const ENDING_WINDOW_DAYS = 14;

function lapseLine({ provider, model, from, daysLeft, tiers }) {
  const tierWord = tiers.length === 1 ? 'tier' : 'tiers';
  const who = tiers.length === 0 ? `${provider} ${model}` : `${provider} ${model}, ${tiers.join(' and ')} ${tierWord}`;
  const what = tiers.length === 0 ? 'the model' : tiers.length === 1 ? 'that tier' : 'those tiers';
  const after = `The fallback prices ${what} from ${from} until a sheet carries a later price.`;
  if (daysLeft > 0)
    return `${who}: its price ends in ${plural(daysLeft, 'day')}, with no later price. Read the page again on ${from}. ${after}`;
  const ago = daysLeft === 0 ? 'today' : `${plural(-daysLeft, 'day')} ago`;
  return `${who}: its price has ended, ${ago}, with no later price. Read the page again today. ${after}`;
}

// The tiers that lose their price on a day while another price of the model holds on it, so a line names what
// lapses. None when the model loses every price.
function tiersLapsing(sheets, { provider, model, from }) {
  const prices = sheets
    .find(({ Provider }) => Provider === provider)
    .rows.filter(({ RowType, ModelId }) => RowType === 'unit_price' && ModelId === model);
  const holds = prices.some(
    ({ EffectiveStart, EffectiveEnd }) => EffectiveStart <= from && (EffectiveEnd === null || EffectiveEnd > from),
  );
  if (!holds) return [];
  const unfollowed = priceEndings(sheets).filter(
    ({ provider: at, row, followers }) =>
      at === provider && row.ModelId === model && row.EffectiveEnd === from && followers.length === 0,
  );
  return [...new Set(unfollowed.map(({ row }) => row.ServiceTier))];
}

// Each price that ends within `days` of the day `on` with no later price, one line per model and day, naming
// the days left before the fallback prices the model, or the tiers that lapse while the model keeps other prices.
// A price that has already ended has none left. A price that had ended by its sheet's own date was known when the
// release was built, and its report names the model. So was the end of a price the page no longer lists: no
// reading of the page can give it a later price.
export function endingCheck(sheets, on, days = ENDING_WINDOW_DAYS) {
  const sheetDate = new Map(sheets.map(({ Provider, SheetDate }) => [Provider, SheetDate]));
  const onThePage = (provider, { RetrievalDate }) => RetrievalDate >= sheetDate.get(provider);
  const lapsing = pricesEndingUnfollowed(sheets, onThePage)
    .filter(({ provider, from }) => from > sheetDate.get(provider))
    .map((ending) => ({ ...ending, daysLeft: daysFrom(on, ending.from), tiers: tiersLapsing(sheets, ending) }))
    .filter(({ daysLeft }) => daysLeft <= days)
    .sort((a, b) => a.daysLeft - b.daysLeft || a.provider.localeCompare(b.provider) || a.model.localeCompare(b.model));
  return {
    lines: lapsing.map(lapseLine),
    summary: `${plural(lapsing.length, 'model')} ${lapsing.length === 1 ? 'loses' : 'lose'} a price with nothing after it. A new release carries the price that follows, or the fallback prices the model from the day shown.`,
  };
}

// The announced prices no sheet carries yet. One is due from its day on: a page read then can show the price.
export function announcedCheck(sheets, on, announced = ANNOUNCED) {
  return announced
    .filter(({ provider, tokenClasses, read }) => {
      const { SheetDate, rows } = sheets.find(({ Provider }) => Provider === provider);
      return (
        SheetDate >= read &&
        !rows.some(({ RowType, TokenClass }) => RowType === 'unit_price' && tokenClasses.includes(TokenClass))
      );
    })
    .map(({ provider, from, what }) => ({
      due: from <= on,
      line: `${provider}: its page announces ${what} from ${from}, and no sheet prices it. ${from <= on ? 'Read the page again today.' : `Read the page again on ${from}.`}`,
    }));
}

// A start the page does not state is the day it was read, so it is left out of a comparison between two readings.
// A row kept from an earlier release keeps that release's retrieval date. A dated SkuPriceId states its start.
const comparable = (sheets) =>
  sheets.map((sheet) => ({
    ...sheet,
    rows: sheet.rows.map(({ EffectiveStart, ...row }) =>
      [row.RetrievalDate, sheet.SheetDate].includes(EffectiveStart) &&
      !row.SkuPriceId.endsWith(`:from-${EffectiveStart}`)
        ? row
        : { ...row, EffectiveStart },
    ),
  }));

const offThePage = (sheet, row) => row.RowType !== 'fallback' && row.RetrievalDate < sheet.SheetDate;

export function releaseDiff(before, after) {
  const wasOnThePage = new Set(
    before.flatMap((sheet) => sheet.rows.filter((row) => !offThePage(sheet, row)).map(({ SkuPriceId }) => SkuPriceId)),
  );
  const leftThePage = after.flatMap((sheet) =>
    sheet.rows
      .filter((row) => offThePage(sheet, row) && wasOnThePage.has(row.SkuPriceId))
      .map((row) => ({ provider: sheet.Provider, row })),
  );
  return { ...diffSheets(comparable(before), comparable(after)), leftThePage };
}

// One row per line, so a release diff reads as one line per changed price.
export function renderSheet({ rows, ...header }) {
  const head = JSON.stringify(header, null, 2).replace(/\n}$/, ',\n');
  const body = rows.map((row) => `    ${JSON.stringify(row)}`).join(',\n');
  return `${head}  "rows": [\n${body}\n  ]\n}\n`;
}
