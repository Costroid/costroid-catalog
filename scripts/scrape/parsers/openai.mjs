import { multiplyDecimals } from '../lib/decimal.mjs';
import { dayAfter, isoDate, moneyOf, parseTables, requireMatch, stripMarkup } from '../lib/markdown.mjs';

export const META = { sheet: 'openai', serviceProviderName: 'OpenAI' };

const TIERS = { Standard: 'standard', Batch: 'batch', Flex: 'flex', Fast: 'fast', Ultrafast: 'ultrafast' };
const SECTIONS = [
  'Flagship models',
  'Multimodal models',
  'Images',
  'Audio',
  'GPT-Live',
  'GPT-Realtime',
  'Speech and transcription',
  'Audio understanding',
  'Specialized models',
  'Tools',
  'Fine-tuning',
  'Cloud platforms',
];
const PRICED_SECTIONS = new Set(['Flagship models', 'Specialized models']);
// The first words of a Category cell. A category the parser does not know stops the build.
const PRICED_CATEGORIES = new Set([
  'Cyber',
  'Life Sciences',
  'Legal',
  'Legal model configurations',
  'Healthcare model configurations',
  'ChatGPT',
  'Codex',
  'Search',
]);
const UNPRICED_CATEGORIES = new Set(['Embedding', 'Moderation']);
const CONTEXT_CLASSES = [
  ['input', 'input_uncached'],
  ['output', 'output'],
  ['cached input', 'cache_read'],
  ['30m write', 'cache_write_30m'],
  ['12h write', 'cache_write_12h'],
];

const TIER_HEADING = /^(Standard|Batch|Flex|Fast|Ultrafast)(?: pricing data)?$/;
const TABLE_TITLE = /^(?:Grouped )?Pricing Table data$/;
const SUBHEADINGS = new Set(['Speed']);
const MARKDOWN_HEADING = /^#{1,6} (.+)$/;
const TITLE_LINE = /^[A-Z][^.:;!?|<>[\]{}*]*[^.:;!?|<>[\]{}*\s]$/;
const blank = (line) => line === undefined || line.trim() === '';

// The page marks headings two ways: Markdown hashes, and a title-like line standing alone between blank lines.
function headingAt(lines, index) {
  const line = lines[index].trim();
  const marked = MARKDOWN_HEADING.exec(line);
  if (marked) return marked[1].trim();
  return blank(lines[index - 1]) && blank(lines[index + 1]) && TITLE_LINE.test(line) ? line : null;
}

// Walks up from a table to its section. Every heading on the way must be one the parser knows,
// so a renamed section stops the build instead of lending its table to the section above it.
function locate(lines, tableLine) {
  let nearest = null;
  for (let index = tableLine - 1; index >= 0; index -= 1) {
    const heading = headingAt(lines, index);
    if (heading === null) continue;
    const [, tierWord] = TIER_HEADING.exec(heading) ?? [];
    if (tierWord) nearest ??= TIERS[tierWord];
    else if (SECTIONS.includes(heading)) return { section: heading, tier: nearest ?? 'standard' };
    else if (!TABLE_TITLE.test(heading) && !SUBHEADINGS.has(heading))
      throw new Error(`openai: unknown heading ${JSON.stringify(heading)} above the table at line ${tableLine + 1}`);
  }
  throw new Error(`openai: no section above the table at line ${tableLine + 1}`);
}

const DATE = '([A-Z][a-z]+ \\d{1,2}, \\d{4})';
const MODEL_NAME = 'GPT-\\d+(?:\\.\\d+)? [A-Z][a-z]+(?: for [A-Z][a-z]+| [A-Z][a-z]+)?';
const NAME_LIST = new RegExp(`^${MODEL_NAME}(?:, ${MODEL_NAME})*(?:,? and ${MODEL_NAME})?$`);
const PROMOTION_WORDS = '(until|at least through|through)';
// "GPT-5.6 Sol’s promotional pricing is available until November 30, 2026." and "For GPT-6.3 Astra for Law,
// promotional pricing is available through March 31, 2027."
const PROMOTIONS = [
  new RegExp(`^For (.+), promotional pricing is available ${PROMOTION_WORDS} ${DATE}\\.$`),
  new RegExp(`^(.+?)(?:’s)? promotional pricing is available ${PROMOTION_WORDS} ${DATE}\\.$`),
];
const HEALTHCARE_LISTED = /,? and the Healthcare model configurations listed here$/;
// "GPT-6.2 Astra and Sol" names a second model of the first one's version.
const TIER_PROMOTION = new RegExp(
  `^Promotional (\\w+) pricing for (GPT-[\\d.]+) ([A-Z][a-z]+(?:(?:, | and )[A-Z][a-z]+)*) ends ${DATE}( \\([A-Za-z ]+\\))?\\. ` +
    'Starting ([A-Z][a-z]+ \\d{1,2}), (\\w+) costs (\\d+)× the Standard rate for these models\\.$',
);

