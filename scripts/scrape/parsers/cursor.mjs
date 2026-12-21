import { compareDecimals } from '../lib/decimal.mjs';
import { requireMatch } from '../lib/markdown.mjs';
import { slug } from './copilot.mjs';

export const META = { sheet: 'cursor', serviceProviderName: 'Cursor' };

const CACHE_WRITE = 'cache_write_unspecified';

// The page lists each model as one line under a heading: "* Grok 4.7 (SpaceXSI): input $2/M, cache write -,
// cache read $0.5/M, output $6/M". Included models draw from the plan's pool; the others are third-party models.
const PRICE_LISTS = { 'Included models': 'included', 'Model pricing': 'third-party', 'Older models': 'third-party' };
const REQUIRED_LISTS = ['Included models', 'Model pricing'];
const PRICE = '(\\$\\d+(?:\\.\\d+)?\\/M|-)';
const PRICE_LINE = new RegExp(
  `^\\* (.+) \\(([^()]+)\\): input ${PRICE}, cache write ${PRICE}, cache read ${PRICE}, output ${PRICE}$`,
);
// "* Muse Ember 1.1 (Meta): input free, cache write -, cache read free, output free"
const FREE_LINE = /^\* (.+) \([^()]+\): input free, cache write (?:free|-), cache read (?:free|-), output free$/;
const LOOKS_PRICED = /^\* .*: input (?:\$|free)/;
const HEADING = /^#{1,6} (.+)$/;

const amountOf = (cell) => (cell === '-' ? null : cell.slice(1, -'/M'.length));

// "Composer 2.5 (Fast)", "Grok 4.7 Fast" and "Claude Opus 4.7 (fast mode)" are the fast tier of a model.
function readModel(name) {
  const fast = / \(Fast\)$| \(fast mode\)$| Fast$/.exec(name);
  return fast ? { name: name.slice(0, fast.index), tier: { ServiceTier: 'fast' } } : { name, tier: {} };
}

// Each price line with the list it sits in, and the models the page prints as free. A price line under a heading the parser does not know stops the build.
function priceLines(page) {
  const found = [];
  const free = [];
  const seen = new Set();
  let heading = null;
  for (const line of page.split('\n').map((text) => text.trim())) {
    const marked = HEADING.exec(line);
    if (marked) {
      heading = marked[1].trim();
      if (PRICE_LISTS[heading]) seen.add(heading);
      continue;
    }
    if (!line.startsWith('* ')) continue;
    const list = PRICE_LISTS[heading];
    if (!list) {
      if (LOOKS_PRICED.test(line))
        throw new Error(`cursor: a price line under the unknown heading ${JSON.stringify(heading)}`);
      continue;
    }
    const given = FREE_LINE.exec(line);
    if (given) {
      free.push(given[1]);
      continue;
    }
    const match = PRICE_LINE.exec(line);
    if (!match) throw new Error(`cursor: unread price line ${JSON.stringify(line)}`);
    found.push({ list, match });
  }
  for (const heading of REQUIRED_LISTS) {
    if (!seen.has(heading)) throw new Error(`cursor: no "${heading}" list on the page`);
  }
  return { found, free };
}

// The page states the exemption as a rule, not a list: every cache-read price of the model below the threshold.
function exemptModels(rows, thirdParty, below) {
  const cacheReads = new Map();
  for (const row of rows) {
    if (!thirdParty.has(row.ModelId) || row.TokenClass !== 'cache_read') continue;
    cacheReads.set(row.ModelId, [...(cacheReads.get(row.ModelId) ?? []), row.ListUnitPrice]);
  }
  return [...cacheReads]
    .filter(([, prices]) => prices.every((price) => compareDecimals(price, below) < 0))
    .map(([ModelId]) => ModelId);
}

const VARIANT = / (500k|1M)$/;
const isRanged = (row) => row.ContextTierMinInputTokens !== null || row.ContextTierMaxInputTokens !== null;
const unitPrices = (rows) => rows.filter(({ RowType }) => RowType === 'unit_price');

// The page lists a 500k or 1M variant as a model of its own and no longer states the input length where its
// rate begins. Where the earlier sheet priced the base model by input length, a price never moves because the
// page went silent: those rows stay as that sheet read them, while the page still prints their prices, the base
// model's below the range and the variant's above it. A price the page changed, with no range stated, stops the build.
function keepRanges(rows, earlier) {
  if (!earlier) return rows;
  const variants = new Map();
  for (const row of unitPrices(rows)) {
    const suffix = VARIANT.exec(row.ModelName);
    if (suffix) variants.set(`${slug(row.ModelName.slice(0, suffix.index))} ${row.ServiceTier}`, row);
  }
  const kept = new Map();
  for (const row of unitPrices(earlier.rows).filter(isRanged)) {
    const key = `${row.ModelId} ${row.ServiceTier}`;
    if (variants.has(key)) kept.set(key, [...(kept.get(key) ?? []), row]);
  }
  for (const [key, ranged] of kept) {
    const [ModelId, tier] = key.split(' ');
    const variantId = variants.get(key).ModelId;
    const pagePrice = (id, TokenClass) =>
      unitPrices(rows).find((row) => row.ModelId === id && row.ServiceTier === tier && row.TokenClass === TokenClass);
    const base = unitPrices(rows).filter((row) => row.ModelId === ModelId && row.ServiceTier === tier);
    for (const row of ranged) {
      const printed = pagePrice(row.ContextTierMinInputTokens === null ? ModelId : variantId, row.TokenClass);
      if (!printed || compareDecimals(printed.ListUnitPrice, row.ListUnitPrice) !== 0)
        throw new Error(
          `cursor: ${row.SkuPriceId} has a new price and the page states no input length where it applies`,
        );
    }
    if (base.some((row) => !ranged.some((range) => range.TokenClass === row.TokenClass)))
      throw new Error(`cursor: ${ModelId} ${tier} has a token class the earlier sheet did not price by input length`);
  }
  const replaced = new Set(kept.keys());
  return [
    ...rows.filter((row) => row.RowType !== 'unit_price' || !replaced.has(`${row.ModelId} ${row.ServiceTier}`)),
    ...[...kept.values()].flat(),
  ];
}

