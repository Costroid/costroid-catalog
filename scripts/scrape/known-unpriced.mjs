// The text models LiteLLM's map prices and the sheets leave out, each with its reason. A model that is not here and
// has no price in the newest release fails the watch.
const NOT_ON_PAGE = "The provider's pricing page of 2026-12-21 does not name it.";
const OUT_OF_SCOPE = 'On the pricing page, outside the text-token scope of the catalog.';

export const KNOWN_UNPRICED = {
  anthropic: {
    'claude-mythos-preview': 'On the model status page, with no row on the pricing page.',
  },
  openai: {
    'daybreak-blue-latest': NOT_ON_PAGE,
    'daybreak-red-latest': NOT_ON_PAGE,
    'gpt-4o-audio-preview': NOT_ON_PAGE,
    'gpt-4o-mini-audio-preview': NOT_ON_PAGE,
    'gpt-5.6': NOT_ON_PAGE,
    'gpt-audio': OUT_OF_SCOPE,
    'gpt-audio-1.5': OUT_OF_SCOPE,
    'gpt-audio-mini': OUT_OF_SCOPE,
    'gpt-daybreak-blue-latest': NOT_ON_PAGE,
    'gpt-daybreak-red-latest': NOT_ON_PAGE,
  },
  google: {
    'deep-research-max-preview-04-2026': NOT_ON_PAGE,
    'deep-research-preview-04-2026': NOT_ON_PAGE,
    'gemini-2.5-pro-preview-tts': OUT_OF_SCOPE,
    'gemini-3.5-flash': NOT_ON_PAGE,
    'gemini-3.7-flash': NOT_ON_PAGE,
    'gemini-exp-1206': NOT_ON_PAGE,
    'gemini-flash-latest': NOT_ON_PAGE,
    'gemini-flash-lite-latest': NOT_ON_PAGE,
    'gemini-gemma-2-27b-it': NOT_ON_PAGE,
    'gemini-gemma-2-9b-it': NOT_ON_PAGE,
    'gemini-omni-1.2-flash': OUT_OF_SCOPE,
    'gemini-pro-latest': NOT_ON_PAGE,
    'gemini-robotics-er-2-preview': OUT_OF_SCOPE,
    'gemini-robotics-er-2-streaming-preview': OUT_OF_SCOPE,
    'genie-4': OUT_OF_SCOPE,
  },
};