const linesWith = (page, words) =>
  page
    .split('\n')
    .map((line) => line.trim())
    .filter((line) => words.test(line));

const sentencesWith = (page, words) =>
  linesWith(page, words)
    .flatMap((line) => line.split(/(?<=\.) +/))
    .filter((sentence) => words.test(sentence));

// "GPT-6 Astra for Law" is the page's name for gpt-6-astra-law, and "GPT-6.2 Sol Healthcare" for
// gpt-6.2-sol-healthcare. A list that is not all model names stops the build.
function modelIds(names, sentence) {
  if (!NAME_LIST.test(names)) throw new Error(`openai: unread model names in ${JSON.stringify(sentence)}`);
  return names
    .match(new RegExp(MODEL_NAME, 'g'))
    .map((name) => name.toLowerCase().replace(' for ', ' ').replaceAll(' ', '-'));
}

// "until November 30, 2026" and "through March 31, 2027" close the promotional rows after that day. Past it the
// page states no price, so the fallback applies. "at least through December 31, 2026" states how long the price
// holds for certain and no day it ends, so the row stays open and its note says so.
function promotionOf(words, date) {
  const stated = `Promotional price, available ${words} ${date}.`;
  if (words === 'at least through') return { Note: `${stated} The page states no price after that day.` };
  return { EffectiveEnd: dayAfter(isoDate(date)), Note: stated };
}

// No promotion is required: a model whose promotion the page no longer mentions is priced with no end
// from the day the page was read, so a promotion ends on its stated day or on the day the page dropped it.
function promotions(page, healthcareModels) {
  const found = new Map();
  for (const sentence of sentencesWith(page, /promotional/i)) {
    if (/^Promotional \w+ pricing for /.test(sentence)) continue;
    const match = PROMOTIONS.map((form) => form.exec(sentence)).find(Boolean);
    if (!match) throw new Error(`openai: unread promotion ${JSON.stringify(sentence)}`);
    const [, stated, words, date] = match;
    const names = stated.replace(HEALTHCARE_LISTED, '');
    const listed = names === stated ? [] : healthcareModels;
    for (const ModelId of [...modelIds(names, sentence), ...listed]) {
      if (found.has(ModelId)) throw new Error(`openai: two promotions for ${ModelId}`);
      found.set(ModelId, promotionOf(words, date));
    }
  }
  return found;
}

// "Promotional Ultrafast pricing for GPT-6.2 Astra and Sol ends February 28, 2027 (Pacific time). Starting March 1,
// Ultrafast costs 6× the Standard rate for these models." The tier's table prints the promotion, and the price that
// follows it is that multiple of the model's Standard price.
function tierPromotions(page) {
  const found = new Map();
  for (const line of linesWith(page, /^Promotional \w+ pricing for /)) {
    const match = TIER_PROMOTION.exec(line);
    if (!match || !TIERS[match[1]] || match[1] !== match[7])
      throw new Error(`openai: unread tier promotion ${JSON.stringify(line)}`);
    const [, tierWord, version, names, ends, zone = '', starting, , times] = match;
    const start = dayAfter(isoDate(ends));
    const starts = `${starting}, ${start.slice(0, 4)}`;
    if (isoDate(starts) !== start) throw new Error(`openai: a gap in the ${tierWord} prices ${JSON.stringify(line)}`);
    for (const name of names.split(/, | and /)) {
      const key = `${TIERS[tierWord]} ${version.toLowerCase()}-${name.toLowerCase()}`;
      if (found.has(key)) throw new Error(`openai: two promotions for ${key}`);
      found.set(key, {
        times,
        promotion: { EffectiveEnd: start, Note: `${tierWord} promotional price, available through ${ends}${zone}.` },
        list: {
          EffectiveStart: start,
          Note: `${tierWord} list price, ${times} times the Standard rate starting ${starts}${zone}.`,
        },
      });
    }
  }
  return found;
}

const rateKey = (row) =>
  [row.ModelId, row.ContextTierMinInputTokens, row.ContextTierMaxInputTokens, row.TokenClass].join(' ');

// The page prints at least two places after the point, and so do the prices computed from it.
function inCents(price) {
  const [whole, fraction = ''] = price.split('.');
  return `${whole}.${fraction.padEnd(2, '0')}`;
}

