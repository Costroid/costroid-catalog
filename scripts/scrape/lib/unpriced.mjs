import { KNOWN_UNPRICED } from '../known-unpriced.mjs';

const LITELLM_PROVIDER = { anthropic: 'anthropic', openai: 'openai', google: 'gemini' };
const TEXT_MODES = new Set(['chat', 'responses']);
const undated = (id) => id.replace(/-(?:\d{4}-\d{2}-\d{2}|\d{8})$/, '');

// The text models LiteLLM's map prices and a release does not, by provider. The map only names them: it is never the
// source of a price. A fine-tuned model, a model past the day the map says it is withdrawn, and a dated snapshot of a
// model the release prices are left out, and so is each model a person has read and listed as left out on purpose.
export function unpricedModels(sheets, litellm, on, known = KNOWN_UNPRICED) {
  return Object.entries(LITELLM_PROVIDER).flatMap(([provider, listedAs]) => {
    const sheet = sheets.find(({ Provider }) => Provider === provider);
    if (!sheet) throw new Error(`the release has no ${provider} sheet`);
    const entries = Object.entries(litellm).filter(([, entry]) => entry.litellm_provider === listedAs);
    if (entries.length === 0) throw new Error(`the map lists no ${provider} model`);
    const priced = new Set(
      sheet.rows.filter(({ RowType }) => RowType === 'unit_price').map(({ ModelId }) => undated(ModelId)),
    );
    const readAndLeftOut = known[provider] ?? {};
    const found = entries
      .filter(
        ([, entry]) =>
          TEXT_MODES.has(entry.mode) &&
          entry.input_cost_per_token > 0 &&
          !(entry.deprecation_date && entry.deprecation_date <= on),
      )
      .map(([name]) => name.replace(/^gemini\//, ''))
      .filter(
        (id) =>
          !id.startsWith('ft:') && !priced.has(undated(id)) && !(id in readAndLeftOut || undated(id) in readAndLeftOut),
      );
    return [...new Set(found)].sort().map((model) => ({ provider, model }));
  });
}
