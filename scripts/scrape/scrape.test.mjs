import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { cpSync, existsSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, test } from 'node:test';
import Ajv2020 from 'ajv/dist/2020.js';
import { fallbackProblems, overlapProblems } from '../validate.mjs';
import { buildCrosscheck } from './lib/crosscheck.mjs';
import { compareDecimals, maxDecimal, multiplyDecimals, perTokenToPerMillion } from './lib/decimal.mjs';
import { diffSheets, renderDiff } from './lib/diff.mjs';
import { moneyOf, parseTables, stripMarkup } from './lib/markdown.mjs';
import { makeRowFactory } from './lib/rows.mjs';
import {
  boundingFallback,
  announcedCheck,
  buildEachSheet,
  buildSheets,
  carriedFrom,
  CATALOG_VERSION,
  compareVersions,
  endingCheck,
  loadPages,
  loadSources,
  modelsEndingWhole,
  priceEndings,
  pricesEndingUnfollowed,
  PROVIDERS,
  readRelease,
  refreshing,
  releaseBefore,
  releases,
  releaseDiff,
  renderSheet,
  ROOT,
  sheetFileName,
  TESTDATA,
} from './lib/sheets.mjs';
import { unpricedModels } from './lib/unpriced.mjs';
import * as anthropicParser from './parsers/anthropic.mjs';
import * as copilotParser from './parsers/copilot.mjs';
import * as cursorParser from './parsers/cursor.mjs';
import * as googleParser from './parsers/google.mjs';
import * as openaiParser from './parsers/openai.mjs';
import { PAGES } from './sources.mjs';

// Provider pages are third-party text, so they are not published. A checkout without the pages the
// newest release cites runs the tests on hand-written pages and the committed sheets, and skips the rest by name.
const saved = ({ file, sha256 }) =>
  existsSync(join(TESTDATA, file)) &&
  createHash('sha256')
    .update(readFileSync(join(TESTDATA, file)))
    .digest('hex') === sha256;
const newestSources = loadSources();
const pagesSaved = newestSources.filter((source) => !source.carriedFrom).every(saved);
const needsPages = {
  skip: pagesSaved ? false : `the pages ${CATALOG_VERSION} cites are not saved here: provider pages are not published`,
};
// A sheet the newest release carries was read against its page when the earlier release was built.
const carriedPages = newestSources.filter((source) => source.carriedFrom).map(({ id }) => id);
const needsPagesOf = (...providers) => {
  const carried = PAGES.filter(({ id, provider }) => providers.includes(provider) && carriedPages.includes(id));
  if (carried.length === 0) return needsPages;
  return { skip: `${CATALOG_VERSION} carries ${[...new Set(carried.map(({ provider }) => provider))].join(', ')}` };
};
const needsEveryPage = needsPagesOf(...PROVIDERS);
const pages = pagesSaved ? loadPages() : {};
const { sheets } = pagesSaved ? buildSheets(pages) : { sheets: [] };
const sheet = (provider) => sheets.find(({ Provider }) => Provider === provider);
const PREVIOUS = releaseBefore(CATALOG_VERSION);
// From 0.4.1 the fallback is the highest price a lookup can reach, composed prices included. A published release never changes.
const FIRST_COMPOSED_RELEASE = '0.4.1';
const BUILD = join(ROOT, 'scripts', 'scrape', 'build.mjs');

function priceOf(provider, modelId, tokenClass, scope = {}) {
  const matches = sheet(provider).rows.filter(
    (row) =>
      row.RowType === 'unit_price' &&
      row.ModelId === modelId &&
      row.TokenClass === tokenClass &&
      Object.entries({ ServiceTier: 'standard', ...scope }).every(([field, value]) => row[field] === value),
  );
  assert.equal(matches.length, 1, `${provider} ${modelId} ${tokenClass}: expected one row, found ${matches.length}`);
  return matches[0];
}

const price = (...args) => priceOf(...args).ListUnitPrice;

function rowById(id) {
  return sheets.flatMap(({ rows }) => rows).find((row) => row.SkuPriceId === id);
}

// A hand-written page needs no saved provider text, so the parser tests below never skip.
const SHEET_DATE = '2026-11-07';
const handWritten = (text) => ({
  url: 'https://example.com/pricing.md',
  retrievedAt: `${SHEET_DATE}T12:00:00Z`,
  sha256: '0'.repeat(64),
  text,
});
const factoryFor = ({ sheet, serviceProviderName }) =>
  makeRowFactory({ provider: sheet, serviceProviderName, sheetDate: SHEET_DATE });

const CONTEXT_HEADER = [
  `| Model | ${['input', 'output', 'cached input', '30m write', '12h write'].flatMap((column) => [`Short context ${column}`, `Long context ${column}`]).join(' | ')} |`,
  `|${' --- |'.repeat(11)}`,
];

const UPLIFTS =
  'Regional processing (data residency) adds 10% for models released on or after March 5, 2026. FedRAMP adds 10%.';

// solPromotion and lawPromotion null leave the sentence out, as a page does once a promotion is gone.
function openaiPage({
  solPromotion = 'until November 30, 2026',
  lawPromotion = 'GPT-6 Astra for Law promotional pricing is available at least through December 31, 2026.',
  uplifts = UPLIFTS,
  flagship = [],
  specialized = [],
  beforeTools = [],
  webSearch = [
    '| Web search | Web search (incl. images) | $10.00 / 1k calls + Search content tokens billed at model rates. |',
    '| Web search | Web search preview (other models) | $25.00 / 1k calls + Search content tokens are free. |',
  ],
} = {}) {
  return [
    'Flagship models',
    '',
    'Standard',
    '',
    '### Standard pricing data',
    '',
    ...CONTEXT_HEADER,
    '| gpt-5.6-sol | $4.00 | $8.00 | $20.00 | $30.00 | $0.40 | $0.80 | - | - | - | - |',
    '| gpt-6-astra | $10.00 | $20.00 | $50.00 | $75.00 | $1.00 | $2.00 | $12.50 | $25.00 | $25.00 | $50.00 |',
    '',
    ...flagship,
    'For models and service tiers with **Long** rates, use **Short** for requests with up to 272,000 input tokens, including cached input. Above 272,000 input tokens, Long rates apply to all input and output tokens in that request.',
    '',
    ...(solPromotion === null ? [] : [`GPT-5.6 Sol’s promotional pricing is available ${solPromotion}.`, '']),
    'Specialized models',
    '',
    'Standard',
    '',
    '### Grouped Pricing Table data',
    '',
    '| Category | Model | Input | Output | Cached input | 30m write | 12h write |',
    '| --- | --- | --- | --- | --- | --- | --- |',
    ...specialized,
    '| <a id="legal-model-configurations"></a>Legal | gpt-6-astra-law | $10.00 | $50.00 | $1.00 | - | - |',
    '| Embedding | text-embedding-3-small | $0.02 | - | - | - | - |',
    '| Moderation | omni-moderation-latest | Free | - | - | - | - |',
    '',
    ...(lawPromotion === null ? [] : [lawPromotion, '']),
    ...beforeTools,
    'Tools',
    '',
    '### Grouped Pricing Table data',
    '',
    '| Tool | Details | Pricing |',
    '| --- | --- | --- |',
    ...webSearch,
    '| File search | Tool call | $2.50 / 1k calls |',
    '',
    uplifts,
    '',
  ].join('\n');
}

const FLOOR_NOTE =
  'Promotional price, available at least through December 31, 2026. The page states no price after that day.';

const parseOpenai = (text) =>
  openaiParser.parse(
    {
      'openai-pricing': handWritten(text),
      'openai-reasoning': handWritten('Reasoning tokens are billed as [output tokens](/docs/pricing).'),
    },
    factoryFor(openaiParser.META),
  ).rows;

const handRow = (rows, id) => rows.find(({ SkuPriceId }) => SkuPriceId === id);

const htmlRow = (cells) => ['<tr>', ...cells.flatMap((cell) => ['<td>', '', ...cell, '', '</td>']), '</tr>'];

const tier = (title, input, output) => [
  title,
  '',
  '<table>',
  '<thead>',
  ...htmlRow([['Feature'], ['Free Tier'], ['Paid Tier, per 1M tokens in USD']]),
  '</thead>',
  '<tbody>',
  ...htmlRow([['Input price'], ['Not available'], input]),
  ...htmlRow([['Output price (including thinking tokens)'], ['Not available'], output]),
  '</tbody>',
  '</table>',
  '',
];

const callout = (kind, lines) => [`> **${kind}:**`, '> ', ...lines.map((line) => `> ${line}`)];

const parseGoogle = (text) =>
  googleParser.parse({ 'google-pricing': handWritten(text) }, factoryFor(googleParser.META)).rows;

const ANTHROPIC_CACHE_HITS = [
  '| Claude Fable 5.2 and Claude Mythos 5.2 | 0.025x | $0.20 USD |',
  '| Claude Opus 5.5 | 0.05x | $0.20 USD |',
  '| Claude Sonnet 5.5 | 0.05x | $0.10 USD |',
];

// cacheHits: null leaves out the per-model cache hit table, as the page printed before it had one.
function anthropicPage({ cacheHits = ANTHROPIC_CACHE_HITS } = {}) {
  const limited = ' ([limited availability](https://example.com/access))';
  return [
    '| Model | Base input tokens | 5m cache writes | 1h cache writes | Cache hits and refreshes | Output tokens |',
    '| :-- | :-- | :-- | :-- | :-- | :-- |',
    '| Claude Fable 5.2 | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |',
    `| Claude Mythos 5.2${limited} | $8 / MTok | $10 / MTok | $16 / MTok | $0.20 / MTok<sup>1</sup> | $40 / MTok |`,
    '| Claude Opus 5.5 | $4 / MTok | $5 / MTok | $8 / MTok | $0.20 / MTok<sup>2</sup> | $20 / MTok |',
    '| Claude Sonnet 5.5 | $2 / MTok | $2.50 / MTok | $4 / MTok | $0.10 / MTok<sup>2</sup> | $10 / MTok |',
    '| Claude Haiku 4.5 | $1 / MTok | $1.25 / MTok | $2 / MTok | $0.10 / MTok | $5 / MTok |',
    '',
    '### Prompt caching',
    '',
    '| Cache operation | Multiplier | Duration |',
    '| --- | --- | --- |',
    '| 5-minute cache write | 1.25x base input price | 5 minutes |',
    '| 1-hour cache write | 2x base input price | 1 hour |',
    '| Cache read (hit) | 0.1x base input price on most models | Same as the write |',
    '',
    ...(cacheHits === null
      ? []
      : [
          '| Model | Cache hit multiplier | Cache hit price per million tokens |',
          '| --- | --- | --- |',
          ...cacheHits,
          '| All other models | 0.1x | See [Model pricing](https://example.com/pricing) |',
          '',
        ]),
    'For Claude 4.6 and later models, specifying US-only inference through the `inference_geo` parameter incurs a 1.1x multiplier on all token pricing categories.',
    '',
    '### Fast mode pricing',
    '',
    '| Model | Input | Output |',
    '| --- | --- | --- |',
    '| Claude Fable 5.2 | $16 USD / MTok | $80 USD / MTok |',
    '| Claude Mythos 5.2 | $16 USD / MTok | $80 USD / MTok |',
    '| Claude Opus 5.5 | $8 USD / MTok | $40 USD / MTok |',
    '',
    '### Batch processing',
    '',
    'The Batch API allows asynchronous processing with a 50 percent discount on both input and output tokens.',
    '',
    '| Model | Batch input | Batch output |',
    '| :-- | :-- | :-- |',
    '| Claude Fable 5.2 | $4 / MTok | $20 / MTok |',
    `| Claude Mythos 5.2${limited} | $4 / MTok | $20 / MTok |`,
    '| Claude Sonnet 5.5 | $1 / MTok | $5 / MTok |',
    '',
    '| Model | Tool use system prompt tokens: auto, none | Tool use system prompt tokens: any, tool |',
    '| :-- | :-- | :-- |',
    '| Claude Opus 5.5 | 286 tokens | |',
    '| Claude Sonnet 5.5 | 286 tokens | |',
    '',
    'Web search is available for **$10 USD per 1,000 searches**.',
    'Additional usage is billed at **$0.05 USD per hour, per container**.',
    '',
    '| Usage | Rate | Billed while |',
    '| --- | --- | --- |',
    '| Session runtime | $0.08 USD per session-hour | running |',
    '',
    'Usage is converted to CCUs at $0.01 USD per CCU.',
    '',
  ].join('\n');
}

const ANTHROPIC_STATUS = [
  '| API model name | Current state |',
  '| --- | --- |',
  '| claude-fable-5-2 | Active |',
  '| claude-mythos-5-2 | Active |',
  '| claude-opus-5-5 | Active |',
  '| claude-sonnet-5-5 | Active |',
  '| claude-haiku-4-5-20251001 | Active |',
  '',
].join('\n');

const THINKING_BILLED = 'With thinking on, the tokens Claude spends reasoning are billed as output tokens.';

const parseAnthropic = (text, previous, thinking = THINKING_BILLED) =>
  anthropicParser.parse(
    {
      'anthropic-pricing': handWritten(text),
      'anthropic-model-status': handWritten(ANTHROPIC_STATUS),
      'anthropic-thinking': handWritten(thinking),
    },
    factoryFor(anthropicParser.META),
    previous,
  ).rows;

function copilotPage() {
  return [
    '## Pricing tables',
    '',
    '### Google',
    '',
    '| Model | Release status | Category | Tier | Threshold (input tokens) | Input | Cached input | Output |',
    '| --- | --- | --- | --- | --- | --: | --: | --: |',
    '| Gemini 4 Argon[^gemini-4-argon-promo] | GA | Powerful | Default | Not applicable | $2.00 | $0.10 | $10.00 |',
    '| Gemini 4 Carbon[^gemini-4-carbon-promo] | GA | Powerful | Default | Not applicable | $2.00 | $0.10 | $10.00 |',
    '',
    '1 AI credit = $0.01 USD',
    '',
    '[^gemini-4-argon-promo]: Gemini 4 Argon has a promotional price until December 1, 2026.',
    '',
    '[^gemini-4-carbon-promo]: Gemini 4 Carbon has a promotional price until December 1, 2026. Starting December 1, 2026, pricing is $4.00 per 1M input tokens, $0.20 per 1M cached input tokens, and $20.00 per 1M output tokens.',
    '',
  ].join('\n');
}

const parseCopilot = (text) =>
  copilotParser.parse(
    {
      'github-copilot-pricing': handWritten(text),
      'github-copilot-legacy-multipliers': handWritten(
        '| Model | Multiplier |\n| --- | --- |\n| Gemini 4 Argon | 1 |\n',
      ),
      'github-copilot-legacy-requests': handWritten('Purchase additional premium requests at $0.04/request.'),
    },
    factoryFor(copilotParser.META),
  ).rows;

const ROUTE_TO_FLASH = [
  'Gemini 2.5 Pro (`gemini-2.5-pro`) is',
  '[deprecated](/docs/deprecations#gemini-2.5-pro-models) and is no longer',
  'available to select in Google AI Studio. Effective December 1, 2026, all API',
  'requests to `gemini-2.5-pro` will automatically route to',
  '[Gemini 3.8 Flash (`gemini-3.8-flash`)](/docs/models/gemini-3.8-flash) and be',
  'billed at [Gemini 3.8 Flash rates](/docs/pricing#gemini-3.8-flash).',
];

function reroutePage(notice = ROUTE_TO_FLASH) {
  return [
    '# Gemini Developer API pricing',
    '',
    '## Gemini 3.8 Flash {#gemini-3.8-flash}',
    '',
    '*[`gemini-3.8-flash`](/docs/models/gemini-3.8-flash)*',
    '',
    ...tier(
      'Standard',
      ['$0.75 through December 31, 2026.', '$1.50 starting January 1, 2027.'],
      ['$3.75 through December 31, 2026.', '$7.50 starting January 1, 2027.'],
    ),
    ...tier('Contributor', ['$0.375'], ['$1.875']),
    '',
    '## Gemini 2.5 Pro {#gemini-2.5-pro}',
    '',
    '*[`gemini-2.5-pro`](/docs/models/gemini-2.5-pro)*',
    '',
    ...callout('Warning', notice),
    '',
    ...tier(
      'Standard',
      ['$1.25, prompts <= 200k tokens', '$2.50, prompts > 200k tokens'],
      ['$10.00, prompts <= 200k tokens', '$15.00, prompts > 200k'],
    ),
    '',
  ].join('\n');
}

const ARGON_NOTICE = [
  'Gemini 9 Argon (`gemini-9-argon`) is',
  '[deprecated](/docs/deprecations#gemini-9-models). Effective December 15, 2026,',
  'it will no longer be available to select in Google AI Studio. API requests to',
  '`gemini-9-argon` will automatically route to',
  '[Gemini 9 Carbon (`gemini-9-carbon`)](/docs/models/gemini-9-carbon) at',
  '[Gemini 9 Carbon rates](/docs/pricing#gemini-9-carbon). For faster responses and',
  'lower per-turn token spend, consider',
  '[Gemini 9 Neon (`gemini-9-neon`)](/docs/pricing#gemini-9-neon).',
];
const ARGON_NOT_TRANSFERRED = [
  '',
  '[Contributor Tier](/docs/logs-policy#contributor-tier) eligibility is managed',
  'separately and does not transfer automatically through the redirect.',
];
const ARGON_STARTING = [
  'Gemini 9 Argon is a deprecated reasoning model. Starting',
  'December 15, 2026, requests automatically route to',
  '[Gemini 9 Carbon](/docs/pricing#gemini-9-carbon).',
];

// Gemini 9 Argon prices four tiers and routes to Gemini 9 Carbon, which prices three: no Priority tier, and a
// Contributor tier the notice says does not pass through the route.
function argonPage({ notice = ARGON_NOTICE, notTransferred = true, starting = ARGON_STARTING } = {}) {
  return [
    '# Gemini Developer API pricing',
    '',
    '## Gemini 9 Carbon {#gemini-9-carbon}',
    '',
    '*[`gemini-9-carbon`](/docs/models/gemini-9-carbon)*',
    '',
    ...tier('Standard', ['$6.00'], ['$30.00']),
    ...tier('Batch', ['$3.00'], ['$15.00']),
    ...tier('Contributor', ['$1.50'], ['$7.50']),
    '',
    '## Gemini 9 Argon {#gemini-9-argon}',
    '',
    '*[`gemini-9-argon`](/docs/models/gemini-9-argon)*',
    '',
    ...callout('Warning', [...notice, ...(notTransferred ? ARGON_NOT_TRANSFERRED : []), '']),
    '',
    ...starting,
    '',
    ...tier('Standard', ['$4.00'], ['$20.00']),
    ...tier('Batch', ['$2.00'], ['$10.00']),
    ...tier('Priority', ['$7.20'], ['$36.00']),
    ...tier('Contributor', ['$1.00'], ['$5.00']),
    '',
  ].join('\n');
}

// The rate a sheet answers for one request: the single row whose tier, context range and dates hold.
function rateOn(sheetRows, { model, tier = 'standard', tokenClass, date, inputTokens = 1000 }) {
  const holding = sheetRows.filter(
    (row) =>
      row.RowType === 'unit_price' &&
      row.PricingUnit === '1000000 Tokens' &&
      row.ModelId === model &&
      row.ServiceTier === tier &&
      row.TokenClass === tokenClass &&
      (row.ContextTierMinInputTokens ?? 0) < inputTokens &&
      inputTokens <= (row.ContextTierMaxInputTokens ?? Infinity) &&
      row.EffectiveStart <= date &&
      (row.EffectiveEnd === null || date < row.EffectiveEnd),
  );
  assert.equal(
    holding.length,
    1,
    `${model} ${tier} ${tokenClass} ${date}: ${holding.map(({ SkuPriceId }) => SkuPriceId)}`,
  );
  return holding[0];
}

// Costroid takes the first unit_price row that holds on the request's day. A row that starts on or before
// its sheet's date holds from any day, since a pinned release prices every request; a later start holds from itself.
const costroidRate = (sheet, { model, tokenClass, day, inputTokens = 1000, tier = 'standard' }) =>
  sheet.rows.find(
    (row) =>
      row.RowType === 'unit_price' &&
      row.ModelId === model &&
      row.TokenClass === tokenClass &&
      row.ServiceTier === tier &&
      row.RegionId === 'global' &&
      (row.EffectiveStart <= sheet.SheetDate || day >= row.EffectiveStart) &&
      (row.EffectiveEnd === null || day < row.EffectiveEnd) &&
      (row.ContextTierMinInputTokens === null || inputTokens > row.ContextTierMinInputTokens) &&
      (row.ContextTierMaxInputTokens === null || inputTokens <= row.ContextTierMaxInputTokens),
  );