// The rows that follow a tier's promotion, one for each promotional row.
function followingRows(rows, tierPromoted, priceRow) {
  const standard = new Map(rows.filter((row) => row.ServiceTier === 'standard').map((row) => [rateKey(row), row]));
  return [...tierPromoted].flatMap(([key, { times, list }]) => {
    const promotional = rows.filter((row) => `${row.ServiceTier} ${row.ModelId}` === key);
    if (promotional.length === 0) throw new Error(`openai: a promotion names ${key}, which no table prices`);
    return promotional.map((row) => {
      const base = standard.get(rateKey(row));
      if (!base) throw new Error(`openai: ${row.SkuPriceId} has no Standard price to follow it`);
      const { ModelId, ModelName, ModelStatus, ServiceTier, TokenClass } = row;
      const { ContextTierMinInputTokens, ContextTierMaxInputTokens } = row;
      return priceRow({
        ModelId,
        ModelName,
        ModelStatus,
        ServiceTier,
        ContextTierMinInputTokens,
        ContextTierMaxInputTokens,
        TokenClass,
        ListUnitPrice: inCents(multiplyDecimals(base.ListUnitPrice, times)),
        ...list,
      });
    });
  });
}

// A Category cell reads "Cyber — Trusted Access: [Daybreak](…)", sometimes after an anchor. Trusted access is limited access.
function categoryOf(cell) {
  const text = stripMarkup(cell.replace(/<[^>]*>/g, ''));
  const [name] = text.split(' — ');
  if (UNPRICED_CATEGORIES.has(name)) return null;
  if (!PRICED_CATEGORIES.has(name)) throw new Error(`openai: unknown category ${JSON.stringify(name)}`);
  return { ModelStatus: text.includes('Trusted Access') ? 'limited' : 'unstated' };
}

