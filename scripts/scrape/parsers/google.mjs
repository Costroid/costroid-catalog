import { dayAfter, isoDate, sections, stripMarkup } from '../lib/markdown.mjs';

export const META = { sheet: 'google', serviceProviderName: 'Google' };

// A model that generates audio, images, video or vectors, or a section that prices no model. Genie streams video
// worlds and bills mostly at its video rate, so its text rates alone would price it too low.
const NOT_TEXT_MODEL =
  /Live|Translate|Transcribe|TTS|Image|Banana|Lyria|Embedding|Robotics|Omni|Genie|Gemma|Pricing for|Notes/;
const TIERS = { Standard: 'standard', Batch: 'batch', Flex: 'flex', Priority: 'priority', Contributor: 'contributor' };
const STORAGE_UNIT = '1000000 Token-Hours';
const DATE = '([A-Z][a-z]+ \\d{1,2}, \\d{4})';

function schedule(words) {
  const through = new RegExp(`through ${DATE}`).exec(words);
  if (through) return { EffectiveEnd: dayAfter(isoDate(through[1])) };
  const starting = new RegExp(`starting ${DATE}`).exec(words);
  return starting ? { EffectiveStart: isoDate(starting[1]) } : {};
}

function context(words) {
  const under = /prompts <= (\d+)k/.exec(words);
  if (under) return { ContextTierMaxInputTokens: Number(under[1]) * 1000 };
  const over = /prompts > (\d+)k/.exec(words);
  return over ? { ContextTierMinInputTokens: Number(over[1]) * 1000 } : {};
}

const KNOWN_QUALIFIER =
  /^(?:,? ?\(?text(?: \/ image)?(?: \/ video)?(?: \/ audio)?\)?|, prompts <= \d+k(?: tokens)?|, prompts > \d+k(?: tokens)?|\/ 1,000,000 tokens per hour \(storage price\)(?: (?:through|starting) .*)?|(?:through|starting) .*|Implicit caching only.*|)$/;

// One cell can hold several prices: dated steps, prompt-length tiers, modalities and a storage price.
export function readPriceCell(cell) {
  const pieces = cell.trim().split('$').slice(1);
  const found = [];
  for (const piece of pieces) {
    const [, amount, rest] = /^(\d+(?:\.\d+)?)\s*(.*)$/s.exec(piece);
    const qualifier = rest.trim().replace(/\.$/, '');
    if (qualifier.startsWith('(audio)') || qualifier.startsWith('(video)')) continue;
    if (!KNOWN_QUALIFIER.test(qualifier))
      throw new Error(`google: unread qualifier ${JSON.stringify(qualifier)} in ${JSON.stringify(cell)}`);
    found.push({
      amount,
      storage: qualifier.includes('storage price'),
      ...schedule(qualifier),
      ...context(qualifier),
    });
  }
  return found;
}