// A model the page no longer lists keeps its rows from the earlier sheet, and so keeps the exemption that
// sheet's rule gave it: its prices did not move, so neither does the rate on top of them.
function keptExemptions(earlier, rows) {
  const onPage = new Set(rows.map(({ ModelId }) => ModelId));
  const rate = earlier?.rows.find(({ SkuPriceId }) => SkuPriceId === 'cursor:additive:cursor-token-rate');
  return (rate?.ExcludedModels ?? []).filter((ModelId) => !onPage.has(ModelId));
}

export function parse(pages, factory, earlier) {
  const pricing = pages['cursor-pricing'];
  const page = pricing.text;
  const thirdParty = new Set();
  const { found, free } = priceLines(page);
  const listed = found.flatMap(({ list, match }) => {
    const [, label, publisher, input, cacheWrite, cacheRead, output] = match;
    const { name, tier } = readModel(label);
    const identity = {
      ModelId: slug(name),
      ModelName: name,
      ModelIdBasis: 'display_name_slug',
      ModelPublisher: publisher,
      ...tier,
    };
    if (list === 'third-party') thirdParty.add(identity.ModelId);
    const prices = {
      input_uncached: amountOf(input),
      [CACHE_WRITE]: amountOf(cacheWrite),
      cache_read: amountOf(cacheRead),
      output: amountOf(output),
    };
    return Object.entries(prices)
      .filter(([, ListUnitPrice]) => ListUnitPrice !== null)
      .map(([TokenClass, ListUnitPrice]) => factory.price(pricing, { ...identity, TokenClass, ListUnitPrice }));
  });
  const rows = keepRanges(listed, earlier);

  // The page states the uplift and names the eligible models on another page, so the multiplier and its
  // list stay as the earlier sheet read them.
  requireMatch(
    page,
    /Opting in to regional data residency incurs a 10% uplift on Model pricing for eligible Models\./,
    'data residency uplift',
  );
  const residency = earlier?.rows.find(({ SkuPriceId }) => SkuPriceId === 'cursor:multiplier:data-residency-us');
  if (residency && residency.Multiplier !== '1.1')
    throw new Error(`cursor: the page states a 10% uplift and the earlier sheet ${residency.Multiplier} times`);
  if (residency) rows.push(residency);

  requireMatch(page, /billed at the model's API rate plus 20%/, 'Max Mode rate');
  rows.push(
    factory.multiplier(pricing, {
      key: 'max-mode',
      ModifierKind: 'max_mode',
      Multiplier: '1.2',
      Condition: 'Max Mode on legacy request-based plans.',
    }),
  );

  const [, rateName, rate] = requireMatch(
    page,
    /include a ([A-Z][\w ]* Token Rate) of \$([\d.]+) per million tokens/,
    'token rate',
  );
  const exemptBelow = requireMatch(
    page,
    new RegExp(
      `The ${rateName} also does not apply to third-party models whose cache-read price is strictly below \\$([\\d.]+) per million tokens across every pricing tier\\.`,
    ),
    `${rateName} exemption`,
  )[1];
  rows.push(
    factory.additiveRate(pricing, {
      key: 'cursor-token-rate',
      RateName: rateName,
      ListUnitPrice: rate,
      ExcludedModels: [...exemptModels(rows, thirdParty, exemptBelow), ...keptExemptions(earlier, rows)],
      Condition: `Teams and Enterprise plans, on eligible third-party models, for input, output and cached tokens, including with your own API key. Never on included models or Cost mode requests. ExcludedModels are the third-party models whose cache read is below USD ${exemptBelow} per 1M tokens on every row, as the page's rule states.`,
    }),
  );

  return {
    rows,
    omissions: [
      {
        item: 'Where the rates of the 500k and 1M variants begin',
        reason:
          'The page lists each variant as a model with its own prices and states no input length where they apply. Each is carried under its own name, and the base model keeps the input-length rows the earlier sheet read.',
      },
      ...free.map((name) => ({
        item: `${name}, which the page prints as free`,
        reason: 'The sheet carries no price of zero, so the model has no row.',
      })),
      { item: 'Credit rate', reason: 'The page sells prepaid credit at model rates and states no unit conversion.' },
      {
        item: 'Weekly pool draw-down rates',
        reason: 'The page says models draw at different rates and publishes none.',
      },
      {
        item: 'cache_write_5m and cache_write_1h',
        reason: 'The page publishes one "cache write" price with no duration. Rows carry cache_write_unspecified.',
      },
      { item: 'Batch and reasoning rows', reason: 'Not on the page.' },
    ],
  };
}