describe('parsers on hand-written pages', () => {
  test('throws on an unknown heading before a priced table', () => {
    const renamed = openaiPage({
      beforeTools: [
        'Fine-tuning pricing',
        '',
        'Standard',
        '',
        '| Model | Input | Output | Cached input |',
        '| --- | --- | --- | --- |',
        '| gpt-4.1-2025-04-14 | $3.00 | $12.00 | $0.75 |',
        '',
      ],
    });
    assert.throws(() => parseOpenai(renamed), /unknown heading "Fine-tuning pricing" above the table/);
    const marked = openaiPage({
      beforeTools: [
        '### Long context pricing data',
        '',
        '| Model | Input | Output | Cached input |',
        '| --- | --- | --- | --- |',
        '| gpt-6-astra | $20.00 | $75.00 | $2.00 |',
        '',
      ],
    });
    assert.throws(() => parseOpenai(marked), /unknown heading "Long context pricing data"/);
    assert.equal(handRow(parseOpenai(openaiPage()), 'openai:gpt-4.1-2025-04-14:global:standard:all:output'), undefined);
  });

  test('reads a promotion end into EffectiveEnd', () => {
    const rows = parseOpenai(openaiPage());
    const sol = handRow(rows, 'openai:gpt-5.6-sol:global:standard:to-272000:input_uncached');
    assert.equal(sol.EffectiveEnd, '2026-12-01');
    assert.equal(sol.Note, 'Promotional price, available until November 30, 2026.');
    assert.equal(handRow(rows, 'openai:gpt-5.6-sol:global:standard:over-272000:output').EffectiveEnd, '2026-12-01');
    assert.equal(handRow(rows, 'openai:gpt-6-astra:global:standard:to-272000:input_uncached').EffectiveEnd, null);
    const through = parseOpenai(
      openaiPage({
        lawPromotion: 'For GPT-6 Astra for Law, promotional pricing is available through March 31, 2027.',
      }),
    );
    const law = handRow(through, 'openai:gpt-6-astra-law:global:standard:all:cache_read');
    assert.equal(law.EffectiveEnd, '2027-04-01');
    assert.equal(law.Note, 'Promotional price, available through March 31, 2027.');
    assert.throws(() => parseOpenai(openaiPage({ solPromotion: 'for now' })), /unread promotion "GPT-5\.6 Sol’s/);
  });

  test('a promotion stated to hold at least through a day has no end, and its note says the page states none', () => {
    const law = handRow(parseOpenai(openaiPage()), 'openai:gpt-6-astra-law:global:standard:all:cache_read');
    assert.equal(law.EffectiveEnd, null);
    assert.equal(law.Note, FLOOR_NOTE);
  });

  test('reads every model a promotion sentence names', () => {
    const specialized = [
      '| Life Sciences — Trusted Access: [Rosalind](https://example.com/) | gpt-6-rosalind (short context) | $10.00 | $50.00 | $1.00 | $12.50 | $25.00 |',
      '| Legal model configurations | gpt-6.2-astra-law (short context) | $8.00 | $40.00 | $0.40 | $10.00 | $20.00 |',
      '| Legal model configurations | gpt-6.2-astra-law (long context) | $16.00 | $60.00 | $0.80 | $20.00 | $40.00 |',
    ];
    const named = (models) => `${models} promotional pricing is available at least through December 31, 2026.`;
    const rows = parseOpenai(
      openaiPage({
        specialized,
        lawPromotion: named('GPT-6 Astra for Law, GPT-6.2 Astra for Law, and GPT-6 Rosalind'),
      }),
    );
    for (const id of [
      'openai:gpt-6-astra-law:global:standard:all:output',
      'openai:gpt-6.2-astra-law:global:standard:over-272000:input_uncached',
      'openai:gpt-6-rosalind:global:standard:to-272000:cache_write_12h',
    ]) {
      assert.equal(handRow(rows, id).Note, FLOOR_NOTE, id);
    }
    assert.equal(handRow(rows, 'openai:gpt-6.2-astra-law:global:standard:to-272000:output').ListUnitPrice, '40.00');
    assert.equal(handRow(rows, 'openai:gpt-6-rosalind:global:standard:to-272000:output').ModelStatus, 'limited');
    assert.equal(handRow(rows, 'openai:gpt-6.2-astra-law:global:standard:to-272000:output').ModelStatus, 'unstated');
    assert.throws(
      () => parseOpenai(openaiPage({ specialized, lawPromotion: named('GPT-6 Astra for Law and GPT-9 Nova') })),
      /a promotion names gpt-9-nova, which no priced table lists/,
    );
    assert.throws(
      () =>
        parseOpenai(openaiPage({ specialized, lawPromotion: named('GPT-6 Astra for Law and the Rosalind models') })),
      /unread model names/,
    );
  });

  test('reads a healthcare model configuration that a promotion sentence names', () => {
    const specialized = [
      '| <a id="healthcare-model-configurations"></a>Healthcare model configurations | gpt-6.2-sol-healthcare (short context) | $2.00 | $10.00 | $0.10 | $2.50 | $5.00 |',
      '| Healthcare model configurations | gpt-6.2-sol-healthcare (long context) | $4.00 | $15.00 | $0.20 | $5.00 | $10.00 |',
    ];
    const rows = parseOpenai(
      openaiPage({
        specialized,
        lawPromotion:
          'GPT-6 Astra for Law and GPT-6.2 Sol Healthcare promotional pricing is available at least through December 31, 2026.',
      }),
    );
    const short = handRow(rows, 'openai:gpt-6.2-sol-healthcare:global:standard:to-272000:output');
    assert.equal(short.ListUnitPrice, '10.00');
    assert.equal(short.Note, FLOOR_NOTE);
    assert.equal(short.ModelStatus, 'unstated');
    assert.equal(
      handRow(rows, 'openai:gpt-6.2-sol-healthcare:global:standard:over-272000:cache_write_12h').ListUnitPrice,
      '10.00',
    );
    assert.equal(handRow(rows, 'openai:gpt-6-astra-law:global:standard:all:output').Note, FLOOR_NOTE);
    const unknown = specialized.map((line) =>
      line.replaceAll('Healthcare model configurations', 'Finance model configurations'),
    );
    assert.throws(
      () => parseOpenai(openaiPage({ specialized: unknown })),
      /unknown category "Finance model configurations"/,
    );
  });

  test('a promotion the page no longer mentions leaves its model priced with no end', () => {
    const rows = parseOpenai(openaiPage({ solPromotion: null, lawPromotion: null }));
    const sol = handRow(rows, 'openai:gpt-5.6-sol:global:standard:to-272000:input_uncached');
    assert.equal(sol.ListUnitPrice, '4.00');
    assert.equal(sol.EffectiveEnd, null);
    assert.equal(sol.Note, undefined);
    assert.equal(handRow(rows, 'openai:gpt-6-astra-law:global:standard:all:output').EffectiveEnd, null);
    const lawOnly = parseOpenai(openaiPage({ solPromotion: null }));
    assert.equal(handRow(lawOnly, 'openai:gpt-6-astra-law:global:standard:all:output').Note, FLOOR_NOTE);
    assert.equal(handRow(lawOnly, 'openai:gpt-5.6-sol:global:standard:over-272000:output').EffectiveEnd, null);
  });

  test('ends an Ultrafast promotion on its stated day and follows it with the stated multiple of Standard', () => {
    const stated =
      'Promotional Ultrafast pricing for GPT-6 Astra and Sol ends February 28, 2027 (Pacific time). Starting March 1, Ultrafast costs 6× the Standard rate for these models.';
    const ultrafast = (sentence = stated) => [
      ...CONTEXT_HEADER,
      '| gpt-6-sol | $2.00 | $4.00 | $10.00 | $15.00 | $0.20 | $0.40 | - | - | - | - |',
      '',
      'Ultrafast',
      '',
      '### Ultrafast pricing data',
      '',
      ...CONTEXT_HEADER,
      '| gpt-6-astra | $30.00 | $60.00 | $150.00 | $225.00 | $3.00 | $6.00 | - | - | - | - |',
      '| gpt-6-sol | $6.00 | $12.00 | $30.00 | $45.00 | $0.60 | $1.20 | - | - | - | - |',
      '| gpt-5.6-sol | $24.00 | $48.00 | $120.00 | $180.00 | $2.40 | $4.80 | - | - | - | - |',
      '',
      sentence,
      '',
    ];
    const read = (sentence) => parseOpenai(openaiPage({ flagship: ultrafast(sentence), solPromotion: null }));
    const rows = read();
    const promotional = handRow(rows, 'openai:gpt-6-astra:global:ultrafast:to-272000:input_uncached');
    assert.equal(promotional.ListUnitPrice, '30.00');
    assert.equal(promotional.EffectiveEnd, '2027-03-01');
    assert.equal(promotional.Note, 'Ultrafast promotional price, available through February 28, 2027 (Pacific time).');
    const list = handRow(rows, 'openai:gpt-6-astra:global:ultrafast:to-272000:input_uncached:from-2027-03-01');
    assert.equal(list.ListUnitPrice, '60.00');
    assert.equal(list.EffectiveEnd, null);
    assert.equal(list.Note, 'Ultrafast list price, 6 times the Standard rate starting March 1, 2027 (Pacific time).');
    const ask = (model, date) =>
      rateOn(rows, { model, tier: 'ultrafast', tokenClass: 'output', date, inputTokens: 300000 }).ListUnitPrice;
    assert.equal(ask('gpt-6-astra', '2027-02-28'), '225.00');
    assert.equal(ask('gpt-6-astra', '2027-03-01'), '450.00');
    assert.equal(ask('gpt-6-sol', '2027-02-28'), '45.00');
    assert.equal(ask('gpt-6-sol', '2027-03-01'), '90.00');
    assert.equal(ask('gpt-5.6-sol', '2027-03-01'), '180.00');
    assert.throws(() => read(stated.replace('March 1,', 'March 8,')), /a gap in the Ultrafast prices/);
    assert.throws(
      () => read(stated.replace('Astra and Sol', 'Astra and Nova')),
      /ultrafast gpt-6-nova, which no table/,
    );
    assert.throws(
      () => read('Promotional Ultrafast pricing for GPT-6 Astra ends soon.'),
      /unread tier promotion "Promotional Ultrafast/,
    );
  });

  test('a promotion of the healthcare configurations listed covers every model of that category', () => {
    const rows = parseOpenai(
      openaiPage({
        specialized: [
          '| <a id="healthcare-model-configurations"></a>Healthcare model configurations | gpt-6-luna-healthcare (short context) | $0.10 | $0.50 | $0.01 | - | - |',
          '| Healthcare model configurations | gpt-6-sol-healthcare (long context) | $4.00 | $15.00 | $0.20 | - | - |',
        ],
        lawPromotion:
          'For GPT-6 Astra for Law, and the Healthcare model configurations listed here, promotional pricing is available at least through December 31, 2026.',
      }),
    );
    for (const id of [
      'openai:gpt-6-astra-law:global:standard:all:output',
      'openai:gpt-6-luna-healthcare:global:standard:to-272000:output',
      'openai:gpt-6-sol-healthcare:global:standard:over-272000:output',
    ])
      assert.equal(handRow(rows, id).Note, FLOOR_NOTE, id);
  });

  test('names the Private Inference uplift among the omissions and stops on terms it cannot read', () => {
    const omissionsOf = (privateInference) =>
      openaiParser.parse(
        {
          'openai-pricing': handWritten(openaiPage({ uplifts: `${UPLIFTS} ${privateInference}` })),
          'openai-reasoning': handWritten('Reasoning tokens are billed as [output tokens](/docs/pricing).'),
        },
        factoryFor(openaiParser.META),
      ).omissions;
    const stated =
      '[Private Inference](https://example.com/) (alpha) adds 40% to standard token rates and uses confidential computing.';
    assert.deepEqual(
      omissionsOf(stated).find(({ item }) => item.startsWith('Private Inference')),
      {
        item: 'Private Inference uplift of 40% on standard token rates',
        reason: 'The page marks it alpha. Not modelled in schema 0.1.',
      },
    );
    assert.ok(!omissionsOf('').some(({ item }) => item.startsWith('Private Inference')));
    assert.throws(
      () => omissionsOf('Private Inference requests cost 40% more.'),
      /openai: unread Private Inference terms/,
    );
  });

  test('reads the data residency and FedRAMP uplifts, and the model whose premium does not add up', () => {
    const of = (rows, key) => handRow(rows, `openai:multiplier:${key}`);
    const plain = parseOpenai(openaiPage());
    assert.equal(of(plain, 'data-residency').Multiplier, '1.1');
    assert.equal(of(plain, 'fedramp').Multiplier, '1.1');
    assert.equal(of(plain, 'fedramp').Condition, 'FedRAMP endpoints.');
    const capped = parseOpenai(
      openaiPage({ uplifts: `${UPLIFTS} For GPT\u20116.3 Astra, the total premium is 10% when both apply.` }),
    );
    assert.equal(
      of(capped, 'fedramp').Condition,
      'FedRAMP endpoints. For GPT-6.3 Astra, the total premium is 10% when both apply.',
    );
    assert.throws(
      () => parseOpenai(openaiPage({ uplifts: 'FedRAMP endpoints are charged list prices.' })),
      /uplifts not found/,
    );
  });

  test('reads the prices of a model tier by tier', () => {
    const page = [
      '# Gemini Developer API pricing',
      '',
      '## Gemini 9 Pro {#gemini-9-pro}',
      '',
      '  *[`gemini-9-pro`](/docs/models/gemini-9-pro) and',
      '    [`gemini-9-pro-customtools`](/docs/models/gemini-9-pro#customtools)*',
      '',
      ...tier(
        'Standard',
        ['$2.00, prompts <= 200k tokens    ', '$4.00, prompts > 200k tokens'],
        ['$12.00 through November 30, 2026.   ', '$18.00 starting December 1, 2026.'],
      ),
      ...tier('Batch', ['$1.00'], ['$6.00']),
      '',
      '## Gemini 2.5 Pro {#gemini-2.5-pro}',
      '',
      '*[`gemini-2.5-pro`](/docs/models/gemini-2.5-pro)*',
      '',
      ...callout('Warning', [
        '  Gemini 2.5 Pro (`gemini-2.5-pro`) is',
        '  [deprecated](/docs/deprecations#gemini-2.5-pro-models).',
      ]),
      '',
      ...tier('Standard', ['$1.25'], ['$10.00']),
      '',
    ].join('\n');
    const rows = parseGoogle(page);
    const long = handRow(rows, 'google:gemini-9-pro-customtools:global:standard:over-200000:input_uncached');
    assert.equal(long.ListUnitPrice, '4.00');
    assert.equal(long.ModelName, 'Gemini 9 Pro');
    assert.equal(long.ModelStatus, 'unstated');
    assert.equal(handRow(rows, 'google:gemini-9-pro:global:standard:all:output').EffectiveEnd, '2026-12-01');
    assert.equal(
      handRow(rows, 'google:gemini-9-pro:global:standard:all:output:from-2026-12-01').ListUnitPrice,
      '18.00',
    );
    assert.equal(handRow(rows, 'google:gemini-9-pro:global:batch:all:output').ListUnitPrice, '6.00');
    assert.equal(handRow(rows, 'google:gemini-2.5-pro:global:standard:all:input_uncached').ModelStatus, 'deprecated');
    assert.deepEqual(handRow(rows, 'google:reasoning:thinking-tokens').AppliesToModels, [
      'gemini-9-pro',
      'gemini-9-pro-customtools',
      'gemini-2.5-pro',
    ]);
  });

  test("a rerouted Gemini model bills at its successor's rate from the reroute date", () => {
    const rows = parseGoogle(reroutePage());
    const ask = (model, date, inputTokens) => rateOn(rows, { model, tokenClass: 'output', date, inputTokens });
    assert.equal(ask('gemini-2.5-pro', '2026-11-30', 1000).ListUnitPrice, '10.00');
    assert.equal(ask('gemini-2.5-pro', '2026-11-30', 300000).ListUnitPrice, '15.00');
    for (const date of ['2026-12-01', '2026-12-31', '2027-01-01', '2028-01-01']) {
      for (const inputTokens of [1000, 300000]) {
        assert.equal(
          ask('gemini-2.5-pro', date, inputTokens).ListUnitPrice,
          ask('gemini-3.8-flash', date).ListUnitPrice,
        );
      }
    }
    const routed = handRow(rows, 'google:gemini-2.5-pro:global:standard:all:output:from-2026-12-01');
    assert.equal(routed.ListUnitPrice, '3.75');
    assert.equal(routed.EffectiveEnd, '2027-01-01');
    assert.equal(routed.ModelName, 'Gemini 2.5 Pro');
    assert.equal(routed.ModelStatus, 'deprecated');
    assert.equal(routed.SourceUrl, 'https://example.com/pricing.md');
    assert.equal(
      routed.Note,
      'Effective December 1, 2026, all API requests to gemini-2.5-pro will automatically route to Gemini 3.8 Flash (gemini-3.8-flash) and be billed at Gemini 3.8 Flash rates.',
    );
    assert.equal(
      handRow(rows, 'google:gemini-2.5-pro:global:standard:all:output:from-2027-01-01').ListUnitPrice,
      '7.50',
    );
    assert.equal(
      handRow(rows, 'google:gemini-2.5-pro:global:contributor:all:output:from-2026-12-01').ListUnitPrice,
      '1.875',
    );
    assert.equal(handRow(rows, 'google:gemini-2.5-pro:global:standard:to-200000:output').EffectiveEnd, '2026-12-01');
    assert.equal(handRow(rows, 'google:gemini-2.5-pro:global:standard:over-200000:output').Note, routed.Note);

    const google = readRelease('0.3.0').find(({ Provider }) => Provider === 'google');
    const published = (request) => rateOn(google.rows, request).ListUnitPrice;
    for (const [model, successor] of [
      ['gemini-2.5-pro', 'gemini-3.8-flash'],
      ['gemini-2.5-flash', 'gemini-3.5-flash-lite'],
    ]) {
      for (const tier of ['standard', 'batch', 'flex', 'priority', 'contributor']) {
        for (const tokenClass of ['input_uncached', 'output', 'cache_read']) {
          for (const date of ['2026-12-01', '2026-12-31', '2027-01-01', '2028-01-01']) {
            const request = { tier, tokenClass, date };
            assert.equal(published({ ...request, model }), published({ ...request, model: successor }));
          }
        }
      }
    }
    assert.equal(published({ model: 'gemini-2.5-pro', tokenClass: 'output', date: '2026-11-30' }), '10.00');
    assert.equal(published({ model: 'gemini-2.5-pro', tokenClass: 'output', date: '2026-12-01' }), '3.75');
    assert.equal(
      published({ model: 'gemini-2.5-pro', tokenClass: 'output', date: '2026-12-01', inputTokens: 300000 }),
      '3.75',
    );
    assert.equal(published({ model: 'gemini-2.5-pro', tokenClass: 'output', date: '2027-01-01' }), '7.50');
    assert.equal(
      published({ model: 'gemini-2.5-flash', tier: 'batch', tokenClass: 'cache_read', date: '2026-11-30' }),
      '0.03',
    );
    assert.equal(
      published({ model: 'gemini-2.5-flash', tier: 'batch', tokenClass: 'cache_read', date: '2026-12-01' }),
      '0.015',
    );
  });

  test('leaves out a Genie model and still refuses its qualifier on a text model', () => {
    const page = (heading) =>
      [
        '# Gemini Developer API pricing',
        '',
        `## ${heading} {#genie-4}`,
        '',
        '*[`genie-4`](/docs/models/genie-4)*',
        '',
        ...tier('Standard', ['$1.50 (text / reference image)'], ['$9.00 (text)', '$17.50 (video, audio included)']),
        '',
        '## Gemini 9 Flash {#gemini-9-flash}',
        '',
        '*[`gemini-9-flash`](/docs/models/gemini-9-flash)*',
        '',
        ...tier('Standard', ['$0.50'], ['$3.00']),
        '',
      ].join('\n');
    const { rows, omissions } = googleParser.parse(
      { 'google-pricing': handWritten(page('Genie 4')) },
      factoryFor(googleParser.META),
    );
    assert.ok(!rows.some(({ ModelId }) => ModelId === 'genie-4'));
    assert.equal(handRow(rows, 'google:gemini-9-flash:global:standard:all:input_uncached').ListUnitPrice, '0.50');
    assert.equal(omissions[0].item, 'Genie 4');
    assert.equal(omissions[0].reason, 'On the page, outside the text-token scope of the catalog.');
    assert.throws(() => parseGoogle(page('Gemini 9 World')), /unread qualifier "\(text \/ reference image\)"/);
  });

  test('each Gemini table is read under the one tier named above it', () => {
    const page = reroutePage();
    const note = '\n> **Note:**\n> \n> The tier is invite-only and gives you 50% off Standard\n> token rates.\n';
    const noted = page.replace('Contributor\n', `Contributor\n${note}`);
    assert.notEqual(noted, page);
    assert.deepEqual(parseGoogle(noted), parseGoogle(page));
    assert.throws(() => parseGoogle(page.replace('Contributor\n', '')), /a table under 0 tier names/);
    assert.throws(() => parseGoogle(page.replace('Contributor\n', 'Turbo\n')), /unknown tier Turbo/);
    assert.throws(() => parseGoogle(page.replaceAll('<table>', '')), /no table in/);
  });

  test('names the price the page dates for cache writes, and stops on terms it cannot read', () => {
    const omissionsOf = (sentence) =>
      googleParser
        .parse(
          { 'google-pricing': handWritten(`${callout('Warning', [sentence]).join('\n')}\n\n${reroutePage()}`) },
          factoryFor(googleParser.META),
        )
        .omissions.filter(({ item }) => item.startsWith('Cache writes on'));
    const stated =
      "Starting January 12, 2027, cache writes on all Gemini 4 models cost 1.25x your service tier's base input rate.";
    assert.deepEqual(omissionsOf(stated), [
      {
        item: 'Cache writes on Gemini 4 models at 1.25 times the input price from 2027-01-12',
        reason: 'The notice does not list the models it covers, and no table prints the price.',
      },
    ]);
    assert.deepEqual(omissionsOf('Prices can change.'), []);
    assert.throws(() => omissionsOf('Soon, cache writes on every model will cost more.'), /unread cache write terms/);
  });

  test('a reroute the parser cannot read stops the build', () => {
    const reworded = ROUTE_TO_FLASH.map((line) => line.replace('will automatically route to', 'will route to'));
    assert.throws(() => parseGoogle(reroutePage(reworded)), /unread reroute under Gemini 2\.5 Pro/);
    const billedElsewhere = ROUTE_TO_FLASH.map((line) => line.replace('pricing#gemini-3.8-flash', 'pricing#gemini-9'));
    assert.throws(() => parseGoogle(reroutePage(billedElsewhere)), /routes to gemini-3\.8-flash but bills at gemini-9/);
    const nowhere = ROUTE_TO_FLASH.map((line) => line.replaceAll('gemini-3.8-flash', 'gemini-9-flash'));
    assert.throws(() => parseGoogle(reroutePage(nowhere)), /routes to gemini-9-flash, which has no price/);
  });

  describe('a notice that dates the end of AI Studio selection and routes requests after it', () => {
    const NOTE =
      'Effective December 15, 2026, it will no longer be available to select in Google AI Studio. API requests to gemini-9-argon will automatically route to Gemini 9 Carbon (gemini-9-carbon) at Gemini 9 Carbon rates.';
    const NOT_TRANSFERRED =
      'Contributor Tier eligibility is managed separately and does not transfer automatically through the redirect.';
    const ARGON = 'google:gemini-9-argon:global';
    const ask = (rows, tier, tokenClass, date) =>
      rows.filter(
        (row) =>
          row.ModelId === 'gemini-9-argon' &&
          row.ServiceTier === tier &&
          row.TokenClass === tokenClass &&
          row.EffectiveStart <= date &&
          (row.EffectiveEnd === null || date < row.EffectiveEnd),
      );
    const priceOn = (rows, tier, tokenClass, date) => {
      const [only, ...more] = ask(rows, tier, tokenClass, date);
      assert.equal(more.length, 0, `${tier} ${tokenClass} ${date}`);
      return only?.ListUnitPrice;
    };

    test('keeps its own price before the day and takes the rates the notice names from it, tier by tier', () => {
      const rows = parseGoogle(argonPage());
      for (const [tier, tokenClass, own, carbon] of [
        ['standard', 'input_uncached', '4.00', '6.00'],
        ['standard', 'output', '20.00', '30.00'],
        ['batch', 'input_uncached', '2.00', '3.00'],
        ['batch', 'output', '10.00', '15.00'],
      ]) {
        assert.equal(priceOn(rows, tier, tokenClass, SHEET_DATE), own);
        assert.equal(priceOn(rows, tier, tokenClass, '2026-12-14'), own);
        assert.equal(priceOn(rows, tier, tokenClass, '2026-12-15'), carbon);
        assert.equal(priceOn(rows, tier, tokenClass, '2028-01-01'), carbon);
      }
      const own = handRow(rows, `${ARGON}:standard:all:output`);
      assert.deepEqual([own.EffectiveStart, own.EffectiveEnd, own.Note], [SHEET_DATE, '2026-12-15', NOTE]);
      const routed = handRow(rows, `${ARGON}:standard:all:output:from-2026-12-15`);
      assert.deepEqual(
        [routed.ListUnitPrice, routed.EffectiveEnd, routed.ModelName, routed.ModelStatus, routed.Note],
        ['30.00', null, 'Gemini 9 Argon', 'deprecated', NOTE],
      );
    });

    test('a tier the notice does not carry ends on the day with a note that the page names no price for it', () => {
      const rows = parseGoogle(argonPage());
      for (const [tokenClass, contributor, priority] of [
        ['input_uncached', '1.00', '7.20'],
        ['output', '5.00', '36.00'],
      ]) {
        assert.equal(priceOn(rows, 'contributor', tokenClass, '2026-12-14'), contributor);
        assert.equal(priceOn(rows, 'priority', tokenClass, '2026-12-14'), priority);
        for (const tier of ['contributor', 'priority']) {
          assert.deepEqual(ask(rows, tier, tokenClass, '2026-12-15'), []);
          assert.ok(
            !rows.some(({ SkuPriceId }) => SkuPriceId === `${ARGON}:${tier}:all:${tokenClass}:from-2026-12-15`),
          );
        }
      }
      assert.equal(
        handRow(rows, `${ARGON}:contributor:all:output`).Note,
        `${NOTE} ${NOT_TRANSFERRED} The page names no price for the contributor tier from 2026-12-15.`,
      );
      assert.equal(
        handRow(rows, `${ARGON}:priority:all:output`).Note,
        `${NOTE} The page names no price for the priority tier from 2026-12-15.`,
      );
      assert.equal(
        priceOn(parseGoogle(argonPage({ notTransferred: false })), 'contributor', 'output', '2026-12-15'),
        '7.50',
      );
      const google = [{ Provider: 'google', SheetDate: SHEET_DATE, rows }];
      assert.deepEqual(endingCheck(google, '2026-12-10').lines, [
        'google gemini-9-argon, priority and contributor tiers: its price ends in 5 days, with no later price. Read the page again on 2026-12-15. The fallback prices those tiers from 2026-12-15 until a sheet carries a later price.',
      ]);
      assert.deepEqual(endingCheck(google, '2026-11-30').lines, []);
    });

    test('a notice the parser cannot read whole stops the build', () => {
      const added = [...ARGON_NOTICE, '  Batch requests are not routed.'];
      assert.throws(
        () => parseGoogle(argonPage({ notice: added })),
        /unread sentence in the reroute under Gemini 9 Argon: "Batch requests are not routed\."/,
      );
      assert.throws(
        () => parseGoogle(argonPage({ starting: [] })),
        /Gemini 9 Argon states no day its requests route to gemini-9-carbon/,
      );
      const later = ARGON_STARTING.map((line) => line.replace('December 15', 'December 16'));
      assert.throws(
        () => parseGoogle(argonPage({ starting: later })),
        /routes to gemini-9-carbon from December 16, 2026, its notice to gemini-9-carbon from December 15, 2026/,
      );
      const freeTier = [...ARGON_NOTICE, ...ARGON_NOT_TRANSFERRED].map((line) =>
        line.replace('[Contributor Tier]', '[Free Tier]'),
      );
      assert.throws(
        () => parseGoogle(argonPage({ notice: freeTier, notTransferred: false })),
        /names an unknown tier Free in its reroute/,
      );
    });
  });

  const cursorPage = [
    '# Models & pricing',
    '',
    '* **Plus.** Agent with the included models at fixed settings.',
    '',
    '### Included models',
    '',
    '* Grok 4.7 (SpaceXSI): input $2/M, cache write -, cache read $0.5/M, output $6/M',
    '',
    '* Grok 4.7 (Fast) (SpaceXSI): input $4/M, cache write -, cache read $1/M, output $12/M',
    '',
    '* Grok 4.7 500k (SpaceXSI): input $4/M, cache write -, cache read $1/M, output $12/M',
    '',
    '* Composer Mini (SpaceXSI): input $0.05/M, cache write -, cache read $0.005/M, output $0.2/M',
    '',
    '### Model pricing',
    '',
    '* Claude Haiku 5.5 (Anthropic): input $0.1/M, cache write $0.125/M, cache read $0.01/M, output $0.5/M',
    '',
    '* Claude Opus 5.5 (Anthropic): input $5/M, cache write $6.25/M, cache read $0.5/M, output $25/M',
    '',
    '### Older models',
    '',
    '* Claude 4 Sonnet 1M (Anthropic): input $6/M, cache write $7.5/M, cache read $0.6/M, output $22.5/M',
    '',
    '* Claude Opus 4.7 (fast mode) (Anthropic): input $30/M, cache write $37.5/M, cache read $3/M, output $150/M',
    '',
    '## Top-ups and spending caps',
    '',
    '* **Third-party models**, from the first request, at API list price.',
    '',
    'Opting in to regional data residency incurs a 10% uplift on Model pricing for eligible Models.',
    '',
    "Max Mode is billed at the model's API rate plus 20%.",
    '',
    'Eligible third-party model requests include a Grok Build Token Rate of $0.25 per million tokens.',
    '',
    'The Grok Build Token Rate also does not apply to third-party models whose cache-read price is strictly below $0.10 per million tokens across every pricing tier. This exemption also applies when you use your own API key.',
    '',
  ].join('\n');
  const parseCursor = (text) =>
    cursorParser.parse({ 'cursor-pricing': handWritten(text) }, factoryFor(cursorParser.META)).rows;

  test('reads the token rate and its exemption rule under the name the page gives', () => {
    const rate = handRow(parseCursor(cursorPage), 'cursor:additive:cursor-token-rate');
    assert.equal(rate.RateName, 'Grok Build Token Rate');
    assert.equal(rate.ListUnitPrice, '0.25');
    assert.deepEqual(rate.ExcludedModels, ['claude-haiku-5.5']);
    assert.match(rate.Condition, /below USD 0\.10 per 1M tokens on every row/);
    const listed = cursorPage.replace(
      /The Grok Build Token Rate also does not apply[^\n]*/,
      'These models are excluded:',
    );
    assert.throws(() => parseCursor(listed), /Grok Build Token Rate exemption not found/);
  });

  test('prices a model at zero only where the page prints the word free', () => {
    const FREE = '* Muse Ember 1.1 (Meta): input free, cache write -, cache read free, output free';
    const listed = (line) => cursorPage.replace('### Older models', `${line}\n\n### Older models`);
    const read = (text) => cursorParser.parse({ 'cursor-pricing': handWritten(text) }, factoryFor(cursorParser.META));
    const { rows, omissions } = read(listed(FREE));
    const ember = rows.filter(({ ModelId }) => ModelId === 'muse-ember-1.1');
    assert.deepEqual(
      ember.map(({ TokenClass, ListUnitPrice, Note }) => [TokenClass, ListUnitPrice, Note]),
      ['input_uncached', 'cache_read', 'output'].map((name) => [name, '0', 'The page prints this price as "free".']),
    );
    assert.deepEqual(omissions, read(cursorPage).omissions);
    const half = read(listed(FREE.replace('output free', 'output $1/M'))).rows;
    assert.equal(handRow(half, 'cursor:muse-ember-1.1:global:standard:all:output').ListUnitPrice, '1');
    for (const odd of ['output ', 'output 0', 'output $0', 'output Free*'])
      assert.throws(() => read(listed(FREE.replace('output free', odd))), /unread price line "\* Muse Ember 1\.1/);
    assert.throws(() => read(`${cursorPage}\n### New list\n\n${FREE}\n`), /under the unknown heading "New list"/);
  });

  test('carries a 500k or 1M variant as a model of its own name', () => {
    const rows = parseCursor(cursorPage);
    const plain = handRow(rows, 'cursor:grok-4.7:global:standard:all:input_uncached');
    assert.equal(plain.ListUnitPrice, '2');
    assert.equal(plain.ModelPublisher, 'SpaceXSI');
    assert.equal(handRow(rows, 'cursor:grok-4.7-500k:global:standard:all:input_uncached').ListUnitPrice, '4');
    assert.equal(handRow(rows, 'cursor:grok-4.7:global:fast:all:output').ListUnitPrice, '12');
    assert.equal(handRow(rows, 'cursor:claude-4-sonnet-1m:global:standard:all:output').ListUnitPrice, '22.5');
    assert.equal(handRow(rows, 'cursor:claude-opus-4.7:global:fast:all:cache_write_unspecified').ListUnitPrice, '37.5');
    assert.equal(handRow(rows, 'cursor:composer-mini:global:standard:all:cache_write_unspecified'), undefined);
    assert.ok(
      !rows.some(
        ({ ContextTierMinInputTokens, ContextTierMaxInputTokens }) =>
          ContextTierMinInputTokens ?? ContextTierMaxInputTokens,
      ),
    );
  });

  // The sheet a page read before it named the variants as models and the eligible models elsewhere.
  const cursorEarlier = () => {
    const factory = factoryFor(cursorParser.META);
    const source = handWritten('');
    const price = (fields) =>
      factory.price(source, { ModelIdBasis: 'display_name_slug', ModelPublisher: 'Cursor', ...fields });
    const grok = (range, prices) =>
      ['input_uncached', 'cache_read', 'output'].map((TokenClass, at) =>
        price({ ModelId: 'grok-4.7', ModelName: 'Grok 4.7', ...range, TokenClass, ListUnitPrice: prices[at] }),
      );
    return {
      rows: [
        ...grok({ ContextTierMaxInputTokens: 256000 }, ['2', '0.5', '6']),
        ...grok({ ContextTierMinInputTokens: 256000, ContextTierMaxInputTokens: 500000 }, ['4', '1', '12']),
        factory.multiplier(source, {
          key: 'data-residency-us',
          ModifierKind: 'data_residency',
          RegionId: 'us',
          Multiplier: '1.1',
          AppliesToModels: ['claude-opus-5.5', 'gpt-5.4-nano'],
        }),
        factory.additiveRate(source, {
          key: 'cursor-token-rate',
          RateName: 'Cursor Token Rate',
          ListUnitPrice: '0.25',
          ExcludedModels: ['claude-haiku-5.5', 'gpt-5.4-nano'],
        }),
      ],
    };
  };
  const parseCursorAfter = (text, earlier) =>
    cursorParser.parse({ 'cursor-pricing': handWritten(text) }, factoryFor(cursorParser.META), earlier).rows;

  test('keeps the input-length rows the earlier sheet read while the page prints the same prices', () => {
    const earlier = cursorEarlier();
    const rows = parseCursorAfter(cursorPage, earlier);
    for (const row of earlier.rows.filter(({ ModelId }) => ModelId === 'grok-4.7'))
      assert.deepEqual(handRow(rows, row.SkuPriceId), row);
    assert.equal(handRow(rows, 'cursor:grok-4.7:global:standard:all:input_uncached'), undefined);
    assert.equal(handRow(rows, 'cursor:grok-4.7-500k:global:standard:all:input_uncached').ListUnitPrice, '4');
    assert.equal(handRow(rows, 'cursor:grok-4.7:global:fast:all:input_uncached').ListUnitPrice, '4');
    const moved = cursorPage.replace('Grok 4.7 500k (SpaceXSI): input $4/M', 'Grok 4.7 500k (SpaceXSI): input $5/M');
    assert.throws(
      () => parseCursorAfter(moved, earlier),
      /over-256000-to-500000:input_uncached has a new price and the page states no input length where it applies/,
    );
  });

  test('keeps the residency multiplier and the exemption of a model the page no longer lists', () => {
    const earlier = cursorEarlier();
    const rows = parseCursorAfter(cursorPage, earlier);
    const residency = earlier.rows.find(({ SkuPriceId }) => SkuPriceId === 'cursor:multiplier:data-residency-us');
    assert.deepEqual(handRow(rows, 'cursor:multiplier:data-residency-us'), residency);
    assert.deepEqual(handRow(rows, 'cursor:additive:cursor-token-rate').ExcludedModels, [
      'claude-haiku-5.5',
      'gpt-5.4-nano',
    ]);
    assert.equal(handRow(parseCursor(cursorPage), 'cursor:multiplier:data-residency-us'), undefined);
    residency.Multiplier = '1.2';
    assert.throws(() => parseCursorAfter(cursorPage, earlier), /states a 10% uplift and the earlier sheet 1\.2 times/);
  });

  test('refuses a Cursor price line it cannot read or finds under an unknown heading', () => {
    const reworded = cursorPage.replace('output $25/M', 'output $25/M, promotional through November 30, 2026');
    assert.throws(() => parseCursor(reworded), /unread price line "\* Claude Opus 5\.5 \(Anthropic\)/);
    const moved = cursorPage.replace('### Older models', '### Preview models');
    assert.throws(() => parseCursor(moved), /a price line under the unknown heading "Preview models"/);
    const gone = cursorPage.replace('### Model pricing', '### Third-party model pricing');
    assert.throws(() => parseCursor(gone), /a price line under the unknown heading "Third-party model pricing"/);
    const unlisted = cursorPage.replace(/### Model pricing[\s\S]*?### Older models/, '### Older models');
    assert.throws(() => parseCursor(unlisted), /no "Model pricing" list on the page/);
  });

  test('reads the Specialized models table by its Category column', () => {
    const specialized = [
      '| <a id="cyber-models"></a>Cyber — Trusted Access: [Daybreak](https://example.com/) | gpt-6-cyber (short context) | $20.00 | $100.00 | $2.00 | $25.00 | $50.00 |',
      '| Cyber — Trusted Access: [Daybreak](https://example.com/) | gpt-6-cyber (long context) | $40.00 | $150.00 | $4.00 | - | - |',
      '| Codex | gpt-5.3-codex | $1.75 | $14.00 | $0.175 | - | - |',
    ];
    const rows = parseOpenai(openaiPage({ specialized }));
    const short = handRow(rows, 'openai:gpt-6-cyber:global:standard:to-272000:input_uncached');
    assert.equal(short.ListUnitPrice, '20.00');
    assert.equal(short.ModelStatus, 'limited');
    assert.equal(handRow(rows, 'openai:gpt-6-cyber:global:standard:over-272000:output').ListUnitPrice, '150.00');
    assert.equal(handRow(rows, 'openai:gpt-6-cyber:global:standard:to-272000:cache_write_12h').ListUnitPrice, '50.00');
    assert.equal(handRow(rows, 'openai:gpt-6-cyber:global:standard:over-272000:cache_write_30m'), undefined);
    assert.equal(handRow(rows, 'openai:gpt-5.3-codex:global:standard:all:cache_read').ModelStatus, 'unstated');
    assert.equal(handRow(rows, 'openai:gpt-6-astra-law:global:standard:all:output').ListUnitPrice, '50.00');
    assert.ok(!rows.some(({ ModelId }) => ['text-embedding-3-small', 'omni-moderation-latest'].includes(ModelId)));
    const unknown = ['| Agents | gpt-agent | $1.00 | $2.00 | - | - | - |'];
    assert.throws(() => parseOpenai(openaiPage({ specialized: unknown })), /unknown category "Agents"/);
    const range = ['| Codex | gpt-5.3-codex (medium context) | $1.75 | $14.00 | - | - | - |'];
    assert.throws(
      () => parseOpenai(openaiPage({ specialized: range })),
      /model gpt-5\.3-codex \(medium context\) not found/,
    );
  });

  test('reads the Images, GPT-Live and GPT-Realtime sections without pricing their tables', () => {
    const section = (heading, row) => [
      heading,
      '',
      '### Grouped Pricing Table data',
      '',
      row,
      '| --- | --- |',
      '| gpt-x | $1.00 |',
      '',
    ];
    const beforeTools = [
      ...section('Images', '| Model | Input |'),
      ...section('GPT-Live', '| Model | Price per minute |'),
      ...section('GPT-Realtime', '| Model | Input |'),
    ];
    const rows = parseOpenai(openaiPage({ beforeTools }));
    assert.ok(!rows.some(({ ModelId }) => ModelId === 'gpt-x'));
    const renamed = beforeTools.map((line) => (line === 'GPT-Live' ? 'GPT-Live sessions' : line));
    assert.throws(() => parseOpenai(openaiPage({ beforeTools: renamed })), /unknown heading "GPT-Live sessions"/);
  });

  test('reads the renamed web search tool rows', () => {
    const rows = parseOpenai(openaiPage());
    assert.equal(handRow(rows, 'openai:fee:web-search').ListUnitPrice, '10.00');
    assert.equal(handRow(rows, 'openai:fee:web-search-preview-non-reasoning').ListUnitPrice, '25.00');
    const older = [
      '| Web search | Web search (all models) | $10.00 / 1k calls + Search content tokens billed at model rates. |',
      '| Web search | Web search preview (non-reasoning models) | $25.00 / 1k calls + Search content tokens are free. |',
    ];
    assert.throws(() => parseOpenai(openaiPage({ webSearch: older })), /Web search \(incl\. images\) not found/);
  });

  test('reads the cache hit multipliers from the per-model table', () => {
    const rows = parseAnthropic(anthropicPage());
    const fable = handRow(rows, 'anthropic:multiplier:prompt-cache-read-claude-fable-5-2');
    assert.equal(fable.Multiplier, '0.025');
    assert.deepEqual(fable.AppliesToModels, ['claude-fable-5-2', 'claude-mythos-5-2']);
    assert.deepEqual(handRow(rows, 'anthropic:multiplier:prompt-cache-read-claude-opus-5-5').AppliesToModels, [
      'claude-opus-5-5',
    ]);
    assert.equal(handRow(rows, 'anthropic:multiplier:prompt-cache-read-claude-sonnet-5-5').Multiplier, '0.05');
    assert.equal(handRow(rows, 'anthropic:multiplier:prompt-cache-read').Multiplier, '0.1');
    const listed = parseAnthropic(
      anthropicPage({
        cacheHits: ['| Claude Opus 5.5, Claude Sonnet 5.5, and Claude Fable 5.2 | 0.05x | $0.20 USD |'],
      }),
    );
    assert.deepEqual(handRow(listed, 'anthropic:multiplier:prompt-cache-read-claude-opus-5-5').AppliesToModels, [
      'claude-opus-5-5',
      'claude-sonnet-5-5',
      'claude-fable-5-2',
    ]);
    const others = anthropicPage().replace('| All other models | 0.1x |', '| All other models | 0.2x |');
    assert.throws(() => parseAnthropic(others), /gives other models 0\.2x, the cache read row 0\.1x/);
    const cellOnly = anthropicPage({ cacheHits: null });
    assert.throws(() => parseAnthropic(cellOnly), /no table with column "Cache hit multiplier"/);
  });

  test('reads a cache read row that states a range, and holds both of its ends to the per-model table', () => {
    const cell = '| Cache read (hit) | 0.1x base input price on most models |';
    const ranged = (range) => {
      assert.ok(anthropicPage().includes(cell));
      return anthropicPage().replace(cell, `| Cache read (hit) | ${range} base input price |`);
    };
    const rows = parseAnthropic(ranged('0.025x to 0.1x'));
    assert.equal(handRow(rows, 'anthropic:multiplier:prompt-cache-read').Multiplier, '0.1');
    assert.equal(handRow(rows, 'anthropic:multiplier:prompt-cache-read-claude-fable-5-2').Multiplier, '0.025');
    assert.throws(() => parseAnthropic(ranged('0.025x to 0.2x')), /gives other models 0\.1x, the cache read row 0\.2x/);
    assert.throws(
      () => parseAnthropic(ranged('0.01x to 0.1x')),
      /the cache read row starts at 0\.01x, the cache hit table at 0\.025x/,
    );
  });

  test('reads either sentence the thinking page bills reasoning under, and no page without one', () => {
    const now = '* **Cost:** You pay for all thinking as output tokens, whether or not you see it.';
    assert.deepEqual(parseAnthropic(anthropicPage(), undefined, now), parseAnthropic(anthropicPage()));
    assert.throws(() => parseAnthropic(anthropicPage(), undefined, 'Thinking is free.'), /thinking billing not found/);
  });

  test('a model whose own cache hit multiplier left the page stops the build', () => {
    const factory = factoryFor(anthropicParser.META);
    const previous = {
      CatalogVersion: '0.3.0',
      rows: [
        factory.multiplier(handWritten(''), {
          key: 'prompt-cache-read-claude-sonnet-5-5',
          ModifierKind: 'prompt_cache',
          Multiplier: '0.05',
          AppliesToModels: ['claude-sonnet-5-5'],
          AppliesToTokenClasses: ['cache_read'],
        }),
      ],
    };
    const withoutSonnet = ['| Claude Fable 5.2 and Claude Mythos 5.2 | 0.025x | $0.20 USD |'];
    assert.throws(
      () => parseAnthropic(anthropicPage({ cacheHits: withoutSonnet }), previous),
      /claude-sonnet-5-5 had its own cache read multiplier in 0\.3\.0 and the page names none/,
    );
    assert.ok(parseAnthropic(anthropicPage(), previous).length > 0);
    const gone = anthropicPage({ cacheHits: withoutSonnet }).replace(/^\| Claude Sonnet 5\.5 .*\n/gm, '');
    assert.equal(
      handRow(parseAnthropic(gone, previous), 'anthropic:multiplier:prompt-cache-read-claude-sonnet-5-5'),
      undefined,
    );
  });

  test('a model of limited availability is limited on its fast mode rows too', () => {
    const rows = parseAnthropic(anthropicPage());
    assert.equal(handRow(rows, 'anthropic:claude-mythos-5-2:global:fast:all:output').ModelStatus, 'limited');
    assert.equal(handRow(rows, 'anthropic:claude-mythos-5-2:global:standard:all:output').ModelStatus, 'limited');
    assert.equal(handRow(rows, 'anthropic:claude-fable-5-2:global:fast:all:output').ModelStatus, 'active');
  });

  test('reads the first sentence of a footnote that continues after its date', () => {
    const rows = parseCopilot(copilotPage());
    const promotion = handRow(rows, 'github-copilot:gemini-4-carbon:global:standard:all:output');
    assert.equal(promotion.ListUnitPrice, '10.00');
    assert.equal(promotion.EffectiveEnd, '2026-12-01');
    assert.equal(promotion.Note, 'Promotional price. The page states the price that follows it.');
    const next = handRow(rows, 'github-copilot:gemini-4-carbon:global:standard:all:output:from-2026-12-01');
    assert.equal(next.ListUnitPrice, '20.00');
    assert.equal(next.EffectiveStart, '2026-12-01');
    assert.equal(next.EffectiveEnd, null);
    assert.equal(
      handRow(rows, 'github-copilot:gemini-4-carbon:global:standard:all:cache_read:from-2026-12-01').ListUnitPrice,
      '0.20',
    );
    const argon = handRow(rows, 'github-copilot:gemini-4-argon:global:standard:all:input_uncached');
    assert.equal(argon.EffectiveEnd, '2026-12-01');
    assert.equal(argon.Note, 'Promotional price. The page states no price after it ends.');
    assert.equal(
      handRow(rows, 'github-copilot:gemini-4-argon:global:standard:all:input_uncached:from-2026-12-01'),
      undefined,
    );
    const reworded = copilotPage().replace('Starting December 1, 2026, pricing is', 'Later, pricing rises to');
    assert.throws(() => parseCopilot(reworded), /unread sentence after the date in footnote gemini-4-carbon-promo/);
    const gap = copilotPage().replace('Starting December 1, 2026', 'Starting December 2, 2026');
    assert.throws(() => parseCopilot(gap), /ends its promotion on 2026-12-01 and states a price from 2026-12-02/);
  });

  test('a price that ends with no later price is named with the day the fallback takes over', () => {
    const openai = { Provider: 'openai', rows: parseOpenai(openaiPage()) };
    const copilot = { Provider: 'github-copilot', rows: parseCopilot(copilotPage()) };
    assert.deepEqual(pricesEndingUnfollowed([openai, copilot]), [
      { provider: 'openai', model: 'gpt-5.6-sol', from: '2026-12-01' },
      { provider: 'github-copilot', model: 'gemini-4-argon', from: '2026-12-01' },
    ]);
    const google = { Provider: 'google', rows: parseGoogle(reroutePage()) };
    assert.deepEqual(pricesEndingUnfollowed([google]), []);
  });

  test('each price that ends is listed with the row that starts on its day', () => {
    const copilot = { Provider: 'github-copilot', rows: parseCopilot(copilotPage()) };
    const endings = priceEndings([copilot]).map(({ row, followers }) => [
      row.SkuPriceId,
      followers.map(({ SkuPriceId }) => SkuPriceId),
    ]);
    assert.deepEqual(endings, [
      ['github-copilot:gemini-4-argon:global:standard:all:input_uncached', []],
      ['github-copilot:gemini-4-argon:global:standard:all:cache_read', []],
      ['github-copilot:gemini-4-argon:global:standard:all:output', []],
      [
        'github-copilot:gemini-4-carbon:global:standard:all:input_uncached',
        ['github-copilot:gemini-4-carbon:global:standard:all:input_uncached:from-2026-12-01'],
      ],
      [
        'github-copilot:gemini-4-carbon:global:standard:all:cache_read',
        ['github-copilot:gemini-4-carbon:global:standard:all:cache_read:from-2026-12-01'],
      ],
      [
        'github-copilot:gemini-4-carbon:global:standard:all:output',
        ['github-copilot:gemini-4-carbon:global:standard:all:output:from-2026-12-01'],
      ],
    ]);
    assert.deepEqual(modelsEndingWhole([copilot]), [
      { provider: 'github-copilot', model: 'gemini-4-argon', from: '2026-12-01' },
    ]);
    const factory = factoryFor(openaiParser.META);
    const rate = (fields) =>
      factory.price(handWritten(''), { ModelId: 'gpt-x', TokenClass: 'output', ListUnitPrice: '10.00', ...fields });
    const short = { ContextTierMaxInputTokens: 272000 };
    const long = { ContextTierMinInputTokens: 272000 };
    const ends = rate({ ...short, EffectiveEnd: '2026-12-01' });
    const follows = rate({ ...short, EffectiveStart: '2026-12-01' });
    const longFrom = rate({ ...long, EffectiveStart: '2026-12-01' });
    const later = rate({ ...short, EffectiveStart: '2027-01-01' });
    const [entry] = priceEndings([{ Provider: 'openai', rows: [ends, follows, longFrom, later] }]);
    assert.deepEqual(entry.followers, [follows]);
    const [alone] = priceEndings([{ Provider: 'openai', rows: [ends, longFrom, later] }]);
    assert.deepEqual(alone.followers, []);
  });

  test('a price that ends by the sheet date is carried as the earlier sheet read it, before the price that follows', () => {
    const pagesOf = (text) => ({
      'openai-pricing': handWritten(text),
      'openai-reasoning': handWritten('Reasoning tokens are billed as [output tokens](/docs/pricing).'),
    });
    const earlier = buildEachSheet(pagesOf(openaiPage()), { previous: [], sheetDate: '2026-11-21' }).sheets;
    const listed = openaiPage({ solPromotion: null }).replace(
      '| gpt-5.6-sol | $4.00 | $8.00 | $20.00 |',
      '| gpt-5.6-sol | $5.00 | $8.00 | $30.00 |',
    );
    const { sheets: built, ended } = buildEachSheet(pagesOf(listed), { previous: earlier, sheetDate: '2026-12-01' });
    const rows = built[0].rows;
    const id = 'openai:gpt-5.6-sol:global:standard:to-272000:output';
    const promotion = handRow(rows, id);
    assert.deepEqual(promotion, handRow(earlier[0].rows, id));
    assert.equal(promotion.EffectiveStart, '2026-11-21');
    assert.equal(promotion.EffectiveEnd, '2026-12-01');
    const list = handRow(rows, `${id}:from-2026-12-01`);
    assert.equal(list.ListUnitPrice, '30.00');
    assert.equal(list.EffectiveStart, '2026-12-01');
    assert.ok(rows.indexOf(promotion) < rows.indexOf(list));
    assert.deepEqual(overlapProblems(built[0]), []);
    assert.deepEqual(ended, []);
    const fresh = buildEachSheet(pagesOf(openaiPage()), { previous: [], sheetDate: '2026-12-01' });
    assert.ok(!fresh.sheets[0].rows.some(({ ModelId }) => ModelId === 'gpt-5.6-sol'));
    assert.equal(fresh.ended.length, 6);
  });

  describe('a dated price read again on a later day', () => {
    const SOL_OUTPUT = 'openai:gpt-5.6-sol:global:standard:to-272000:output';
    const ROUTED_OUTPUT = 'google:gemini-2.5-pro:global:standard:all:output';
    const ROUTED_INPUT = 'google:gemini-2.5-pro:global:standard:all:input_uncached';
    const ASTRA_INPUT = 'openai:gpt-6-astra:global:standard:to-272000:input_uncached';
    const CHANGED_NOTE = 'The page read 2026-12-02 states another price. The page gives no day for the change.';
    const listPage = (output = '$30.00') =>
      openaiPage({ solPromotion: null }).replace(
        '| gpt-5.6-sol | $4.00 | $8.00 | $20.00 |',
        `| gpt-5.6-sol | $5.00 | $8.00 | ${output} |`,
      );
    const readOn = (day, texts, sha256 = '0'.repeat(64)) =>
      Object.fromEntries(
        Object.entries(texts).map(([id, text]) => [
          id,
          { ...handWritten(text), retrievedAt: `${day}T12:00:00Z`, sha256 },
        ]),
      );
    const openaiOn = (day, text, sha256) =>
      readOn(
        day,
        {
          'openai-pricing': text,
          'openai-reasoning': 'Reasoning tokens are billed as [output tokens](/docs/pricing).',
        },
        sha256,
      );
    const googleOn = (day, text) => readOn(day, { 'google-pricing': text });
    const buildOn = (pages, day, previous) => buildEachSheet(pages, { previous, sheetDate: day }).sheets;
    // The promotion read on 2026-11-21, then the list price that follows it read on 2026-12-01.
    const solListed = () => {
      const promotion = buildOn(openaiOn('2026-11-21', openaiPage()), '2026-11-21', []);
      return buildOn(openaiOn('2026-12-01', listPage()), '2026-12-01', promotion);
    };
    // Gemini 2.5 Pro read before its reroute on 2026-11-21, then on the reroute date.
    const routed = (page = reroutePage()) => {
      const before = buildOn(googleOn('2026-11-21', page), '2026-11-21', []);
      return buildOn(googleOn('2026-12-01', page), '2026-12-01', before);
    };
    const rowsDiffering = (before, after) => {
      const { added, removed, changed, leftThePage } = releaseDiff(before, after);
      return [...added, ...removed, ...changed, ...leftThePage];
    };
    const unitPricesOf = (sheets, model) =>
      sheets[0].rows.filter(({ RowType, ModelId }) => RowType === 'unit_price' && ModelId === model);

    test('a build one day after a dated price, from the same pages, changes no row', () => {
      const listed = solListed();
      const nextDay = buildOn(openaiOn('2026-12-02', listPage()), '2026-12-02', listed);
      assert.deepEqual(rowsDiffering(listed, nextDay), []);
      const list = handRow(nextDay[0].rows, `${SOL_OUTPUT}:from-2026-12-01`);
      assert.deepEqual([list.ListUnitPrice, list.EffectiveStart, list.EffectiveEnd], ['30.00', '2026-12-01', null]);
      assert.equal(list.RetrievalDate, '2026-12-02');
      assert.ok(!nextDay[0].rows.some(({ SkuPriceId }) => SkuPriceId.endsWith(':from-2026-12-02')));

      const onRoute = routed();
      const afterRoute = buildOn(googleOn('2026-12-02', reroutePage()), '2026-12-02', onRoute);
      assert.deepEqual(rowsDiffering(onRoute, afterRoute), []);
      const step = handRow(afterRoute[0].rows, `${ROUTED_OUTPUT}:from-2026-12-01`);
      assert.deepEqual(
        [step.ListUnitPrice, step.EffectiveStart, step.EffectiveEnd],
        ['3.75', '2026-12-01', '2027-01-01'],
      );
      assert.equal(handRow(afterRoute[0].rows, ROUTED_OUTPUT), undefined);
    });

    test('a build thirty days after a dated price, from the same pages, changes no row', () => {
      const listed = solListed();
      const later = buildOn(openaiOn('2026-12-31', listPage()), '2026-12-31', listed);
      assert.deepEqual(rowsDiffering(listed, later), []);
      assert.equal(handRow(later[0].rows, `${SOL_OUTPUT}:from-2026-12-01`).EffectiveStart, '2026-12-01');

      const onRoute = routed();
      const afterRoute = buildOn(googleOn('2026-12-31', reroutePage()), '2026-12-31', onRoute);
      assert.deepEqual(rowsDiffering(onRoute, afterRoute), []);
    });

    test('a changed price ends the dated price on the sheet date and starts one dated that day', () => {
      const listed = solListed();
      const changed = buildOn(openaiOn('2026-12-02', listPage('$36.00')), '2026-12-02', listed);
      const rows = changed[0].rows;
      const ending = handRow(rows, `${SOL_OUTPUT}:from-2026-12-01`);
      assert.deepEqual(
        [ending.ListUnitPrice, ending.EffectiveStart, ending.EffectiveEnd, ending.Note],
        ['30.00', '2026-12-01', '2026-12-02', CHANGED_NOTE],
      );
      const next = handRow(rows, `${SOL_OUTPUT}:from-2026-12-02`);
      assert.deepEqual([next.ListUnitPrice, next.EffectiveStart, next.EffectiveEnd], ['36.00', '2026-12-02', null]);
      assert.ok(rows.indexOf(ending) < rows.indexOf(next));
      const input = handRow(rows, 'openai:gpt-5.6-sol:global:standard:to-272000:input_uncached:from-2026-12-01');
      assert.deepEqual([input.ListUnitPrice, input.EffectiveEnd], ['5.00', null]);
      assert.deepEqual(overlapProblems(changed[0]), []);

      const onRoute = routed();
      const raised = reroutePage().replace('$0.75 through December 31, 2026.', '$0.80 through December 31, 2026.');
      const afterRaise = buildOn(googleOn('2026-12-02', raised), '2026-12-02', onRoute)[0].rows;
      const routedEnding = handRow(afterRaise, `${ROUTED_INPUT}:from-2026-12-01`);
      assert.deepEqual([routedEnding.ListUnitPrice, routedEnding.EffectiveEnd], ['0.75', '2026-12-02']);
      const routedNext = handRow(afterRaise, `${ROUTED_INPUT}:from-2026-12-02`);
      assert.deepEqual(
        [routedNext.ListUnitPrice, routedNext.EffectiveStart, routedNext.EffectiveEnd],
        ['0.80', '2026-12-02', '2027-01-01'],
      );
      assert.equal(handRow(afterRaise, ROUTED_INPUT), undefined);
      assert.deepEqual(overlapProblems({ rows: afterRaise }), []);
    });

    // GPT-6 Astra's short-context input, undated on the page, read at 10.00 on 2026-12-01 and at 12.00 on 2026-12-02.
    const ASTRA_LATER_SHA = '1'.repeat(64);
    const astraChanged = () => {
      const listed = solListed();
      const raised = listPage().replace('| gpt-6-astra | $10.00 |', '| gpt-6-astra | $12.00 |');
      return { listed, changed: buildOn(openaiOn('2026-12-02', raised, ASTRA_LATER_SHA), '2026-12-02', listed) };
    };

    test('a changed undated price ends the open row on the sheet date and starts one dated that day', () => {
      const { listed, changed } = astraChanged();
      assert.deepEqual(
        [handRow(listed[0].rows, ASTRA_INPUT).ListUnitPrice, handRow(listed[0].rows, ASTRA_INPUT).EffectiveEnd],
        ['10.00', null],
      );
      const rows = changed[0].rows;
      const ending = handRow(rows, ASTRA_INPUT);
      assert.deepEqual(
        [ending.ListUnitPrice, ending.EffectiveStart, ending.EffectiveEnd, ending.Note],
        ['10.00', '2026-12-01', '2026-12-02', CHANGED_NOTE],
      );
      const next = handRow(rows, `${ASTRA_INPUT}:from-2026-12-02`);
      assert.deepEqual([next.ListUnitPrice, next.EffectiveStart, next.EffectiveEnd], ['12.00', '2026-12-02', null]);
      assert.ok(rows.indexOf(ending) < rows.indexOf(next));
      assert.equal(rows.filter(({ SkuPriceId }) => SkuPriceId.startsWith(ASTRA_INPUT)).length, 2);
      const output = handRow(rows, 'openai:gpt-6-astra:global:standard:to-272000:output');
      assert.deepEqual([output.ListUnitPrice, output.EffectiveEnd], ['50.00', null]);
      assert.deepEqual(overlapProblems(changed[0]), []);
    });

    test("a price ended by a change keeps the earlier sheet's source fields", () => {
      const { listed, changed } = astraChanged();
      const { EffectiveEnd, Note, ...ending } = handRow(changed[0].rows, ASTRA_INPUT);
      const { EffectiveEnd: open, ...earlier } = handRow(listed[0].rows, ASTRA_INPUT);
      assert.deepEqual([EffectiveEnd, open, Note], ['2026-12-02', null, CHANGED_NOTE]);
      assert.deepEqual(ending, earlier);
      assert.deepEqual([ending.RetrievalDate, ending.SourceSha256], ['2026-12-01', '0'.repeat(64)]);
      const next = handRow(changed[0].rows, `${ASTRA_INPUT}:from-2026-12-02`);
      assert.deepEqual([next.RetrievalDate, next.SourceSha256], ['2026-12-02', ASTRA_LATER_SHA]);
    });

    test('a request of the day before the sheet date finds the old price and one of the sheet date the new', () => {
      const { changed } = astraChanged();
      const strict = (date) =>
        rateOn(changed[0].rows, { model: 'gpt-6-astra', tokenClass: 'input_uncached', date }).ListUnitPrice;
      const costroid = (day) =>
        costroidRate(changed[0], { model: 'gpt-6-astra', tokenClass: 'input_uncached', day }).ListUnitPrice;
      for (const read of [strict, costroid]) {
        assert.equal(read('2026-12-01'), '10.00');
        assert.equal(read('2026-12-02'), '12.00');
        assert.equal(read('2027-06-01'), '12.00');
      }
      assert.equal(costroid('2026-11-25'), '10.00');
    });

    // The same change read for a release on 2026-12-06, where a daily reading first recorded the page's bytes on
    // 2026-12-03.
    const raised = listPage().replace('| gpt-6-astra | $10.00 |', '| gpt-6-astra | $12.00 |');
    const astraFirstRead = (firstSeen) => {
      const listed = solListed();
      const pages = openaiOn('2026-12-06', raised, ASTRA_LATER_SHA);
      if (firstSeen) pages['openai-pricing'].firstSeen = { run: 1, sha256: ASTRA_LATER_SHA, ...firstSeen };
      return { listed, pages, built: buildEachSheet(pages, { previous: listed, sheetDate: '2026-12-06' }) };
    };

    test('a changed price with a first-read day ends the old row and starts the new one on that day', () => {
      const { built } = astraFirstRead({ day: '2026-12-03' });
      const [sheet] = built.sheets;
      assert.equal(sheet.SheetDate, '2026-12-06');
      const ending = handRow(sheet.rows, ASTRA_INPUT);
      assert.deepEqual(
        [ending.ListUnitPrice, ending.EffectiveEnd, ending.Note],
        ['10.00', '2026-12-03', 'The page read 2026-12-03 states another price. The page gives no day for the change.'],
      );
      const next = handRow(sheet.rows, `${ASTRA_INPUT}:from-2026-12-03`);
      assert.deepEqual(
        [next.ListUnitPrice, next.EffectiveStart, next.EffectiveEnd, next.RetrievalDate],
        ['12.00', '2026-12-03', null, '2026-12-06'],
      );
      assert.equal(handRow(sheet.rows, `${ASTRA_INPUT}:from-2026-12-06`), undefined);
      assert.deepEqual(overlapProblems(sheet), []);
      const nextDay = buildOn(openaiOn('2026-12-07', raised, ASTRA_LATER_SHA), '2026-12-07', built.sheets);
      assert.deepEqual(rowsDiffering(built.sheets, nextDay), []);
    });

    test('without a first-read day a changed price takes the sheet date', () => {
      const [sheet] = astraFirstRead().built.sheets;
      assert.equal(handRow(sheet.rows, ASTRA_INPUT).EffectiveEnd, '2026-12-06');
      assert.equal(handRow(sheet.rows, `${ASTRA_INPUT}:from-2026-12-06`).EffectiveStart, '2026-12-06');
      assert.equal(handRow(sheet.rows, `${ASTRA_INPUT}:from-2026-12-03`), undefined);
    });

    const openaiFailure = ({ failures }) => failures.find(({ provider }) => provider === 'openai').message;

    test("a first-read day before the earlier sheet's date or after this sheet's is refused", () => {
      for (const day of ['2026-11-30', '2026-12-01', '2026-12-07']) {
        const { built } = astraFirstRead({ day });
        assert.deepEqual(built.sheets, []);
        assert.match(
          openaiFailure(built),
          new RegExp(
            `first read ${day}, which is not after the earlier sheet date 2026-12-01 and on or before 2026-12-06`,
          ),
        );
      }
      const { built } = astraFirstRead({ day: '2026-12-03', sha256: '2'.repeat(64) });
      assert.match(openaiFailure(built), /first read with digest 2{64}, not 1{64}/);
      assert.equal(astraFirstRead({ day: '2026-12-06' }).built.sheets.length, 1);
    });

    test('a request of 2026-12-02 finds the old price, and one of 2026-12-03 and of 2026-12-06 the new', () => {
      const [sheet] = astraFirstRead({ day: '2026-12-03' }).built.sheets;
      const strict = (date) =>
        rateOn(sheet.rows, { model: 'gpt-6-astra', tokenClass: 'input_uncached', date }).ListUnitPrice;
      const costroid = (day) =>
        costroidRate(sheet, { model: 'gpt-6-astra', tokenClass: 'input_uncached', day }).ListUnitPrice;
      for (const read of [strict, costroid]) {
        assert.equal(read('2026-12-02'), '10.00');
        assert.equal(read('2026-12-03'), '12.00');
        assert.equal(read('2026-12-06'), '12.00');
      }
    });

    test('a dated price whose model left the page is kept as the earlier sheet read it', () => {
      const listed = solListed();
      const gone = listPage().replace(/^\| gpt-5\.6-sol \|.*\n/m, '');
      const nextDay = buildOn(openaiOn('2026-12-02', gone), '2026-12-02', listed);
      const kept = unitPricesOf(nextDay, 'gpt-5.6-sol');
      assert.equal(kept.length, 12);
      assert.deepEqual(kept, unitPricesOf(listed, 'gpt-5.6-sol'));
      assert.equal(handRow(kept, `${SOL_OUTPUT}:from-2026-12-01`).RetrievalDate, '2026-12-01');

      const onRoute = routed();
      const withoutPro = reroutePage().split('## Gemini 2.5 Pro')[0];
      const afterRoute = buildOn(googleOn('2026-12-02', withoutPro), '2026-12-02', onRoute);
      assert.deepEqual(unitPricesOf(afterRoute, 'gemini-2.5-pro'), unitPricesOf(onRoute, 'gemini-2.5-pro'));
      assert.equal(handRow(afterRoute[0].rows, `${ROUTED_OUTPUT}:from-2026-12-01`).ListUnitPrice, '3.75');
    });

    test('a model the page no longer lists keeps its place in the reasoning row the earlier sheet read', () => {
      const THINKING = 'Output price (including thinking tokens)';
      const flash = (version, outputLabel = THINKING) =>
        [
          `## Gemini ${version} Flash {#gemini-${version}-flash}`,
          '',
          `*[\`gemini-${version}-flash\`](/docs/models/gemini-${version}-flash)*`,
          '',
          ...tier('Standard', ['$0.50'], ['$3.00']).map((line) => line.replace(THINKING, outputLabel)),
          '',
          '',
        ].join('\n');
      const [head] = reroutePage().split('## Gemini 2.5 Pro');
      const earlier = `${reroutePage()}${flash('3.6')}${flash('3.5')}`;
      const onRoute = routed(earlier);
      const reasoning = (sheets) => handRow(sheets[0].rows, 'google:reasoning:thinking-tokens').AppliesToModels;
      assert.deepEqual(reasoning(onRoute), [
        'gemini-3.8-flash',
        'gemini-2.5-pro',
        'gemini-3.6-flash',
        'gemini-3.5-flash',
      ]);
      const later = `${head}${flash('3.6')}${flash('3.5', 'Output price')}`;
      const afterRoute = buildOn(googleOn('2026-12-02', later), '2026-12-02', onRoute);
      assert.deepEqual(reasoning(afterRoute), ['gemini-3.8-flash', 'gemini-2.5-pro', 'gemini-3.6-flash']);
      assert.ok(unitPricesOf(afterRoute, 'gemini-2.5-pro').length > 0);
      const unchanged = buildOn(googleOn('2026-12-02', earlier), '2026-12-02', onRoute);
      assert.deepEqual(reasoning(unchanged), reasoning(onRoute));
    });
  });

  test('a page no parser reads leaves the other sheets to build', () => {
    const pages = {
      'openai-pricing': handWritten(openaiPage()),
      'openai-reasoning': handWritten('Reasoning tokens are billed as [output tokens](/docs/pricing).'),
      'cursor-pricing': handWritten(cursorPage),
    };
    const { sheets: built, failures } = buildEachSheet(pages, { previous: [], sheetDate: SHEET_DATE });
    assert.deepEqual(
      built.map(({ Provider }) => Provider),
      ['openai', 'cursor'],
    );
    assert.deepEqual(
      failures.map(({ provider }) => provider),
      ['anthropic', 'google', 'github-copilot'],
    );
    assert.ok(failures.every(({ message }) => message.length > 0));
    assert.throws(() => buildSheets(pages, { previous: [], sheetDate: SHEET_DATE }));
  });
});

describe('the price rules of a release', () => {
  const newest = readRelease(CATALOG_VERSION);
  const tokenRows = (sheet) =>
    sheet.rows.filter((row) => row.RowType === 'unit_price' && row.PricingUnit === '1000000 Tokens');

  const cacheMultipliers = (sheet) =>
    sheet.rows.filter((row) => row.RowType === 'multiplier' && row.ModifierKind === 'prompt_cache');

  // Every price a lookup can reach, as Costroid looks one up: a listed unit price, or, where a fast tier
  // lists no price for a class, its global input price times the prompt cache multiplier for that class,
  // the one that names the model before the one that names none.
  function reachablePrices(sheet) {
    const listed = tokenRows(sheet).map(({ TokenClass, ListUnitPrice }) => ({ TokenClass, ListUnitPrice }));
    const composed = [];
    const fastInputs = tokenRows(sheet).filter(
      (row) => row.ServiceTier === 'fast' && row.RegionId === 'global' && row.TokenClass === 'input_uncached',
    );
    for (const input of fastInputs) {
      for (const TokenClass of new Set(cacheMultipliers(sheet).flatMap((row) => row.AppliesToTokenClasses))) {
        const lists = tokenRows(sheet).some(
          (row) =>
            row.ModelId === input.ModelId &&
            row.ServiceTier === 'fast' &&
            row.RegionId === 'global' &&
            row.TokenClass === TokenClass &&
            row.ContextTierMinInputTokens === input.ContextTierMinInputTokens &&
            row.ContextTierMaxInputTokens === input.ContextTierMaxInputTokens,
        );
        if (lists) continue;
        const forClass = cacheMultipliers(sheet).filter((row) => row.AppliesToTokenClasses.includes(TokenClass));
        const multiplier =
          forClass.find((row) => row.AppliesToModels.includes(input.ModelId)) ??
          forClass.find((row) => row.AppliesToModels.length === 0);
        if (multiplier)
          composed.push({ TokenClass, ListUnitPrice: multiplyDecimals(input.ListUnitPrice, multiplier.Multiplier) });
      }
    }
    return [...listed, ...composed];
  }

  // Computed from the rows each time, so a new model, tier, context range or multiplier can never leave it behind.
  function fallbackShortfalls(sheet) {
    const reachable = reachablePrices(sheet);
    const fallbacks = sheet.rows.filter(({ RowType }) => RowType === 'fallback');
    const missing = [...new Set(reachable.map(({ TokenClass }) => TokenClass))]
      .filter((tokenClass) => !fallbacks.some(({ TokenClass }) => TokenClass === tokenClass))
      .map((tokenClass) => `no fallback for ${tokenClass}`);
    const wrong = fallbacks.flatMap(({ SkuPriceId, TokenClass, ListUnitPrice }) => {
      const highest = maxDecimal(
        reachable.filter((price) => price.TokenClass === TokenClass).map((price) => price.ListUnitPrice),
      );
      return compareDecimals(ListUnitPrice, highest) === 0
        ? []
        : [`${SkuPriceId} is ${ListUnitPrice}, the highest ${TokenClass} price a lookup reaches is ${highest}`];
    });
    return [...missing, ...wrong];
  }
  const raised = (provider, change) => {
    const copy = structuredClone(newest.find(({ Provider }) => Provider === provider));
    change(copy.rows);
    return copy;
  };

  test('the fallback bounds every unit price of its sheet', () => {
    for (const candidate of [...newest, ...sheets]) {
      assert.deepEqual(fallbackProblems(candidate), [], `${candidate.CatalogVersion} ${candidate.Provider}`);
    }
    const lifted = raised('openai', (rows) => {
      const row = rows.find(({ SkuPriceId }) => SkuPriceId === 'openai:gpt-6-cyber:global:standard:to-272000:output');
      row.ListUnitPrice = '600.01';
    });
    assert.deepEqual(fallbackProblems(lifted), [
      'openai:gpt-6-cyber:global:standard:to-272000:output: 600.01 is above the output fallback 600.00',
    ]);
    const first = readRelease('0.1.0').find(({ Provider }) => Provider === 'openai');
    assert.ok(
      fallbackProblems(first).includes(
        'openai:gpt-5.5-pro:global:standard:over-272000:output: 270.00 is above the output fallback 180.00',
      ),
    );
  });

  test('every fallback equals the highest price a lookup can reach for its token class', () => {
    const ruled = releases().filter((release) => compareVersions(release, FIRST_COMPOSED_RELEASE) >= 0);
    const candidates = [...ruled.flatMap(readRelease), ...sheets];
    assert.ok(candidates.length >= ruled.length * 5);
    for (const candidate of candidates) {
      assert.deepEqual(fallbackShortfalls(candidate), [], `${candidate.CatalogVersion} ${candidate.Provider}`);
    }
    const factory = factoryFor(anthropicParser.META);
    const handRows = parseAnthropic(anthropicPage()).filter(({ RowType }) => RowType !== 'fallback');
    const handSheet = { rows: [...handRows, ...boundingFallback(factory, handRows)] };
    assert.deepEqual(fallbackShortfalls(handSheet), []);
    const write = handRow(handSheet.rows, 'anthropic:fallback:cache_write_1h');
    assert.equal(write.ListUnitPrice, '32');
    assert.match(
      write.FallbackBasis,
      /Set by anthropic:claude-fable-5-2:global:fast:all:input_uncached times anthropic:multiplier:prompt-cache-write-1h\.$/,
    );
  });

  test('release 0.4.0 prices two Anthropic cache writes below what a fast mode lookup composes', () => {
    const released = readRelease('0.4.0');
    assert.deepEqual(fallbackShortfalls(released.find(({ Provider }) => Provider === 'anthropic')), [
      'anthropic:fallback:cache_write_1h is 30, the highest cache_write_1h price a lookup reaches is 32',
      'anthropic:fallback:cache_write_5m is 18.75, the highest cache_write_5m price a lookup reaches is 20',
    ]);
    for (const sheet of released.filter(({ Provider }) => Provider !== 'anthropic')) {
      assert.deepEqual(fallbackShortfalls(sheet), [], sheet.Provider);
    }
  });

  test('no two unit_price rows overlap', () => {
    for (const candidate of [...newest, ...sheets]) {
      assert.deepEqual(overlapProblems(candidate), [], `${candidate.CatalogVersion} ${candidate.Provider}`);
    }
    const widened = raised('openai', (rows) => {
      const row = rows.find(({ SkuPriceId }) => SkuPriceId === 'openai:gpt-6-astra:global:standard:to-272000:output');
      rows.push({
        ...row,
        SkuPriceId: 'openai:gpt-6-astra:global:standard:to-300000:output',
        ContextTierMaxInputTokens: 300000,
      });
    });
    assert.deepEqual(overlapProblems(widened), [
      'openai:gpt-6-astra:global:standard:to-272000:output overlaps openai:gpt-6-astra:global:standard:to-300000:output',
      'openai:gpt-6-astra:global:standard:over-272000:output overlaps openai:gpt-6-astra:global:standard:to-300000:output',
    ]);
    const redated = raised('google', (rows) => {
      const row = rows.find(({ SkuPriceId }) => SkuPriceId === 'google:gemini-4-argon:global:standard:all:output');
      row.EffectiveEnd = '2026-12-02';
    });
    assert.deepEqual(overlapProblems(redated), [
      'google:gemini-4-argon:global:standard:all:output overlaps google:gemini-4-argon:global:standard:all:output:from-2026-12-01',
    ]);
    const cursor = readRelease('0.1.0').find(({ Provider }) => Provider === 'cursor');
    assert.ok(
      overlapProblems(cursor).includes(
        'cursor:grok-4.7:global:standard:all:input_uncached overlaps cursor:grok-4.7:global:standard:over-256000-to-500000:input_uncached',
      ),
    );
  });
});

describe('the build script', () => {
  const run = (...args) => spawnSync(process.execPath, [BUILD, ...args], { encoding: 'utf8' });
  const snapshot = (version) =>
    readdirSync(join(ROOT, 'sheets', version)).map((name) => readFileSync(join(ROOT, 'sheets', version, name), 'utf8'));

  test('refuses to write an existing release directory', () => {
    const before = snapshot(CATALOG_VERSION);
    const again = run('--version', CATALOG_VERSION);
    assert.equal(again.status, 1);
    assert.match(again.stderr, new RegExp(`sheets/${CATALOG_VERSION} exists\\. A published release never changes\\.`));
    assert.deepEqual(snapshot(CATALOG_VERSION), before);
    const older = run('--version', '0.1.1');
    assert.equal(older.status, 1);
    assert.match(older.stderr, /0\.1\.1 is not newer than the newest release/);
    assert.equal(existsSync(join(ROOT, 'sheets', '0.1.1')), false);
  });

  test('takes the release version from --version', () => {
    const missing = run();
    assert.equal(missing.status, 2);
    assert.match(missing.stderr, /not a release version: undefined/);
    assert.equal(run('--version', 'next').status, 2);
  });

  test('takes --only with --version alone, and only a provider it knows', () => {
    const unknown = run('--version', '9.9.9', '--only', 'anthropic,mistral');
    assert.equal(unknown.status, 2);
    assert.match(unknown.stderr, /--only takes anthropic, openai, google, github-copilot, cursor, not mistral/);
    assert.equal(existsSync(join(ROOT, 'sheets', '9.9.9')), false);
    const watch = run('--diff', '--only', 'anthropic');
    assert.equal(watch.status, 2);
    assert.match(watch.stderr, /--only goes with --version alone/);
  });
});

describe('the check for models with no price', () => {
  const listed = (litellm_provider, more = {}) => ({
    litellm_provider,
    mode: 'chat',
    input_cost_per_token: 4e-6,
    ...more,
  });
  // One model of each provider that release 0.4.6 prices, so every provider is on the map.
  const priced = {
    'claude-opus-5-5': listed('anthropic'),
    'gpt-6.2-astra': listed('openai'),
    'gemini/gemini-4-carbon': listed('gemini'),
  };
  const release = readRelease('0.4.6');
  const unpriced = (map, on = '2026-12-21') =>
    unpricedModels(release, { ...priced, ...map }, on).map(({ provider, model }) => `${provider} ${model}`);

  test('names a new text model of each provider, once', () => {
    assert.deepEqual(unpriced({}), []);
    assert.deepEqual(
      unpriced({
        'claude-opus-5-6': listed('anthropic'),
        'gpt-6.3-astra': listed('openai', { mode: 'responses' }),
        'gemini-helium': listed('gemini'),
        'gemini/gemini-helium': listed('gemini'),
      }),
      ['anthropic claude-opus-5-6', 'openai gpt-6.3-astra', 'google gemini-helium'],
    );
  });

  test('leaves out what the catalog does not price and what a person listed', () => {
    assert.deepEqual(
      unpriced({
        'gpt-6.2-astra-2026-11-20': listed('openai'),
        'ft:gpt-9': listed('openai'),
        'gpt-image-9': listed('openai', { mode: 'image_generation' }),
        'gemini/gemma-9': listed('gemini', { input_cost_per_token: 0 }),
        'gpt-3.5-turbo-16k': listed('openai', { deprecation_date: '2026-10-23' }),
        'gpt-audio-2025-08-28': listed('openai'),
        'openrouter/openai/gpt-9': listed('openrouter'),
      }),
      [],
    );
  });

  test('a map that lists no model of a provider is refused, so an empty map never passes', () => {
    assert.throws(() => unpricedModels(release, {}, '2026-12-21'), /the map lists no anthropic model/);
  });

  test('the watch check exits 1 on a new model though it reads no page', () => {
    const directory = mkdtempSync(join(tmpdir(), 'catalog-unpriced-'));
    const check = (map) => {
      writeFileSync(join(directory, 'map.json'), JSON.stringify({ ...priced, ...map }));
      writeFileSync(join(directory, 'SOURCES.json'), JSON.stringify([{ id: 'litellm-map', file: 'map.json' }]));
      return spawnSync(process.execPath, [BUILD, '--unpriced', '--pages', directory], { encoding: 'utf8' });
    };
    try {
      assert.equal(check({}).status, 0);
      const found = check({ 'claude-opus-99': listed('anthropic') });
      assert.equal(found.status, 1);
      assert.equal(found.stdout.split('\n')[1], 'anthropic claude-opus-99: no sheet prices it');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

describe('the ending check', () => {
  const factory = factoryFor(openaiParser.META);
  const source = handWritten('');
  const sheetOf = (...rows) => [{ Provider: 'openai', SheetDate: SHEET_DATE, rows }];
  const ending = (EffectiveEnd) =>
    factory.price(source, { ModelId: 'gpt-x', TokenClass: 'output', ListUnitPrice: '10.00', EffectiveEnd });
  const following = (EffectiveStart) =>
    factory.price(source, { ModelId: 'gpt-x', TokenClass: 'output', ListUnitPrice: '12.00', EffectiveStart });
  const ON = '2026-11-25';

  test('a price that ends in 10 days with no later price fails the ending check', () => {
    const { lines, summary } = endingCheck(sheetOf(ending('2026-12-05')), ON);
    assert.deepEqual(lines, [
      'openai gpt-x: its price ends in 10 days, with no later price. Read the page again on 2026-12-05. The fallback prices the model from 2026-12-05 until a sheet carries a later price.',
    ]);
    assert.equal(
      summary,
      '1 model loses a price with nothing after it. A new release carries the price that follows, or the fallback prices the model from the day shown.',
    );
  });

  test('a price that ends in 10 days with a later price passes the ending check', () => {
    assert.deepEqual(endingCheck(sheetOf(ending('2026-12-05'), following('2026-12-05')), ON).lines, []);
    const elsewhere = factory.price(source, {
      ModelId: 'gpt-x',
      ServiceTier: 'batch',
      TokenClass: 'output',
      ListUnitPrice: '6.00',
      EffectiveStart: '2026-12-05',
    });
    assert.equal(endingCheck(sheetOf(ending('2026-12-05'), elsewhere), ON).lines.length, 1);
  });

  test('a price that ends in 30 days passes the ending check', () => {
    assert.deepEqual(endingCheck(sheetOf(ending('2026-12-25')), ON).lines, []);
    assert.equal(endingCheck(sheetOf(ending('2026-12-25')), '2026-12-11').lines.length, 1);
  });

  test('a price that ended with no later price fails the ending check and says it has ended', () => {
    assert.deepEqual(endingCheck(sheetOf(ending('2026-11-22')), ON).lines, [
      'openai gpt-x: its price has ended, 3 days ago, with no later price. Read the page again today. The fallback prices the model from 2026-11-22 until a sheet carries a later price.',
    ]);
    assert.match(endingCheck(sheetOf(ending(ON)), ON).lines[0], /has ended, today, with no later price/);
  });

  test('a price that ends in one tier while the model keeps its others names the tier that lapses', () => {
    const batch = (fields) =>
      factory.price(source, {
        ModelId: 'gpt-x',
        ServiceTier: 'batch',
        TokenClass: 'output',
        ListUnitPrice: '5.00',
        ...fields,
      });
    const kept = sheetOf(ending('2026-12-05'), following('2026-12-05'), batch({ EffectiveEnd: '2026-12-05' }));
    assert.deepEqual(endingCheck(kept, ON).lines, [
      'openai gpt-x, batch tier: its price ends in 10 days, with no later price. Read the page again on 2026-12-05. The fallback prices that tier from 2026-12-05 until a sheet carries a later price.',
    ]);
    const lapsed = sheetOf(ending('2026-12-05'), batch({ EffectiveEnd: '2026-12-05' }));
    assert.match(
      endingCheck(lapsed, ON).lines[0],
      /^openai gpt-x: its price ends in 10 days.* The fallback prices the model from/,
    );
  });

  test('a price that had ended by its own sheet date is left to the release report, not the ending check', () => {
    const built = [{ Provider: 'openai', SheetDate: '2026-11-22', rows: [ending('2026-11-22')] }];
    assert.deepEqual(endingCheck(built, ON).lines, []);
    assert.deepEqual(modelsEndingWhole(built), [{ provider: 'openai', model: 'gpt-x', from: '2026-11-22' }]);
  });

  test('a price kept after its model left the page is left to the release report, not the ending check', () => {
    const row = ending('2026-12-05');
    assert.equal(endingCheck(sheetOf(row), ON).lines.length, 1);
    const left = [{ Provider: 'openai', SheetDate: '2026-11-22', rows: [row] }];
    assert.deepEqual(endingCheck(left, ON).lines, []);
    assert.deepEqual(modelsEndingWhole(left), [{ provider: 'openai', model: 'gpt-x', from: '2026-12-05' }]);
  });

  test('names a price a page announces until a sheet carries it, and fails from its day', () => {
    const notice = { provider: 'openai', tokenClasses: ['cache_write_5m'], read: SHEET_DATE, from: '2026-12-05' };
    const announced = [{ ...notice, what: 'cache writes at a price' }];
    const sheets = sheetOf(following('2026-12-05'));
    const line = 'openai: its page announces cache writes at a price from 2026-12-05, and no sheet prices it.';
    assert.deepEqual(announcedCheck(sheets, '2026-12-04', announced), [
      { due: false, line: `${line} Read the page again on 2026-12-05.` },
    ]);
    assert.deepEqual(announcedCheck(sheets, '2026-12-05', announced), [
      { due: true, line: `${line} Read the page again today.` },
    ]);
    const write = factory.price(source, { ModelId: 'gpt-x', TokenClass: 'cache_write_5m', ListUnitPrice: '1.00' });
    assert.deepEqual(announcedCheck(sheetOf(write), '2026-12-05', announced), []);
    assert.deepEqual(announcedCheck(sheets, '2026-12-05', [{ ...announced[0], read: '2026-11-30' }]), []);
  });

  test('Google cache writes fail the ending check of 0.4.8 from January 12, 2027', () => {
    const check = (on) =>
      spawnSync(process.execPath, [BUILD, '--ending', '--version', '0.4.8', '--on', on], { encoding: 'utf8' });
    const before = check('2027-01-11');
    assert.equal(before.status, 0);
    assert.match(before.stdout, /^google: its page announces cache writes on Gemini 4 models .* on 2027-01-12\.$/m);
    assert.equal(check('2027-01-12').status, 1);
  });

  test('the watch ending check fails on release 0.4.3 as of 2026-11-25 and passes on 0.4.4', () => {
    const check = (...args) => spawnSync(process.execPath, [BUILD, '--ending', ...args], { encoding: 'utf8' });
    const before = check('--version', '0.4.3', '--on', '2026-11-25');
    assert.equal(before.status, 1);
    assert.match(
      before.stdout,
      /^openai gpt-5\.6-sol: its price ends in 6 days, with no later price\. Read the page again on 2026-12-01\. The fallback prices the model from 2026-12-01 until a sheet carries a later price\.$/m,
    );
    assert.match(before.stdout, /^cursor gpt-5\.6-sol: its price has ended, 3 days ago, with no later price\./m);
    const after = check('--version', '0.4.4', '--on', '2026-12-01');
    assert.equal(after.status, 0, after.stdout);
    assert.equal(after.stdout, 'No price of 0.4.4 ends within 14 days of 2026-12-01 without a later price.\n');
    assert.equal(check('--on', '2026-02-30').status, 2);
  });

  test('the watch ending check names the Gemini 4 Argon contributor tier on release 0.4.6 from 2026-12-01', () => {
    const check = (on) =>
      spawnSync(process.execPath, [BUILD, '--ending', '--version', '0.4.6', '--on', on], { encoding: 'utf8' });
    const line =
      'google gemini-4-argon, contributor tier: its price ends in 5 days, with no later price. Read the page again on 2026-12-15. The fallback prices that tier from 2026-12-15 until a sheet carries a later price.';
    const tenth = check('2026-12-10');
    assert.equal(tenth.status, 1);
    assert.deepEqual(tenth.stdout.split('\n').slice(1, -2), [line]);
    assert.equal(check('2026-12-06').status, 1);
    const before = check('2026-11-30');
    assert.equal(before.status, 0, before.stdout);
  });
});

describe('release 0.4.4 read as Costroid reads it', () => {
  const openai = readRelease('0.4.4').find(({ Provider }) => Provider === 'openai');

  test('prices Claude Opus 4.8 fast mode on 2026-11-30 and not on 2026-12-01', () => {
    const anthropic = readRelease('0.4.4').find(({ Provider }) => Provider === 'anthropic');
    const fast = (day) =>
      costroidRate(anthropic, { model: 'claude-opus-4-8', tokenClass: 'input_uncached', day, tier: 'fast' });
    assert.equal(fast('2026-11-30').ListUnitPrice, '10');
    assert.equal(fast('2026-11-30').Note, 'The page read 2026-12-01 no longer lists fast mode for this model.');
    assert.equal(fast('2026-12-01'), undefined);
    assert.equal(
      costroidRate(anthropic, { model: 'claude-opus-4-8', tokenClass: 'output', day: '2026-12-01' }).ListUnitPrice,
      '25',
    );
  });

  test('prices GPT-5.6 Sol at its promotion on 2026-11-30 and at its list price on 2026-12-01', () => {
    const on = (day, tokenClass) => costroidRate(openai, { model: 'gpt-5.6-sol', tokenClass, day }).ListUnitPrice;
    assert.equal(on('2026-11-25', 'input_uncached'), '4.00');
    assert.equal(on('2026-11-30', 'input_uncached'), '4.00');
    assert.equal(on('2026-11-30', 'output'), '20.00');
    assert.equal(on('2026-12-01', 'input_uncached'), '5.00');
    assert.equal(on('2026-12-01', 'output'), '30.00');
    const fast = (day) =>
      costroidRate(openai, { model: 'gpt-5.6-sol', tokenClass: 'output', day, tier: 'fast', inputTokens: 300000 });
    assert.equal(fast('2026-11-30').ListUnitPrice, '60.00');
    assert.equal(fast('2026-12-01').ListUnitPrice, '90.00');
  });
});

describe('release 0.4.5 read as Costroid reads it', () => {
  test('prices Gemini 4 Argon Contributor at 1.00 on 2026-12-01 and at 2.00 on 2026-12-02', () => {
    const google = readRelease('0.4.5').find(({ Provider }) => Provider === 'google');
    const on = (day, tokenClass) =>
      costroidRate(google, { model: 'gemini-4-argon', tokenClass, day, tier: 'contributor' }).ListUnitPrice;
    assert.deepEqual(
      ['input_uncached', 'output', 'cache_read'].map((tokenClass) => on('2026-12-01', tokenClass)),
      ['1.00', '5.00', '0.05'],
    );
    assert.deepEqual(
      ['input_uncached', 'output', 'cache_read'].map((tokenClass) => on('2026-12-02', tokenClass)),
      ['2.00', '10.00', '0.10'],
    );
    assert.equal(on('2026-11-25', 'input_uncached'), '1.00');
  });
});

describe('release 0.4.6 read as Costroid reads it', () => {
  test('prices Gemini 4 Argon at its own rows through 2026-12-14 and at Gemini 4 Carbon rows from 2026-12-15', () => {
    const google = readRelease('0.4.6').find(({ Provider }) => Provider === 'google');
    const on = (day, tier, tokenClass = 'output') =>
      costroidRate(google, { model: 'gemini-4-argon', tokenClass, day, tier });
    for (const [tier, output] of [
      ['standard', '20.00'],
      ['batch', '10.00'],
      ['flex', '10.00'],
      ['priority', '36.00'],
    ]) {
      assert.equal(
        on('2026-12-14', tier).SkuPriceId,
        `google:gemini-4-argon:global:${tier}:all:output:from-2026-12-01`,
      );
      assert.equal(
        on('2026-12-15', tier).SkuPriceId,
        `google:gemini-4-argon:global:${tier}:all:output:from-2026-12-15`,
      );
      assert.equal(on('2026-12-15', tier).ListUnitPrice, output);
      const carbon = costroidRate(google, { model: 'gemini-4-carbon', tokenClass: 'output', day: '2026-12-15', tier });
      assert.equal(carbon.ListUnitPrice, output);
    }
    assert.deepEqual(
      ['input_uncached', 'output', 'cache_read'].map(
        (tokenClass) => on('2026-12-14', 'contributor', tokenClass).ListUnitPrice,
      ),
      ['2.00', '10.00', '0.10'],
    );
    for (const tokenClass of ['input_uncached', 'output', 'cache_read'])
      assert.equal(on('2026-12-15', 'contributor', tokenClass), undefined);
  });

  test("prices Cursor's Gemini 4 Argon and Carbon at the old price on 2026-12-02 and at the new from 2026-12-03", () => {
    const cursor = readRelease('0.4.6').find(({ Provider }) => Provider === 'cursor');
    for (const model of ['gemini-4-argon', 'gemini-4-carbon']) {
      const on = (day) => costroidRate(cursor, { model, tokenClass: 'output', day }).ListUnitPrice;
      const strict = (date) => rateOn(cursor.rows, { model, tokenClass: 'output', date }).ListUnitPrice;
      for (const read of [on, strict]) {
        assert.deepEqual(
          ['2026-12-02', '2026-12-03', '2026-12-06'].map((day) => read(day)),
          ['10', '20', '20'],
          model,
        );
      }
    }
  });
});

describe('release 0.4.7 read as Costroid reads it', () => {
  const anthropic = readRelease('0.4.7').find(({ Provider }) => Provider === 'anthropic');
  const CLASSES = ['input_uncached', 'cache_write_5m', 'cache_write_1h', 'cache_read', 'output'];
  const rates = (model, tier = 'standard', day = '2026-12-21') =>
    CLASSES.map((tokenClass) => costroidRate(anthropic, { model, tokenClass, day, tier })?.ListUnitPrice);

  test("prices Claude Opus 5.6 and Claude Sonnet 5.6 at the page's own rows, on days before the sheet too", () => {
    for (const day of ['2026-12-18', '2026-12-21', '2027-01-01']) {
      assert.deepEqual(rates('claude-opus-5-6', 'standard', day), ['4', '5', '8', '0.20', '20'], day);
      assert.deepEqual(rates('claude-sonnet-5-6', 'standard', day), ['2', '2.50', '4', '0.10', '10'], day);
    }
    assert.deepEqual(rates('claude-opus-5-6', 'fast'), ['8', undefined, undefined, undefined, '40']);
    assert.deepEqual(rates('claude-opus-5-6', 'batch'), ['2', undefined, undefined, undefined, '10']);
    assert.deepEqual(rates('claude-sonnet-5-6', 'batch'), ['1', undefined, undefined, undefined, '5']);
  });

  test('moves no price of a model 0.4.6 names', () => {
    const { changed, removed } = releaseDiff(readRelease('0.4.6'), readRelease('0.4.7'));
    assert.deepEqual(
      changed.map(({ id, fields }) => [id, fields.map(({ field }) => field)]),
      [['anthropic:multiplier:data-residency-us', ['AppliesToModels']]],
    );
    // The page names Opus 5.6 beside Opus 5.5 in one row, and a multiplier is keyed by the first model it names.
    const multiplier = (id) => anthropic.rows.find(({ SkuPriceId }) => SkuPriceId === id);
    assert.deepEqual(
      removed.map(({ row }) => row.SkuPriceId),
      ['opus', 'sonnet'].map((family) => `anthropic:multiplier:prompt-cache-read-claude-${family}-5-5`),
    );
    for (const { row } of removed) {
      const now = multiplier(row.SkuPriceId.replace(/5-5$/, '5-6'));
      assert.equal(now.Multiplier, row.Multiplier);
      assert.ok(row.AppliesToModels.every((model) => now.AppliesToModels.includes(model)));
    }
  });
});

describe('a release that reads some providers and carries the rest', () => {
  const before = readRelease('0.4.6');
  const fetched = PAGES.map(({ id, url, file }) => ({ id, url, file, retrievedAt: '2026-12-21T12:00:00Z' }));
  const sources = refreshing(['openai'], fetched, loadSources('0.4.6'), '0.4.6');
  const read = {
    'openai-pricing': handWritten(openaiPage()),
    'openai-reasoning': handWritten('Reasoning tokens are billed as [output tokens](/docs/pricing).'),
  };
  const pagesOf = (from) => Object.fromEntries(from.map((source) => [source.id, read[source.id] ?? source]));

  test('carries each sheet it does not read, row for row and under its own date', () => {
    const { sheets: built, omissions } = buildSheets(pagesOf(sources), { version: '9.9.9', previous: before });
    for (const { rows, CatalogVersion, ...header } of built.filter(({ Provider }) => Provider !== 'openai')) {
      const earlier = before.find(({ Provider }) => Provider === header.Provider);
      assert.equal(CatalogVersion, '9.9.9');
      assert.deepEqual({ ...header, rows, CatalogVersion: '0.4.6' }, earlier);
      const said = omissions.filter(({ provider }) => provider === header.Provider);
      assert.equal(said.length, 1);
      assert.match(said[0].reason, /The sheet is the one of 0\.4\.6/);
    }
    const openai = built.find(({ Provider }) => Provider === 'openai');
    assert.equal(openai.SheetDate, SHEET_DATE);
  });

  test('keeps the record of the reading a carried sheet came from, and names that release once carried again', () => {
    const record = (from, id) => from.find((source) => source.id === id);
    const earlier = record(loadSources('0.4.6'), 'google-pricing');
    assert.deepEqual(record(sources, 'google-pricing'), { ...earlier, carriedFrom: '0.4.6' });
    assert.deepEqual(record(sources, 'openai-pricing'), record(fetched, 'openai-pricing'));
    const again = refreshing(['anthropic'], fetched, sources, '9.9.9');
    assert.equal(record(again, 'google-pricing').carriedFrom, '0.4.6');
    assert.equal(record(again, 'openai-pricing').carriedFrom, '9.9.9');
  });

  test('refuses a provider of which some pages are carried and some read', () => {
    const { carriedFrom: _, ...reasoning } = loadSources('0.4.6').find(({ id }) => id === 'openai-reasoning');
    const mixed = { ...pagesOf(sources), 'openai-reasoning': { ...reasoning, carriedFrom: '0.4.6' } };
    assert.throws(
      () => buildSheets(mixed, { version: '9.9.9', previous: before }),
      /openai: some of its pages are carried and some are not/,
    );
  });
});

describe('markdown and decimals', () => {
  test('moneyOf keeps the published digits', () => {
    assert.equal(moneyOf('$12.50 / MTok'), '12.50');
    assert.equal(moneyOf('$0.20 / MTok<sup>2</sup>'), '0.20');
    assert.equal(moneyOf('$2.00'), '2.00');
  });

  test('moneyOf reads a dash as no price and refuses words', () => {
    assert.equal(moneyOf('-'), null);
    assert.throws(() => moneyOf('Free'));
  });

  test('parseTables skips separator and blank rows', () => {
    const [table] = parseTables('| A | B |\n| - | -: |\n|   |    |\n| 1 | 2 |\n');
    assert.deepEqual(table.rows, [{ A: '1', B: '2' }]);
  });

  test('stripMarkup keeps a link text and drops footnote markers', () => {
    assert.equal(stripMarkup('[Grok 4.7](https://x.ai/news/grok-4-7)'), 'Grok 4.7');
    assert.equal(stripMarkup('Gemini 4 Argon[^gemini-4-argon-promo]'), 'Gemini 4 Argon');
  });

  test('decimals compare exactly past the float range', () => {
    assert.equal(compareDecimals('0.30000000000000000001', '0.3'), 1);
    assert.equal(compareDecimals('2.50', '2.5'), 0);
    assert.equal(maxDecimal(['9.5', '12.50', '10']), '12.50');
  });

  test('per-token prices become per-million decimal strings', () => {
    assert.equal(perTokenToPerMillion(4e-6), '4');
    assert.equal(perTokenToPerMillion(3.125e-7), '0.3125');
    assert.equal(perTokenToPerMillion('0.00000125'), '1.25');
    assert.equal(perTokenToPerMillion(0.00015), '150');
  });
});

describe('Anthropic sheet, read against the page by hand', needsPagesOf('anthropic'), () => {
  test('carries the four current models at every published class', () => {
    assert.deepEqual(
      ['input_uncached', 'cache_write_5m', 'cache_write_1h', 'cache_read', 'output'].map((tokenClass) =>
        price('anthropic', 'claude-opus-5-6', tokenClass),
      ),
      ['4', '5', '8', '0.20', '20'],
    );
    assert.deepEqual(
      ['input_uncached', 'cache_write_5m', 'cache_write_1h', 'cache_read', 'output'].map((tokenClass) =>
        price('anthropic', 'claude-fable-5-1', tokenClass),
      ),
      ['10', '12.50', '20', '0.25', '50'],
    );
    assert.deepEqual(
      ['input_uncached', 'cache_write_5m', 'cache_write_1h', 'cache_read', 'output'].map((tokenClass) =>
        price('anthropic', 'claude-sonnet-5-6', tokenClass),
      ),
      ['2', '2.50', '4', '0.10', '10'],
    );
  });

  test('prices Claude Haiku 5.5 by prompt length', () => {
    const short = { ContextTierMaxInputTokens: 100000 };
    const long = { ContextTierMinInputTokens: 100000 };
    assert.equal(price('anthropic', 'claude-haiku-5-5', 'input_uncached', short), '0.10');
    assert.equal(price('anthropic', 'claude-haiku-5-5', 'cache_read', short), '0.01');
    assert.equal(price('anthropic', 'claude-haiku-5-5', 'output', short), '0.50');
    assert.equal(price('anthropic', 'claude-haiku-5-5', 'input_uncached', long), '0.50');
    assert.equal(price('anthropic', 'claude-haiku-5-5', 'cache_write_5m', long), '0.625');
    assert.equal(price('anthropic', 'claude-haiku-5-5', 'output', { ...long, ServiceTier: 'batch' }), '1.25');
  });

  test('carries batch and fast rows only where the page prints them', () => {
    assert.equal(price('anthropic', 'claude-opus-5-5', 'input_uncached', { ServiceTier: 'batch' }), '2');
    assert.equal(price('anthropic', 'claude-opus-5-5', 'output', { ServiceTier: 'fast' }), '40');
    assert.equal(price('anthropic', 'claude-opus-5', 'input_uncached', { ServiceTier: 'fast' }), '10');
    assert.equal(rowById('anthropic:claude-opus-4-8:global:fast:all:input_uncached').EffectiveEnd, '2026-12-01');
    const fastModels = new Set(
      sheet('anthropic')
        .rows.filter((row) => row.ServiceTier === 'fast' && row.EffectiveEnd === null)
        .map((row) => row.ModelId),
    );
    assert.deepEqual([...fastModels].sort(), [
      'claude-fable-5-2',
      'claude-mythos-5-2',
      'claude-opus-5',
      'claude-opus-5-5',
      'claude-opus-5-6',
    ]);
    assert.equal(rowById('anthropic:claude-opus-5-5:global:batch:all:cache_read'), undefined);
  });

  test('takes ids and status from the model status page', () => {
    assert.equal(priceOf('anthropic', 'claude-opus-4-20250514', 'input_uncached').ModelStatus, 'retired');
    assert.equal(priceOf('anthropic', 'claude-sonnet-4-5-20250929', 'output').ModelStatus, 'retired');
    assert.equal(priceOf('anthropic', 'claude-opus-4-5-20251101', 'output').ModelStatus, 'deprecated');
    assert.equal(priceOf('anthropic', 'claude-mythos-5-1', 'output').ModelStatus, 'limited');
  });

  test('keeps Claude Haiku 3.5, which the page no longer lists, as the previous release read it', () => {
    const kept = priceOf('anthropic', 'claude-3-5-haiku-20241022', 'output');
    assert.equal(kept.ModelName, 'Claude Haiku 3.5');
    assert.equal(kept.ModelStatus, 'retired');
    const before = readRelease(PREVIOUS).flatMap(({ rows }) => rows);
    assert.deepEqual(
      kept,
      before.find(({ SkuPriceId }) => SkuPriceId === kept.SkuPriceId),
    );
    assert.ok(!pages['anthropic-pricing'].text.includes('Claude Haiku 3.5'));
    const { leftThePage } = releaseDiff(readRelease('0.1.0'), sheets);
    assert.ok(leftThePage.some(({ row }) => row.SkuPriceId === kept.SkuPriceId));
    assert.ok(
      leftThePage.some(({ row }) => row.SkuPriceId === 'anthropic:tool-overhead:claude-3-5-haiku-20241022:auto_none'),
    );
  });

  test('carries the residency multiplier for Claude 4.6 and later only', () => {
    const { Multiplier, AppliesToModels } = rowById('anthropic:multiplier:data-residency-us');
    assert.equal(Multiplier, '1.1');
    assert.ok(AppliesToModels.includes('claude-opus-5-5'));
    assert.ok(AppliesToModels.includes('claude-sonnet-4-6'));
    assert.ok(!AppliesToModels.includes('claude-haiku-4-5-20251001'));
    assert.ok(!AppliesToModels.includes('claude-opus-4-5-20251101'));
  });

  test('carries the model-specific cache read multipliers', () => {
    assert.equal(rowById('anthropic:multiplier:prompt-cache-read').Multiplier, '0.1');
    assert.equal(rowById('anthropic:multiplier:prompt-cache-read-claude-fable-5-1').Multiplier, '0.025');
    assert.deepEqual(rowById('anthropic:multiplier:prompt-cache-read-claude-fable-5-2').AppliesToModels, [
      'claude-fable-5-2',
      'claude-mythos-5-2',
    ]);
    assert.deepEqual(rowById('anthropic:multiplier:prompt-cache-read-claude-opus-5-6').AppliesToModels, [
      'claude-opus-5-6',
      'claude-opus-5-5',
    ]);
    assert.equal(rowById('anthropic:multiplier:prompt-cache-read-claude-sonnet-5-6').Multiplier, '0.05');
  });

  test('carries Claude Fable 5.2 and Claude Mythos 5.2 at every tier the page prints', () => {
    for (const model of ['claude-fable-5-2', 'claude-mythos-5-2']) {
      assert.deepEqual(
        ['input_uncached', 'cache_write_5m', 'cache_write_1h', 'cache_read', 'output'].map((tokenClass) =>
          price('anthropic', model, tokenClass),
        ),
        ['8', '10', '16', '0.20', '40'],
      );
      assert.equal(price('anthropic', model, 'input_uncached', { ServiceTier: 'batch' }), '4');
      assert.equal(price('anthropic', model, 'output', { ServiceTier: 'batch' }), '20');
      assert.equal(price('anthropic', model, 'input_uncached', { ServiceTier: 'fast' }), '16');
      assert.equal(price('anthropic', model, 'output', { ServiceTier: 'fast' }), '80');
    }
    assert.equal(priceOf('anthropic', 'claude-mythos-5-2', 'output', { ServiceTier: 'fast' }).ModelStatus, 'limited');
    assert.equal(rowById('anthropic:fallback:input_uncached').ListUnitPrice, '16');
    assert.equal(rowById('anthropic:fallback:output').ListUnitPrice, '80');
  });

  test('leaves a blank tool overhead cell without a row', () => {
    assert.equal(rowById('anthropic:tool-overhead:claude-opus-5-5:auto_none').OverheadTokens, 286);
    assert.equal(rowById('anthropic:tool-overhead:claude-opus-5-6:auto_none').OverheadTokens, 285);
    assert.equal(rowById('anthropic:tool-overhead:claude-sonnet-5-6:auto_none').OverheadTokens, 285);
    assert.equal(rowById('anthropic:tool-overhead:claude-opus-5-5:any_tool'), undefined);
    assert.equal(rowById('anthropic:tool-overhead:claude-opus-5:any_tool').OverheadTokens, 406);
  });
});

describe('OpenAI sheet, read against the page by hand', needsPagesOf('openai'), () => {
  const short = { ContextTierMaxInputTokens: 272000 };
  const long = { ContextTierMinInputTokens: 272000 };

  test('splits short and long context at 272K', () => {
    assert.equal(price('openai', 'gpt-6.1-sol', 'input_uncached', short), '2.00');
    assert.equal(price('openai', 'gpt-6.1-sol', 'cache_read', short), '0.10');
    assert.equal(price('openai', 'gpt-6.1-sol', 'output', long), '15.00');
  });

  test('carries the published 30-minute and 12-hour cache writes', () => {
    assert.equal(price('openai', 'gpt-6-astra', 'cache_write_30m', short), '12.50');
    assert.equal(price('openai', 'gpt-6-astra', 'cache_write_12h', long), '50.00');
  });

  test('carries every tier the page prints', () => {
    assert.equal(price('openai', 'gpt-6-astra', 'input_uncached', { ...short, ServiceTier: 'batch' }), '5.00');
    assert.equal(price('openai', 'gpt-6-astra', 'input_uncached', { ...short, ServiceTier: 'flex' }), '5.00');
    assert.equal(price('openai', 'gpt-6-astra', 'input_uncached', { ...short, ServiceTier: 'fast' }), '20.00');
    assert.equal(price('openai', 'gpt-6-astra', 'input_uncached', { ...short, ServiceTier: 'ultrafast' }), '60.00');
    assert.equal(price('openai', 'gpt-5.3-codex', 'output', { ServiceTier: 'fast' }), '28.00');
  });

  test('carries gpt-6-cyber at both context lengths from the Specialized models table', () => {
    assert.deepEqual(
      ['input_uncached', 'output', 'cache_read', 'cache_write_30m', 'cache_write_12h'].map((tokenClass) =>
        price('openai', 'gpt-6-cyber', tokenClass, short),
      ),
      ['20.00', '100.00', '2.00', '25.00', '50.00'],
    );
    assert.deepEqual(
      ['input_uncached', 'output', 'cache_read', 'cache_write_30m', 'cache_write_12h'].map((tokenClass) =>
        price('openai', 'gpt-6-cyber', tokenClass, long),
      ),
      ['40.00', '150.00', '4.00', '50.00', '100.00'],
    );
    assert.equal(price('openai', 'gpt-5.5-cyber-preview', 'output', short), '75.00');
  });

  test('keeps the page digit where it rounds', () => {
    assert.equal(price('openai', 'gpt-5.4', 'cache_read', { ...short, ServiceTier: 'batch' }), '0.13');
  });

  test('a dash in the page leaves no row', () => {
    assert.equal(rowById('openai:gpt-5.5-pro:global:standard:to-272000:cache_read'), undefined);
    assert.equal(rowById('openai:gpt-5.5-pro:global:batch:over-272000:input_uncached'), undefined);
  });

  test('carries GPT-5.6 Sol at its promotion to November 30, 2026 and at its list price from December 1', () => {
    const promotion = priceOf('openai', 'gpt-5.6-sol', 'input_uncached', { ...short, EffectiveEnd: '2026-12-01' });
    assert.equal(promotion.ListUnitPrice, '4.00');
    assert.equal(promotion.Note, 'Promotional price, available until November 30, 2026.');
    const list = priceOf('openai', 'gpt-5.6-sol', 'input_uncached', { ...short, EffectiveStart: '2026-12-01' });
    assert.equal(list.SkuPriceId, 'openai:gpt-5.6-sol:global:standard:to-272000:input_uncached:from-2026-12-01');
    assert.equal(list.ListUnitPrice, '5.00');
    assert.equal(list.EffectiveEnd, null);
    assert.equal(list.Note, undefined);
    assert.equal(price('openai', 'gpt-5.6-sol', 'output', { ...long, EffectiveStart: '2026-12-01' }), '45.00');
    assert.ok(!pages['openai-pricing'].text.includes('GPT-5.6 Sol’s promotional'));
  });

  test('reads no fine-tuned price as a base price', () => {
    for (const id of ['gpt-4.1-2025-04-14', 'gpt-4o-2024-08-06'])
      assert.ok(!sheet('openai').rows.some((row) => row.ModelId === id), id);
  });

  test('takes no embedding, image or realtime row', () => {
    const models = new Set(sheet('openai').rows.map((row) => row.ModelId));
    for (const id of ['text-embedding-3-small', 'gpt-image-2', 'gpt-realtime-2', 'omni-moderation-latest'])
      assert.ok(!models.has(id), id);
  });
});

describe('the sheets of 0.4.8, read against the pages by hand', needsPagesOf('openai'), () => {
  const FLOOR = 'at least through December 31, 2026. The page states no price after that day.';
  const amounts = (provider, model, scope = {}) =>
    ['input_uncached', 'cache_read', 'output'].map(
      (tokenClass) => priceOf(provider, model, tokenClass, scope)?.ListUnitPrice,
    );

  test('prices the models the pages added', () => {
    const short = { ContextTierMaxInputTokens: 272000 };
    const long = { ContextTierMinInputTokens: 272000 };
    assert.deepEqual(amounts('openai', 'gpt-6.3-astra', short), ['8.00', '0.40', '40.00']);
    assert.deepEqual(amounts('openai', 'gpt-6.3-astra', long), ['16.00', '0.80', '60.00']);
    assert.deepEqual(amounts('github-copilot', 'gpt-6.3-astra', short), ['8.00', '0.40', '40.00']);
    assert.deepEqual(amounts('google', 'gemini-helium'), ['1.50', '0.075', '7.50']);
    assert.deepEqual(amounts('github-copilot', 'gemini-helium'), ['1.50', '0.075', '7.50']);
    assert.deepEqual(amounts('cursor', 'claude-opus-5.6'), ['4', '0.2', '20']);
    assert.deepEqual(amounts('cursor', 'claude-sonnet-5.6'), ['2', '0.1', '10']);
  });

  test('keeps the seven OpenAI prices whose promotion has only a first possible end', () => {
    for (const model of [
      'gpt-6-rosalind',
      'gpt-6-astra-law',
      'gpt-6.2-astra-law',
      'gpt-6-astra-healthcare',
      'gpt-6.1-sol-healthcare',
      'gpt-6.2-astra-healthcare',
      'gpt-6.2-sol-healthcare',
    ]) {
      const row = priceOf('openai', model, 'output', { ContextTierMaxInputTokens: 272000 });
      assert.equal(row.EffectiveEnd, null, model);
      assert.ok(row.Note.endsWith(FLOOR), model);
    }
    assert.equal(
      priceOf('openai', 'gpt-6.3-astra-law', 'output', { ContextTierMaxInputTokens: 272000 }).EffectiveEnd,
      '2027-04-01',
    );
  });
});

describe('Google sheet, read against the page by hand', needsPagesOf('google'), () => {
  test('a cell with two dated steps gives two ranges', () => {
    assert.deepEqual(googleParser.readPriceCell('$2.00 through November 30, 2026. $4.00 starting December 1, 2026.'), [
      { amount: '2.00', storage: false, EffectiveEnd: '2026-12-01' },
      { amount: '4.00', storage: false, EffectiveStart: '2026-12-01' },
    ]);
  });

  test('a cell with prompt tiers and storage gives three prices', () => {
    assert.deepEqual(
      googleParser.readPriceCell(
        '$0.20, prompts <= 200k tokens $0.40, prompts > 200k $4.50 / 1,000,000 tokens per hour (storage price)',
      ),
      [
        { amount: '0.20', storage: false, ContextTierMaxInputTokens: 200000 },
        { amount: '0.40', storage: false, ContextTierMinInputTokens: 200000 },
        { amount: '4.50', storage: true },
      ],
    );
  });

  test('an audio rate beside a text rate is left out', () => {
    assert.deepEqual(
      googleParser.readPriceCell('$0.25 (text / image / video) $0.50 (audio)').map(({ amount }) => amount),
      ['0.25'],
    );
  });

  test('an unread qualifier stops the build', () => {
    assert.throws(() => googleParser.readPriceCell('$1.00 per fortnight'), /unread qualifier/);
  });

  test('carries the Gemini 4 Argon rise of December 1, 2026 and its route of December 15, 2026 as three rows', () => {
    const now = priceOf('google', 'gemini-4-argon', 'input_uncached', { EffectiveEnd: '2026-12-01' });
    assert.equal(now.ListUnitPrice, '2.00');
    const later = priceOf('google', 'gemini-4-argon', 'input_uncached', { EffectiveStart: '2026-12-01' });
    assert.deepEqual([later.ListUnitPrice, later.EffectiveEnd], ['4.00', '2026-12-15']);
    const routed = priceOf('google', 'gemini-4-argon', 'input_uncached', { EffectiveStart: '2026-12-15' });
    assert.deepEqual(
      [routed.SkuPriceId, routed.ListUnitPrice, routed.EffectiveEnd],
      ['google:gemini-4-argon:global:standard:all:input_uncached:from-2026-12-15', '4.00', null],
    );
  });

  test('routes Gemini 4 Argon to Gemini 4 Carbon from December 15, 2026 and ends its contributor tier that day', () => {
    const notice =
      'Effective December 15, 2026, it will no longer be available to select in Google AI Studio. API requests to gemini-4-argon will automatically route to Gemini 4 Carbon (gemini-4-carbon) at Gemini 4 Carbon rates.';
    for (const ServiceTier of ['standard', 'batch', 'flex', 'priority']) {
      for (const tokenClass of ['input_uncached', 'output', 'cache_read']) {
        const own = priceOf('google', 'gemini-4-argon', tokenClass, { ServiceTier, EffectiveStart: '2026-12-01' });
        assert.deepEqual([own.EffectiveEnd, own.ModelStatus, own.Note], ['2026-12-15', 'deprecated', notice]);
        const routed = priceOf('google', 'gemini-4-argon', tokenClass, { ServiceTier, EffectiveStart: '2026-12-15' });
        const carbon = priceOf('google', 'gemini-4-carbon', tokenClass, { ServiceTier, EffectiveEnd: null });
        assert.deepEqual(
          [routed.ListUnitPrice, routed.EffectiveEnd, routed.Note],
          [carbon.ListUnitPrice, null, notice],
        );
      }
    }
    for (const tokenClass of ['input_uncached', 'output', 'cache_read']) {
      const contributor = priceOf('google', 'gemini-4-argon', tokenClass, {
        ServiceTier: 'contributor',
        EffectiveEnd: '2026-12-15',
      });
      assert.equal(
        contributor.Note,
        `${notice} Contributor Tier eligibility is managed separately and does not transfer automatically through the redirect. The page names no price for the contributor tier from 2026-12-15.`,
      );
    }
    assert.equal(
      priceOf('google', 'gemini-4-carbon', 'output', { ServiceTier: 'contributor' }).EffectiveStart,
      sheet('google').SheetDate,
    );
    assert.ok(
      !sheet('google').rows.some(
        ({ SkuPriceId }) =>
          SkuPriceId.startsWith('google:gemini-4-argon:global:contributor:all:') &&
          SkuPriceId.endsWith(':from-2026-12-15'),
      ),
    );
  });

  test('carries Gemini 4 Carbon at both dated prices in every tier', () => {
    const published = {
      standard: [
        ['2.00', '10.00', '0.10'],
        ['4.00', '20.00', '0.20'],
      ],
      batch: [
        ['1.00', '5.00', '0.05'],
        ['2.00', '10.00', '0.10'],
      ],
      flex: [
        ['1.00', '5.00', '0.05'],
        ['2.00', '10.00', '0.10'],
      ],
      priority: [
        ['3.60', '18.00', '0.18'],
        ['7.20', '36.00', '0.36'],
      ],
    };
    for (const [ServiceTier, [now, later]] of Object.entries(published)) {
      const read = (scope) =>
        ['input_uncached', 'output', 'cache_read'].map((tokenClass) =>
          price('google', 'gemini-4-carbon', tokenClass, { ServiceTier, ...scope }),
        );
      assert.deepEqual(read({ EffectiveEnd: '2026-12-01' }), now, ServiceTier);
      assert.deepEqual(read({ EffectiveStart: '2026-12-01', EffectiveEnd: null }), later, ServiceTier);
    }
  });

  test('carries Gemini 4 Argon in its contributor tier at the price the page prints from 2026-12-02 to its route', () => {
    const read = (scope) =>
      ['input_uncached', 'output', 'cache_read'].map((tokenClass) =>
        priceOf('google', 'gemini-4-argon', tokenClass, { ServiceTier: 'contributor', ...scope }),
      );
    const before = read({ EffectiveEnd: '2026-12-02' });
    assert.deepEqual(
      before.map(({ ListUnitPrice, EffectiveStart, RetrievalDate }) => [ListUnitPrice, EffectiveStart, RetrievalDate]),
      [
        ['1.00', '2026-12-01', '2026-12-01'],
        ['5.00', '2026-12-01', '2026-12-01'],
        ['0.05', '2026-12-01', '2026-12-01'],
      ],
    );
    const after = read({ EffectiveStart: '2026-12-02', EffectiveEnd: '2026-12-15' });
    assert.deepEqual(
      after.map(({ ListUnitPrice }) => ListUnitPrice),
      ['2.00', '10.00', '0.10'],
    );
    assert.ok(after.every(({ SkuPriceId }) => SkuPriceId.endsWith(':from-2026-12-02')));
  });

  test('keeps the Gemini 4 rows dated from December 1, 2026 where the page now prints the price undated', () => {
    for (const model of ['gemini-4-carbon', 'gemini-4-argon']) {
      for (const tier of ['standard', 'batch', 'flex', 'priority']) {
        for (const tokenClass of ['input_uncached', 'output', 'cache_read']) {
          const row = rowById(`google:${model}:global:${tier}:all:${tokenClass}:from-2026-12-01`);
          const end = model === 'gemini-4-argon' ? '2026-12-15' : null;
          assert.deepEqual([row.EffectiveStart, row.EffectiveEnd], ['2026-12-01', end], row.SkuPriceId);
        }
      }
    }
    // Only the prices the page changed start on 2026-12-02: Gemini 4 Argon's Contributor tier.
    const redated = sheets
      .flatMap(({ rows }) => rows)
      .filter(({ SkuPriceId }) => SkuPriceId.endsWith(':from-2026-12-02'))
      .map(({ ModelId, ServiceTier }) => `${ModelId} ${ServiceTier}`);
    assert.deepEqual([...new Set(redated)], ['gemini-4-argon contributor']);
  });

  test('carries a dual-id model under both ids', () => {
    assert.equal(
      price('google', 'gemini-3.1-pro-preview', 'input_uncached', { ContextTierMaxInputTokens: 200000 }),
      '2.00',
    );
    assert.equal(
      price('google', 'gemini-3.1-pro-preview-customtools', 'output', { ContextTierMinInputTokens: 200000 }),
      '18.00',
    );
  });

  test('prices hourly cache storage in its own unit', () => {
    const row = priceOf('google', 'gemini-3.1-pro-preview', 'cache_storage');
    assert.equal(row.ListUnitPrice, '4.50');
    assert.equal(row.PricingUnit, '1000000 Token-Hours');
  });

  test('takes the page word for its priority tier', () => {
    assert.equal(
      price('google', 'gemini-4-argon', 'input_uncached', { ServiceTier: 'priority', EffectiveEnd: '2026-12-01' }),
      '3.60',
    );
  });

  test('marks a model the page calls deprecated', () => {
    assert.equal(
      priceOf('google', 'gemini-2.5-pro', 'output', { ContextTierMaxInputTokens: 200000 }).ModelStatus,
      'deprecated',
    );
    assert.equal(priceOf('google', 'gemini-4-argon', 'output', { EffectiveEnd: '2026-12-01' }).ModelStatus, 'unstated');
  });
});

describe('Copilot sheet, read against the page by hand', needsPagesOf('github-copilot'), () => {
  test('states the AI credit rate', () => {
    assert.equal(rowById('github-copilot:credit:ai-credit').ListUnitPrice, '0.01');
  });

  test('carries thresholds as printed, model by model', () => {
    assert.equal(
      price('github-copilot', 'gpt-5.6-luna', 'input_uncached', { ContextTierMaxInputTokens: 200000 }),
      '0.20',
    );
    assert.equal(price('github-copilot', 'gpt-5.6-sol', 'output', { ContextTierMinInputTokens: 272000 }), '30.00');
  });

  test('carries Claude Opus 5.6 and Claude Sonnet 5.6 as printed', () => {
    const printed = {
      'claude-opus-5.6': ['4.00', '0.20', '5.00', '20.00'],
      'claude-sonnet-5.6': ['2.00', '0.10', '2.50', '10.00'],
    };
    for (const [model, prices] of Object.entries(printed)) {
      assert.deepEqual(
        ['input_uncached', 'cache_read', 'cache_write_unspecified', 'output'].map((tokenClass) =>
          price('github-copilot', model, tokenClass),
        ),
        prices,
        model,
      );
    }
  });

  test('a footnoted promotion ends where the footnote says', () => {
    assert.equal(priceOf('github-copilot', 'gemini-3.8-flash', 'input_uncached').EffectiveEnd, '2027-01-01');
    assert.equal(
      priceOf('github-copilot', 'gemini-4-argon', 'output', { EffectiveStart: '2026-11-21' }).EffectiveEnd,
      '2026-12-01',
    );
  });

  test('carries Gemini 4 Argon from 2026-12-03, the first reading of the page, at the price it prints with no date', () => {
    const read = ['input_uncached', 'cache_read', 'output'].map((tokenClass) =>
      priceOf('github-copilot', 'gemini-4-argon', tokenClass, { EffectiveStart: '2026-12-03' }),
    );
    assert.deepEqual(
      read.map(({ SkuPriceId, ListUnitPrice, EffectiveEnd }) => [
        SkuPriceId.endsWith(':from-2026-12-03'),
        ListUnitPrice,
        EffectiveEnd,
      ]),
      [
        [true, '4.00', null],
        [true, '0.20', null],
        [true, '20.00', null],
      ],
    );
  });

  test('carries Gemini 4 Carbon from December 1, 2026 at the price its footnote states', () => {
    const later = { EffectiveStart: '2026-12-01' };
    assert.deepEqual(
      ['input_uncached', 'cache_read', 'output'].map((tokenClass) =>
        price('github-copilot', 'gemini-4-carbon', tokenClass, later),
      ),
      ['4.00', '0.20', '20.00'],
    );
    assert.equal(
      priceOf('github-copilot', 'gemini-4-carbon', 'output', { EffectiveEnd: '2026-12-01' }).ListUnitPrice,
      '10.00',
    );
    assert.equal(rowById('github-copilot:gemini-4-argon:global:standard:all:output:from-2026-12-01'), undefined);
    assert.equal(price('github-copilot', 'claude-fable-5.2', 'output'), '40.00');
  });

  test('reads fast mode out of the model name', () => {
    assert.equal(price('github-copilot', 'claude-opus-4.8', 'input_uncached', { ServiceTier: 'fast' }), '10.00');
    assert.equal(price('github-copilot', 'claude-opus-4.8', 'input_uncached'), '5.00');
  });

  test('ends Claude Opus 4.8 fast mode on 2026-12-02, when the page no longer lists it', () => {
    for (const tokenClass of ['input_uncached', 'cache_read', 'cache_write_unspecified', 'output']) {
      const fast = priceOf('github-copilot', 'claude-opus-4.8', tokenClass, { ServiceTier: 'fast' });
      assert.deepEqual(
        [fast.EffectiveEnd, fast.RetrievalDate, fast.Note],
        ['2026-12-02', '2026-12-01', 'The page read 2026-12-02 no longer lists fast mode for this model.'],
      );
    }
    assert.equal(priceOf('github-copilot', 'claude-opus-4.8', 'output').EffectiveEnd, null);
  });

  test('carries the legacy request rate and multipliers', () => {
    assert.equal(rowById('github-copilot:fee:premium-request').ListUnitPrice, '0.04');
    assert.equal(rowById('github-copilot:request-multiplier:claude-opus-4.8').Multiplier, '27');
  });
});

describe('Cursor sheet, read against the page by hand', needsPagesOf('cursor'), () => {
  test('carries the 500k and 1M variants as models and keeps the input-length rows 0.4.3 read', () => {
    const before = readRelease(PREVIOUS).find(({ Provider }) => Provider === 'cursor').rows;
    const long = priceOf('cursor', 'grok-4.7', 'input_uncached', { ContextTierMinInputTokens: 256000 });
    assert.equal(long.ListUnitPrice, '4');
    assert.deepEqual(
      long,
      before.find(({ SkuPriceId }) => SkuPriceId === long.SkuPriceId),
    );
    assert.equal(price('cursor', 'grok-4.7', 'input_uncached', { ContextTierMaxInputTokens: 256000 }), '2');
    assert.equal(price('cursor', 'claude-4-sonnet', 'output', { ContextTierMinInputTokens: 200000 }), '22.5');
    assert.equal(price('cursor', 'grok-4.7-500k', 'input_uncached'), '4');
    assert.equal(price('cursor', 'grok-4.7-500k', 'output', { ServiceTier: 'fast' }), '18');
    assert.equal(price('cursor', 'claude-4-sonnet-1m', 'output'), '22.5');
    assert.equal(rowById('cursor:grok-4.7:global:standard:all:input_uncached'), undefined);
  });

  test('reads Fast as a tier in all three spellings', () => {
    assert.equal(price('cursor', 'composer-2.5', 'output', { ServiceTier: 'fast' }), '15');
    assert.equal(price('cursor', 'gpt-5', 'input_uncached', { ServiceTier: 'fast' }), '2.5');
    assert.equal(price('cursor', 'claude-opus-4.7', 'input_uncached', { ServiceTier: 'fast' }), '30');
  });

  test('carries the token rate with the models its rule exempts', () => {
    const row = rowById('cursor:additive:cursor-token-rate');
    assert.equal(row.ListUnitPrice, '0.25');
    assert.ok(row.ExcludedModels.includes('claude-haiku-5.5'));
    assert.ok(row.ExcludedModels.includes('deepseek-v4.1-flash-1017'));
    assert.ok(!row.ExcludedModels.includes('claude-opus-5.5'));
    assert.ok(!row.ExcludedModels.some((id) => id.startsWith('grok') || id.startsWith('composer')));
    assert.ok(row.ExcludedModels.includes('gpt-5.4-nano'));
  });

  test('carries GPT-5.6 Sol to its end and Gemini 4 Carbon at 2 from December 1, 2026 and at 4 from December 3', () => {
    assert.equal(priceOf('cursor', 'gpt-5.6-sol', 'output').EffectiveEnd, '2026-11-22');
    const promotion = priceOf('cursor', 'gemini-4-carbon', 'input_uncached', { EffectiveEnd: '2026-12-01' });
    assert.equal(promotion.ListUnitPrice, '2');
    assert.equal(promotion.EffectiveStart, '2026-11-21');
    const changed = 'The page read 2026-12-03 states another price. The page gives no day for the change.';
    const later = rowById('cursor:gemini-4-carbon:global:standard:all:input_uncached:from-2026-12-01');
    assert.deepEqual([later.ListUnitPrice, later.EffectiveEnd, later.Note], ['2', '2026-12-03', changed]);
    const latest = rowById('cursor:gemini-4-carbon:global:standard:all:input_uncached:from-2026-12-03');
    assert.deepEqual([latest.ListUnitPrice, latest.EffectiveEnd], ['4', null]);
    const argon = rowById('cursor:gemini-4-argon:global:standard:all:output');
    assert.deepEqual([argon.ListUnitPrice, argon.EffectiveEnd, argon.Note], ['10', '2026-12-03', changed]);
    assert.equal(rowById('cursor:gemini-4-argon:global:standard:all:output:from-2026-12-03').ListUnitPrice, '20');
  });

  test('carries the GPT-6 models the page lists and exempts those whose cache read is below 0.10', () => {
    const exempt = rowById('cursor:additive:cursor-token-rate').ExcludedModels;
    for (const [model, input, cacheRead, isExempt] of [
      ['gpt-6-astra', '10', '1', false],
      ['gpt-6-luna', '0.1', '0.01', true],
      ['gpt-6.1-terra', '1', '0.05', true],
      ['gpt-6.2-sol', '2', '0.1', false],
    ]) {
      assert.equal(price('cursor', model, 'input_uncached'), input);
      assert.equal(price('cursor', model, 'cache_read'), cacheRead);
      assert.equal(exempt.includes(model), isExempt, model);
    }
  });

  test('keeps the residency multiplier as 0.4.3 read it, as the page names its models elsewhere', () => {
    const before = readRelease(PREVIOUS).flatMap(({ rows }) => rows);
    const kept = rowById('cursor:multiplier:data-residency-us');
    assert.deepEqual(
      kept,
      before.find(({ SkuPriceId }) => SkuPriceId === kept.SkuPriceId),
    );
    assert.ok(kept.AppliesToModels.includes('claude-opus-5.5'));
    assert.match(pages['cursor-pricing'].text, /10% uplift on Model pricing for eligible Models/);
  });
});

describe('every sheet', needsPages, () => {
  test('the committed sheets are what the saved pages build to', () => {
    for (const built of sheets) {
      const committed = readFileSync(join(ROOT, 'sheets', CATALOG_VERSION, sheetFileName(built)), 'utf8');
      assert.equal(committed, renderSheet(built), sheetFileName(built));
    }
  });

  // The page states the Ultrafast price that follows a promotion as a multiple of the Standard price it prints.
  const statedAsMultiple = (row) => /^Ultrafast list price, (\d+) times the Standard rate/.exec(row.Note ?? '')?.[1];

  test('every price appears on the page its row cites', () => {
    const byHash = new Map(Object.values(pages).map((page) => [page.sha256, page.text]));
    const before = new Map(readRelease(PREVIOUS).flatMap(({ rows }) => rows.map((row) => [row.SkuPriceId, row])));
    for (const { rows } of sheets) {
      for (const row of rows.filter(({ RowType }) =>
        ['unit_price', 'fee', 'credit_rate', 'additive_rate'].includes(RowType),
      )) {
        const text = byHash.get(row.SourceSha256);
        // A price the page stopped listing or changed is kept as read, ending on the sheet date or on the first day a
        // reading recorded the page.
        const { EffectiveEnd, Note, ...kept } = row;
        const read = before.get(row.SkuPriceId);
        if (
          text === undefined &&
          EffectiveEnd !== null &&
          EffectiveEnd <= sheet(row.SkuPriceId.split(':')[0]).SheetDate &&
          read.EffectiveEnd === null
        )
          assert.deepEqual(
            kept,
            Object.fromEntries(Object.entries(read).filter(([field]) => field !== 'EffectiveEnd')),
          );
        else if (text === undefined) assert.deepEqual(row, read, `${row.SkuPriceId} is kept as read`);
        else if (statedAsMultiple(row)) {
          const standard = rows.find(
            ({ SkuPriceId }) =>
              SkuPriceId === row.SkuPriceId.replace(':ultrafast:', ':standard:').replace(/:from-[\d-]+$/, ''),
          );
          assert.ok(text.includes(`$${standard.ListUnitPrice}`), standard.SkuPriceId);
          const product = multiplyDecimals(standard.ListUnitPrice, statedAsMultiple(row));
          assert.equal(compareDecimals(row.ListUnitPrice, product), 0, row.SkuPriceId);
        } else if (row.ListUnitPrice === '0') assert.match(text, /\bfree\b/i, row.SkuPriceId);
        else assert.ok(text.includes(`$${row.ListUnitPrice}`), `${row.SkuPriceId} ${row.ListUnitPrice}`);
      }
    }
  });

  test('has a non-zero fallback for input and output', () => {
    for (const { Provider, rows } of sheets) {
      const fallback = rows.filter(({ RowType }) => RowType === 'fallback');
      for (const tokenClass of ['input_uncached', 'output']) {
        const row = fallback.find(({ TokenClass }) => TokenClass === tokenClass);
        assert.ok(row, `${Provider} ${tokenClass}`);
        assert.equal(compareDecimals(row.ListUnitPrice, '0'), 1);
      }
    }
  });

  test('every fallback cites the rows that set it, at the price they give', () => {
    for (const { rows } of sheets) {
      for (const fallback of rows.filter(({ RowType }) => RowType === 'fallback')) {
        const [unitId, multiplierId] = /Set by (.+)\.$/.exec(fallback.FallbackBasis)[1].split(' times ');
        const unit = rows.find(({ SkuPriceId }) => SkuPriceId === unitId);
        const multiplier = rows.find(({ SkuPriceId }) => SkuPriceId === multiplierId);
        const given = multiplier ? multiplyDecimals(unit.ListUnitPrice, multiplier.Multiplier) : unit.ListUnitPrice;
        assert.equal(given, fallback.ListUnitPrice, fallback.SkuPriceId);
        assert.equal(unit.SourceSha256, fallback.SourceSha256, fallback.SkuPriceId);
      }
    }
    assert.equal(rowById('anthropic:fallback:output').ListUnitPrice, '80');
    assert.equal(rowById('anthropic:fallback:cache_write_5m').ListUnitPrice, '20');
    assert.equal(rowById('anthropic:fallback:cache_read').ListUnitPrice, '1.50');
    assert.equal(rowById('openai:fallback:output').ListUnitPrice, '600.00');
    assert.equal(rowById('openai:fallback:cache_read').ListUnitPrice, '12.00');
    assert.equal(rowById('google:fallback:input_uncached').ListUnitPrice, '7.20');
  });
});

describe('the scrape job', needsEveryPage, () => {
  // A later reading of the pages, which records no earlier reading of its own.
  const reading = Object.fromEntries(Object.entries(pages).map(([id, { firstSeen, ...page }]) => [id, page]));
  const changed = (id, from, to) => ({
    ...reading,
    [id]: { ...reading[id], text: reading[id].text.replace(from, to) },
  });

  test('a changed page shows in the diff with both figures', () => {
    const moved = changed('openai-pricing', '| gpt-6.2-astra | $8.00 |', '| gpt-6.2-astra | $9.00 |');
    const built = buildSheets(moved).sheets;
    const diff = diffSheets(sheets, built);
    const id = 'openai:gpt-6.2-astra:global:standard:to-272000:input_uncached';
    const day = sheet('openai').SheetDate;
    const ending = diff.changed.find((entry) => entry.id === id);
    assert.deepEqual(
      ending.fields.find(({ field }) => field === 'EffectiveEnd'),
      { field: 'EffectiveEnd', before: null, after: day },
    );
    assert.ok(!ending.fields.some(({ field }) => field === 'ListUnitPrice'));
    const rows = built.flatMap((sheet) => sheet.rows);
    assert.equal(handRow(rows, id).ListUnitPrice, '8.00');
    const follower = diff.added.find(({ row }) => row.SkuPriceId === `${id}:from-${day}`);
    assert.equal(follower.row.ListUnitPrice, '9.00');
    assert.match(
      renderDiff(diff, { version: '0.2.1', previous: CATALOG_VERSION }),
      new RegExp(`- \`${id}:from-${day}\``),
    );
  });

  test('a new page row shows as added and a dropped one as removed', () => {
    const moved = changed('openai-pricing', /^\|[^\n]*\| gpt-6-cyber \((?:short|long) context\) \|[^\n]*\n/gm, '');
    const id = 'openai:gpt-6-cyber:global:standard:to-272000:output';
    const { removed } = diffSheets(sheets, buildSheets(moved, { previous: [] }).sheets);
    assert.ok(removed.some(({ row }) => row.SkuPriceId === id));
    const kept = diffSheets(sheets, buildSheets(moved, { previous: sheets }).sheets);
    assert.ok(!kept.removed.some(({ row }) => row.SkuPriceId === id));
  });

  test('a page that lost its table stops the build instead of emptying a sheet', () => {
    assert.throws(() => buildSheets(changed('anthropic-pricing', 'Base input tokens', 'Input')), /no table/);
    assert.throws(
      () => buildSheets(changed('cursor-pricing', /^### Model pricing\n[\s\S]*?(?=^### )/m, '')),
      /no "Model pricing" list on the page/,
    );
  });

  test('a renamed OpenAI section stops the build', () => {
    assert.throws(
      () => buildSheets(changed('openai-pricing', '\nFine-tuning\n', '\nFinetuning\n')),
      /unknown heading "Finetuning"/,
    );
  });

  test('no cross-check snapshot reaches a parser', () => {
    assert.deepEqual(Object.keys(pages).sort(), PAGES.map(({ id }) => id).sort());
  });

  // A copy of the saved pages in a temporary directory, as the watch fetches them, with edits of its own.
  function watchCopy() {
    const directory = mkdtempSync(join(tmpdir(), 'catalog-watch-'));
    let sources = loadSources();
    cpSync(join(TESTDATA, 'pages'), join(directory, 'pages'), { recursive: true });
    writeFileSync(join(directory, 'SOURCES.json'), JSON.stringify(sources));
    return {
      edit(id, from, to) {
        const source = sources.find((candidate) => candidate.id === id);
        const path = join(directory, source.file);
        const before = readFileSync(path, 'utf8');
        const text = before.replace(from, to);
        assert.notEqual(text, before, `${id}: ${from} is not on the page`);
        writeFileSync(path, text);
        const sha256 = createHash('sha256').update(text).digest('hex');
        sources = sources.map((candidate) => (candidate === source ? { ...source, sha256 } : candidate));
        writeFileSync(join(directory, 'SOURCES.json'), JSON.stringify(sources));
      },
      watch: () => spawnSync(process.execPath, [BUILD, '--diff', '--pages', directory], { encoding: 'utf8' }),
      remove: () => rmSync(directory, { recursive: true, force: true }),
    };
  }

  test('the watch fails with the row diff when a price moves', () => {
    const copy = watchCopy();
    try {
      const clean = copy.watch();
      assert.equal(clean.status, 0, clean.stderr);
      assert.match(clean.stdout, new RegExp(`build to the rows of ${CATALOG_VERSION.replaceAll('.', '\\.')}`));

      copy.edit(
        'openai-pricing',
        '| gpt-6-cyber (short context) | $20.00 |',
        '| gpt-6-cyber (short context) | $21.00 |',
      );
      const watch = copy.watch();
      assert.equal(watch.status, 1);
      assert.equal(watch.stdout.split('\n')[0], 'prices changed');
      assert.match(
        watch.stdout,
        /`openai:gpt-6-cyber:global:standard:to-272000:input_uncached` \| ListUnitPrice \| "20\.00" \| "21\.00"/,
      );
    } finally {
      copy.remove();
    }
  });

  test('the watch names the parser that cannot read its page and still diffs the others', () => {
    const copy = watchCopy();
    try {
      copy.edit('openai-pricing', '\nTools\n', '\nBuilt-in tools\n');
      const shape = copy.watch();
      assert.equal(shape.status, 1);
      const [first, second] = shape.stdout.split('\n');
      assert.equal(first, 'page shape changed');
      assert.match(second, /^The openai parser cannot read its page: openai: unknown heading "Built-in tools"/);
      assert.match(
        shape.stdout,
        /The sheets that built \(anthropic, google, github-copilot, cursor\) build to the rows of/,
      );
      assert.doesNotMatch(shape.stdout, /`openai:/);

      copy.edit('anthropic-pricing', /(\| Claude Opus 5\.5 +\| )\$4 \/ MTok/, '$1$5 / MTok');
      const both = copy.watch();
      assert.equal(both.status, 1);
      assert.equal(both.stdout.split('\n')[0], 'page shape changed and prices changed');
      assert.match(
        both.stdout,
        /`anthropic:claude-opus-5-5:global:standard:all:input_uncached` \| ListUnitPrice \| "4" \| "5"/,
      );
      assert.doesNotMatch(both.stdout, /`openai:/);
    } finally {
      copy.remove();
    }
  });
});

describe('the cross-check', needsPages, () => {
  const sources = loadSources();
  const snapshot = (id) =>
    JSON.parse(readFileSync(join(TESTDATA, sources.find((source) => source.id === id).file), 'utf8'));
  const run = (candidate) =>
    buildCrosscheck({
      sheets: candidate.filter(({ Provider }) => !carriedFrom(Provider, pages)),
      carried: candidate.filter(({ Provider }) => carriedFrom(Provider, pages)),
      litellm: snapshot('litellm-map'),
      openrouter: snapshot('openrouter-listing'),
      sources,
      version: CATALOG_VERSION,
    });

  test('a sheet price that moves becomes a finding against both sources', () => {
    const tampered = sheets.map((candidate) => ({
      ...candidate,
      rows: candidate.rows.map((row) =>
        row.SkuPriceId === 'anthropic:claude-opus-5-5:global:standard:all:output'
          ? { ...row, ListUnitPrice: '21' }
          : row,
      ),
    }));
    const { lite, router } = run(tampered);
    assert.deepEqual(
      lite.disagreements.filter(({ id }) => id.startsWith('anthropic:')),
      [{ id: 'anthropic:claude-opus-5-5:global:standard:all:output', ours: '21', theirs: '20' }],
    );
    assert.ok(
      router.disagreements.some(
        ({ id, theirs }) => id.endsWith('claude-opus-5-5:global:standard:all:output') && theirs === '20',
      ),
    );
  });

  test('the committed report is what the snapshots produce', () => {
    assert.equal(readFileSync(join(ROOT, 'reports', `${CATALOG_VERSION}-crosscheck.md`), 'utf8'), run(sheets).markdown);
  });

  test('every recorded disagreement has been read', () => {
    const { markdown } = run(sheets);
    assert.ok(!markdown.includes('Unread.'));
  });
});

describe('the schema and validator', () => {
  const schema = JSON.parse(readFileSync(join(ROOT, 'schema', 'v0.1', 'catalog.schema.json'), 'utf8'));
  const validate = new Ajv2020({ strict: false }).compile(schema);
  const published = readRelease(CATALOG_VERSION).find(({ Provider }) => Provider === 'anthropic');
  const mutate = (change) => {
    const copy = structuredClone(published);
    change(copy);
    return validate(copy);
  };
  const first = (rows, type) => rows.find(({ RowType }) => RowType === type);

  test('accepts a published sheet', () => {
    assert.equal(validate(published), true);
  });

  test('refuses a price written as a number', () => {
    assert.equal(
      mutate(({ rows }) => {
        first(rows, 'unit_price').ListUnitPrice = 4;
      }),
      false,
    );
  });

  test('refuses a zero price', () => {
    assert.equal(
      mutate(({ rows }) => {
        first(rows, 'unit_price').ListUnitPrice = '0.00';
      }),
      false,
    );
  });

  test('refuses a zero fallback', () => {
    assert.equal(
      mutate(({ rows }) => {
        first(rows, 'fallback').ListUnitPrice = '0';
      }),
      false,
    );
  });

  test('refuses a sheet with no fallback', () => {
    assert.equal(
      mutate((copy) => {
        copy.rows = copy.rows.filter(({ RowType }) => RowType !== 'fallback');
      }),
      false,
    );
  });

  test('refuses a row with no page hash', () => {
    assert.equal(
      mutate(({ rows }) => {
        delete first(rows, 'unit_price').SourceSha256;
      }),
      false,
    );
  });

  test('refuses an unknown column', () => {
    assert.equal(
      mutate(({ rows }) => {
        first(rows, 'unit_price').Discount = '0.5';
      }),
      false,
    );
  });

  test('scripts/validate.mjs exits 0 on the committed sheets', () => {
    execFileSync(process.execPath, [join(ROOT, 'scripts', 'validate.mjs')], { stdio: 'pipe' });
  });

  test('scripts/validate.mjs exits 1 when a saved page changes under a row', needsPages, () => {
    const copy = mkdtempSync(join(tmpdir(), 'catalog-'));
    try {
      for (const path of ['scripts', 'schema', 'sheets', 'reports', 'node_modules', 'package.json'])
        cpSync(join(ROOT, path), join(copy, path), { recursive: true });
      writeFileSync(join(copy, 'scripts/scrape/testdata/pages/anthropic-pricing.md'), 'x', { flag: 'a' });
      const result = spawnSync(process.execPath, [join(copy, 'scripts', 'validate.mjs')], { encoding: 'utf8' });
      assert.notEqual(result.status, 0);
      assert.match(result.stderr, /anthropic-pricing\.md: saved bytes match no source record/);
    } finally {
      rmSync(copy, { recursive: true, force: true });
    }
  });
});
