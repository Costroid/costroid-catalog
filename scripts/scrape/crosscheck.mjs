import { readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { buildCrosscheck } from './lib/crosscheck.mjs';
import { buildSheets, carriedFrom, CATALOG_VERSION, loadPages, loadSources, ROOT, TESTDATA } from './lib/sheets.mjs';

const sources = loadSources();
const snapshot = (id) =>
  JSON.parse(readFileSync(join(TESTDATA, sources.find((source) => source.id === id).file), 'utf8'));
const pages = loadPages();
const { sheets } = buildSheets(pages);
const { markdown, lite, router, resold } = buildCrosscheck({
  sheets: sheets.filter(({ Provider }) => !carriedFrom(Provider, pages)),
  carried: sheets.filter(({ Provider }) => carriedFrom(Provider, pages)),
  litellm: snapshot('litellm-map'),
  openrouter: snapshot('openrouter-listing'),
  sources,
  version: CATALOG_VERSION,
});
writeFileSync(join(ROOT, 'reports', `${CATALOG_VERSION}-crosscheck.md`), markdown);
console.log(`LiteLLM disagreements: ${lite.disagreements.length}`);
console.log(`OpenRouter disagreements: ${router.disagreements.length}`);
console.log(`Reseller disagreements: ${resold.rows.length}`);