const plainHeading = (heading) =>
  stripMarkup(heading.replace(/\{#[^}]*\}/g, ''))
    .replace(/[^\x20-\x7E]/g, '')
    .trim();

// The ids sit in one italic run of links under the heading, which can wrap over several lines.
const idsOf = (body) => {
  const run = /^\s*\*\[[\s\S]*?\)\*$/m.exec(body);
  if (!run) throw new Error(`google: no model id in ${body.slice(0, 80)}`);
  return [...run[0].matchAll(/`([a-z0-9.-]+)`/g)].map((match) => match[1]);
};

// A callout is a run of "> " lines that opens with its kind in bold: "> **Warning:** Gemini 2.5 Pro is ...".
function calloutsOf(body) {
  return (body.match(/^>.*(?:\n>.*)*/gm) ?? []).map((block) => {
    const words = block.replace(/^> ?/gm, '').replace(/\s+/g, ' ').trim();
    const [, kind = null, text] = /^(?:\*\*(\w+):\*\* ?)?(.*)$/.exec(words);
    return { kind, text };
  });
}

const isDeprecated = (body) =>
  calloutsOf(body).some(({ kind, text }) => kind === 'Warning' && /\bdeprecated\b/.test(text));

const ID = '([a-z0-9.-]+)';
const LINK = '\\[[^\\]]*\\]\\([^)]*\\)';
const BILLED_AT = `\\[[^\\]]*\\]\\(/docs/pricing#${ID}\\)\\.`;
// Two wordings. The first dates the route itself. The second dates the end of AI Studio selection, and the
// section's own text dates the route.
const ROUTE_DATED = new RegExp(
  `Effective ${DATE}, all API requests to \`${ID}\` will automatically route to [^\`]*\`${ID}\`[^\`]*? and be billed at ${BILLED_AT}`,
);
const ROUTE_AFTER_STUDIO = new RegExp(
  `Effective ${DATE}, it will no longer be available to select in Google AI Studio\\. API requests to \`${ID}\` will automatically route to \\[[^\\]]*\`${ID}\`[^\\]]*\\]\\([^)]*\\) at ${BILLED_AT}`,
);
const ROUTE_STARTS = new RegExp(
  `Starting ${DATE}, requests automatically route to \\[[^\\]]*\\]\\(/docs/pricing#${ID}\\)\\.`,
);
const DEPRECATION = new RegExp(
  `^[^\`]*\\(\`${ID}\`\\) is \\[deprecated\\]\\([^)]*\\)(?: and is no longer available to select in Google AI Studio)?\\.`,
);
const SUGGESTION = new RegExp(`For [^.]*, consider ${LINK}\\.`);
const NOT_TRANSFERRED = new RegExp(
  `\\[([A-Z][a-z]+) Tier\\]\\([^)]*\\) eligibility is managed separately and does not transfer automatically through the redirect\\.`,
);

function readRoute(words, body, ModelName) {
  const dated = ROUTE_DATED.exec(words);
  if (dated) {
    const [sentence, date, from, to, billedAs] = dated;
    return { sentence, date, from, to, billedAs };
  }
  const afterStudio = ROUTE_AFTER_STUDIO.exec(words);
  if (!afterStudio) return null;
  const [sentence, studioDate, from, to, billedAs] = afterStudio;
  const starts = ROUTE_STARTS.exec(body.replace(/\s+/g, ' '));
  if (!starts) throw new Error(`google: ${ModelName} states no day its requests route to ${to}`);
  if (starts[1] !== studioDate || starts[2] !== to)
    throw new Error(
      `google: ${ModelName} routes to ${starts[2]} from ${starts[1]}, its notice to ${to} from ${studioDate}`,
    );
  return { sentence, date: studioDate, from, to, billedAs };
}

// A callout can say that requests to a model id route to another model and bill at its rates from a date,
// and that a tier does not pass through the route. Every sentence of a callout that routes is read, or the build stops.
function reroutesIn(body, ids, ModelName) {
  const routes = [];
  for (const { text: words } of calloutsOf(body)) {
    if (!/\broute\b/.test(words)) continue;
    const route = readRoute(words, body, ModelName);
    if (!route) throw new Error(`google: unread reroute under ${ModelName}: ${JSON.stringify(words)}`);
    const { sentence, date, from, to, billedAs } = route;
    if (!ids.includes(from)) throw new Error(`google: ${ModelName} reroutes ${from}, which it does not list`);
    if (billedAs !== to) throw new Error(`google: ${from} routes to ${to} but bills at ${billedAs}`);
    const kept = NOT_TRANSFERRED.exec(words);
    const tier = kept && TIERS[kept[1]];
    if (kept && !tier) throw new Error(`google: ${ModelName} names an unknown tier ${kept[1]} in its reroute`);
    const unread = [DEPRECATION, SUGGESTION, NOT_TRANSFERRED]
      .reduce((rest, pattern) => rest.replace(pattern, ''), words.replace(sentence, ''))
      .trim();
    if (unread !== '')
      throw new Error(`google: unread sentence in the reroute under ${ModelName}: ${JSON.stringify(unread)}`);
    routes.push({
      from,
      to,
      date: isoDate(date),
      Note: stripMarkup(sentence).replaceAll('`', ''),
      untransferred: new Map(kept ? [[tier, stripMarkup(kept[0])]] : []),
    });
  }
  return routes;
}

const PROVENANCE = new Set([
  'RowType',
  'SkuPriceId',
  'ServiceProviderName',
  'SourceUrl',
  'RetrievalDate',
  'SourceSha256',
]);
const fieldsOf = (row) => Object.fromEntries(Object.entries(row).filter(([field]) => !PROVENANCE.has(field)));
const endsAfter = ({ EffectiveEnd }, date) => EffectiveEnd === null || EffectiveEnd > date;

// A tier the route does not carry: the notice says it does not transfer, or the successor has no price in it.
// Its rows end on the reroute date with nothing after them, so the sheet's fallback prices the tier from then.
const unpricedNote = (route, tier) =>
  [route.Note, route.untransferred.get(tier), `The page names no price for the ${tier} tier from ${route.date}.`]
    .filter(Boolean)
    .join(' ');

// A rerouted model's rows end on the reroute date. From that date its id is priced at every row of the
// successor that holds after it, tier by tier, each starting no earlier than the reroute.
function reroute(rows, routes, pricing, factory) {
  const routeOf = new Map(routes.map((route) => [route.from, route]));
  for (const { from, to } of routes) {
    if (routeOf.has(to)) throw new Error(`google: ${from} routes to ${to}, which routes again`);
    if (!rows.some(({ ModelId }) => ModelId === to))
      throw new Error(`google: ${from} routes to ${to}, which has no price`);
  }
  const lastRow = new Map(rows.map(({ ModelId }, at) => [ModelId, at]));
  const result = [];
  rows.forEach((row, at) => {
    const route = routeOf.get(row.ModelId);
    if (!route) {
      result.push(row);
      return;
    }
    const successor = rows.filter(
      (candidate) =>
        candidate.ModelId === route.to &&
        endsAfter(candidate, route.date) &&
        !route.untransferred.has(candidate.ServiceTier),
    );
    if (row.EffectiveStart < route.date) {
      const EffectiveEnd = endsAfter(row, route.date) ? route.date : row.EffectiveEnd;
      const followed =
        EffectiveEnd !== route.date || successor.some(({ ServiceTier }) => ServiceTier === row.ServiceTier);
      const Note = followed ? route.Note : unpricedNote(route, row.ServiceTier);
      result.push(factory.price(pricing, { ...fieldsOf(row), EffectiveEnd, Note }));
    }
    if (lastRow.get(row.ModelId) !== at) return;
    for (const rate of successor) {
      result.push(
        factory.price(pricing, {
          ...fieldsOf(rate),
          ModelId: row.ModelId,
          ModelName: row.ModelName,
          ModelStatus: row.ModelStatus,
          EffectiveStart: rate.EffectiveStart > route.date ? rate.EffectiveStart : route.date,
          Note: route.Note,
        }),
      );
    }
  });
  return result;
}

// The page prints each table as HTML, one cell over several lines.
function htmlTable(source) {
  const [header, ...body] = [...source.matchAll(/<tr>([\s\S]*?)<\/tr>/g)].map(([, row]) =>
    [...row.matchAll(/<t[hd]>([\s\S]*?)<\/t[hd]>/g)].map(([, cell]) => cell.replace(/\s+/g, ' ').trim()),
  );
  for (const cells of body) {
    if (cells.length !== header.length)
      throw new Error(`google: a row of ${cells.length} cells under ${header.length} columns: ${cells[0]}`);
  }
  return { header, rows: body.map((cells) => Object.fromEntries(header.map((name, at) => [name, cells[at]]))) };
}

// Each table stands under a line holding its tier's name alone. A callout can stand between the two.
function tierTables(body) {
  const parts = body.split(/<table>([\s\S]*?)<\/table>/);
  const tables = [];
  for (let at = 1; at < parts.length; at += 2) {
    const names = parts[at - 1].match(/^[A-Z][a-z]+$/gm) ?? [];
    if (names.length !== 1)
      throw new Error(`google: a table under ${names.length} tier names in ${body.trim().slice(0, 80)}`);
    tables.push({ tierName: names[0], table: htmlTable(parts[at]) });
  }
  if (tables.length === 0) throw new Error(`google: no table in ${body.trim().slice(0, 80)}`);
  return tables;
}

const paidColumn = ({ header }) => {
  const column = header.find((name) => name.startsWith('Paid Tier'));
  if (!column) throw new Error(`google: no paid column in ${header.join(' | ')}`);
  return column;
};

const CACHE_WRITES =
  /Starting ([A-Z][a-z]+ \d{1,2}, \d{4}), cache writes on all Gemini 4 models cost ([\d.]+)x your service tier's base input rate\./;

// The page dates a price for cache writes that no table prints yet.
function cacheWriteOmission(text) {
  const notice = calloutsOf(text).find((callout) => /\bcache writes\b.*\bcost\b/.test(callout.text));
  if (!notice) return [];
  const stated = CACHE_WRITES.exec(notice.text);
  if (!stated) throw new Error(`google: unread cache write terms ${JSON.stringify(notice.text)}`);
  return [
    {
      item: `Cache writes on Gemini 4 models at ${stated[2]} times the input price from ${isoDate(stated[1])}`,
      reason: 'The notice does not list the models it covers, and no table prints the price.',
    },
  ];
}

export function parse(pages, factory) {
  const pricing = pages['google-pricing'];
  const rows = [];
  const omittedHeadings = [];
  const thinkingIncluded = new Set();
  const thinkingUnstated = new Set();
  const routes = [];

  for (const { heading, body } of sections(pricing.text, 2)) {
    if (NOT_TEXT_MODEL.test(heading)) {
      if (!/Pricing for|Notes/.test(heading)) omittedHeadings.push(plainHeading(heading));
      continue;
    }
    const ids = idsOf(body);
    const ModelName = plainHeading(heading);
    const ModelStatus = isDeprecated(body) ? 'deprecated' : /Preview/.test(heading) ? 'preview' : 'unstated';
    routes.push(...reroutesIn(body, ids, ModelName));
    for (const { tierName, table } of tierTables(body)) {
      const ServiceTier = TIERS[tierName];
      if (!ServiceTier) throw new Error(`google: unknown tier ${tierName} under ${ModelName}`);
      const paid = paidColumn(table);
      for (const row of table.rows) {
        const label = row[table.header[0]];
        const TokenClass = /^Input price/.test(label)
          ? 'input_uncached'
          : /^Output price/.test(label)
            ? 'output'
            : /^Context caching price/.test(label)
              ? 'cache_read'
              : null;
        if (!TokenClass) continue;
        if (TokenClass === 'output') {
          const statement = label.includes('thinking') ? thinkingIncluded : thinkingUnstated;
          for (const id of ids) statement.add(id);
        }
        for (const { amount, storage, ...scope } of readPriceCell(row[paid])) {
          for (const ModelId of ids) {
            rows.push(
              factory.price(pricing, {
                ModelId,
                ModelName,
                ModelStatus,
                ServiceTier,
                ...scope,
                ...(storage ? { TokenClass: 'cache_storage', PricingUnit: STORAGE_UNIT } : { TokenClass }),
                ListUnitPrice: amount,
              }),
            );
          }
        }
      }
    }
  }

  const priced = reroute(rows, routes, pricing, factory);
  if (thinkingIncluded.size === 0) throw new Error('google: no output row says thinking tokens are included');
  priced.push(factory.reasoning(pricing, { key: 'thinking-tokens', AppliesToModels: [...thinkingIncluded] }));

  return {
    rows: priced,
    omissions: [
      {
        item: omittedHeadings.join('; '),
        reason: 'On the page, outside the text-token scope of the catalog.',
      },
      ...[...thinkingUnstated].map((id) => ({
        item: `reasoning billing for ${id}`,
        reason: 'Its output row does not say thinking tokens are included.',
      })),
      {
        item: 'Audio and video input rates inside text models',
        reason: 'On the page, outside the text-token scope of the catalog.',
      },
      {
        item: 'cache_write_5m and cache_write_1h',
        reason: 'The page publishes a context caching read price and an hourly storage price, no write price.',
      },
      ...cacheWriteOmission(pricing.text),
      {
        item: 'Grounding, Maps and other tool prices',
        reason: 'On the page with per-generation free allowances. Not modelled in schema 0.1.',
      },
      { item: 'Fast mode', reason: 'The page has no tier by that name. Priority rows carry the page’s own word.' },
      { item: 'Data-residency prices', reason: 'Not on the page.' },
      {
        item: 'Gemini Enterprise Agent Platform prices',
        reason: 'The page says they may differ and points elsewhere. Not read for this release.',
      },
      { item: 'Tool overhead tokens and tokenizer version', reason: 'Not on the page.' },
    ],
  };
}