// The models of the rows the page files under its healthcare configurations.
const healthcareModels = (tables) => [
  ...new Set(
    tables
      .flatMap(({ rows }) => rows)
      .filter(({ Category = '' }) => Category.endsWith('Healthcare model configurations'))
      .map(({ Model }) => Model.replace(/ \(.*$/, '')),
  ),
];

// A row of a table without context columns can name its context range after the model id.
function modelRange(cell, threshold) {
  const [, ModelId, range] = requireMatch(cell, /^([\w.-]+)(?: \((short|long) context\))?$/, `model ${cell}`);
  if (range === 'short') return { ModelId, ContextTierMaxInputTokens: threshold };
  return range === 'long' ? { ModelId, ContextTierMinInputTokens: threshold } : { ModelId };
}

const COLUMN_CLASSES = CONTEXT_CLASSES.map(([column, TokenClass]) => [
  column[0].toUpperCase() + column.slice(1),
  TokenClass,
]);

export function parse(pages, factory) {
  const pricing = pages['openai-pricing'];
  const page = pricing.text;
  const lines = page.split('\n');
  const threshold = Number(
    requireMatch(
      page,
      /use \*\*Short\*\* for requests with up to ([\d,]+) input tokens, including cached input\. Above \1 input tokens, Long rates apply to all input and output tokens in that request\./,
      'context threshold',
    )[1].replaceAll(',', ''),
  );
  const tables = parseTables(page);
  const promoted = promotions(page, healthcareModels(tables));
  const tierPromoted = tierPromotions(page);

  const byId = new Map();
  const add = (fields) => {
    const tierPromotion = tierPromoted.get(`${fields.ServiceTier} ${fields.ModelId}`);
    if (tierPromotion && promoted.has(fields.ModelId))
      throw new Error(`openai: ${fields.ModelId} has two promotions in the ${fields.ServiceTier} tier`);
    const row = factory.price(pricing, { ...fields, ...(tierPromotion?.promotion ?? promoted.get(fields.ModelId)) });
    const seen = byId.get(row.SkuPriceId);
    if (seen && seen.ListUnitPrice !== row.ListUnitPrice) throw new Error(`openai: ${row.SkuPriceId} has two prices`);
    byId.set(row.SkuPriceId, row);
  };

  for (const table of tables) {
    const { section, tier } = locate(lines, table.line);
    if (!PRICED_SECTIONS.has(section)) continue;
    const isContextTable = table.header.includes('Short context input');
    for (const row of table.rows) {
      const category = row.Category === undefined ? { ModelStatus: 'unstated' } : categoryOf(row.Category);
      if (category === null) continue;
      if (isContextTable) {
        const ModelId = row.Model.replace(/ \(.*$/, '');
        const identity = { ModelId, ModelName: ModelId, ...category, ServiceTier: tier };
        for (const [column, TokenClass] of CONTEXT_CLASSES) {
          const short = moneyOf(row[`Short context ${column}`]);
          if (short !== null)
            add({ ...identity, ContextTierMaxInputTokens: threshold, TokenClass, ListUnitPrice: short });
          const long = moneyOf(row[`Long context ${column}`]);
          if (long !== null)
            add({ ...identity, ContextTierMinInputTokens: threshold, TokenClass, ListUnitPrice: long });
        }
      } else {
        const { ModelId, ...range } = modelRange(row.Model, threshold);
        const identity = { ModelId, ModelName: ModelId, ...range, ...category, ServiceTier: tier };
        for (const [column, TokenClass] of COLUMN_CLASSES) {
          const price = row[column] === undefined ? null : moneyOf(row[column]);
          if (price !== null) add({ ...identity, TokenClass, ListUnitPrice: price });
        }
      }
    }
  }

  const rows = [...byId.values()];
  for (const ModelId of promoted.keys()) {
    if (!rows.some((row) => row.ModelId === ModelId))
      throw new Error(`openai: a promotion names ${ModelId}, which no priced table lists`);
  }
  rows.push(...followingRows(rows, tierPromoted, (fields) => factory.price(pricing, fields)));

  const residencyDate = requireMatch(
    page,
    /Regional processing \(data residency\) adds 10% for models released on or after ([A-Z][a-z]+ \d+, \d{4})\. FedRAMP adds 10%\./,
    'data residency and FedRAMP uplifts',
  )[1];
  const capped = /FedRAMP adds 10%\. (For .+?, the total premium is 10% when both apply\.)/.exec(page);
  rows.push(
    factory.multiplier(pricing, {
      key: 'data-residency',
      ModifierKind: 'data_residency',
      RegionId: 'regional',
      Multiplier: '1.1',
      Condition: `Regional processing endpoints, for models released on or after ${residencyDate}. The page lists no release dates.`,
    }),
    factory.multiplier(pricing, {
      key: 'fedramp',
      ModifierKind: 'data_residency',
      RegionId: 'fedramp',
      Multiplier: '1.1',
      Condition: capped ? `FedRAMP endpoints. ${capped[1].replaceAll('\u2011', '-')}` : 'FedRAMP endpoints.',
    }),
  );

  const toolRows = tables.flatMap((table) => table.rows).filter((row) => row.Tool);
  const toolPrice = (details) => {
    const row = toolRows.find((candidate) => candidate.Details === details);
    return requireMatch(row?.Pricing ?? '', /^\$([\d.]+) \/ 1k calls/, details)[1];
  };
  rows.push(
    factory.fee(pricing, {
      key: 'web-search',
      FeeName: 'web_search',
      ListUnitPrice: toolPrice('Web search (incl. images)'),
      PricingUnit: '1000 Requests',
      Condition: 'Plus search content tokens at model rates.',
    }),
    factory.fee(pricing, {
      key: 'web-search-preview-non-reasoning',
      FeeName: 'web_search_preview_non_reasoning',
      ListUnitPrice: toolPrice('Web search preview (other models)'),
      PricingUnit: '1000 Requests',
      Condition: 'Search content tokens are free.',
    }),
    factory.fee(pricing, {
      key: 'file-search',
      FeeName: 'file_search',
      ListUnitPrice: toolPrice('Tool call'),
      PricingUnit: '1000 Requests',
      Condition: 'Responses API only.',
    }),
  );

  const reasoning = pages['openai-reasoning'];
  requireMatch(reasoning.text, /billed as \[output\s+tokens\]/, 'reasoning billing');
  rows.push(factory.reasoning(reasoning, { key: 'reasoning-tokens' }));

  // Schema 0.1 has no modifier kind for it.
  const privateInference = /\[Private Inference\]\([^)]*\) \(alpha\) adds (\d+)% to standard token rates\b/.exec(page);
  if (!privateInference && /Private Inference/.test(page)) throw new Error('openai: unread Private Inference terms');

  return {
    rows,
    omissions: [
      {
        item: 'cache_write_5m and cache_write_1h',
        reason:
          'OpenAI publishes 30-minute and 12-hour cache writes instead. Rows carry cache_write_30m and cache_write_12h.',
      },
      {
        item: 'Realtime, audio, image, transcription, GPT-Live, embedding, moderation and fine-tuning prices',
        reason: 'On the page, outside the text-token scope of the catalog.',
      },
      {
        item: 'Containers (Hosted Shell, Code Interpreter) and file search storage',
        reason: 'On the page, not modelled in schema 0.1.',
      },
      {
        item: 'Background request rates for the 2-hour and 8-hour completion windows',
        reason: 'Published as percentages below Standard for named models. Not modelled in schema 0.1.',
      },
      {
        item: 'Data-residency token prices and the list of models the uplift covers',
        reason: 'Published as a percentage with a release-date rule. The page names no release dates.',
      },
      ...(privateInference
        ? [
            {
              item: `Private Inference uplift of ${privateInference[1]}% on standard token rates`,
              reason: 'The page marks it alpha. Not modelled in schema 0.1.',
            },
          ]
        : []),
      {
        item: 'Amazon Bedrock and Microsoft Azure prices',
        reason: 'The page points to the cloud providers. Not read for this release.',
      },
      { item: 'Tool overhead tokens and tokenizer version', reason: 'Not on the page.' },
    ],
  };
}
