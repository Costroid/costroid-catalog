const SOL_UPLIFT = "OpenRouter is 1.1 times OpenAI's figure. The sheet keeps the global rate OpenAI's page prints.";
const routed = (model, successor) =>
  `Google routes ${model} to ${successor} from December 1, 2026 and bills it at ${successor} rates. LiteLLM lists the earlier rate of ${model}.`;
const ROUTED_PRO = routed('gemini-2.5-pro', 'gemini-3.8-flash');
const ROUTED_FLASH = routed('gemini-2.5-flash', 'gemini-3.5-flash-lite');
const COPILOT_SOL =
  "Copilot's page prints the rate of OpenAI's promotion, which OpenAI's page ended on November 30, 2026. The sheet keeps Copilot's figure.";
const CURSOR_GEMINI_4 =
  "Cursor's page prints the rate Google's page states through November 30, 2026. The sheet keeps Cursor's figure.";
const ROUNDED_OLDER = (price) =>
  `OpenAI's page printed ${price} while it listed the model. OpenRouter lists the same figure rounded to two decimal places.`;
const noted = (ids, note) => Object.fromEntries(ids.map((id) => [id, note]));
const classes = (prefix, scopes, tokenClasses, suffix = '') =>
  scopes.flatMap((scope) => tokenClasses.map((tokenClass) => `${prefix}:${scope}:${tokenClass}${suffix}`));
const FROM_DECEMBER = ':from-2026-12-01';

export const NOTES = {
  'openai:gpt-4.1-nano:global:standard:all:cache_read':
    'OpenAI prints $0.025. OpenRouter lists the same figure rounded to two decimal places.',
  'openai:gpt-5-mini:global:standard:all:cache_read': ROUNDED_OLDER('$0.025'),
  'openai:gpt-5-nano:global:standard:all:cache_read': ROUNDED_OLDER('$0.005'),
  'openai:gpt-5.4:global:batch:to-272000:cache_read':
    "OpenAI prints $0.13, and half of its standard cached price, $0.25, is $0.125. The sheet keeps the page's digits.",
  'openai:gpt-5.6-sol:global:standard:to-272000:input_uncached': SOL_UPLIFT,
  'openai:gpt-5.6-sol:global:standard:over-272000:input_uncached': SOL_UPLIFT,
  'openai:gpt-5.6-sol:global:standard:to-272000:output': SOL_UPLIFT,
  'openai:gpt-5.6-sol:global:standard:over-272000:output': SOL_UPLIFT,
  'openai:gpt-5.6-sol:global:standard:to-272000:cache_read': SOL_UPLIFT,
  'openai:gpt-5.6-sol:global:standard:over-272000:cache_read': SOL_UPLIFT,
  'openai:gpt-5.6-sol:global:standard:to-272000:cache_write_30m': SOL_UPLIFT,
  'openai:gpt-5.6-sol:global:standard:over-272000:cache_write_30m': SOL_UPLIFT,
  'google:gemini-3.8-flash:global:standard:all:input_uncached':
    "OpenRouter is 1.1 times Google's figure. Google's page states no such uplift.",
  'google:gemini-3.8-flash:global:standard:all:output':
    "OpenRouter is 1.1 times Google's figure. Google's page states no such uplift.",
  'google:gemini-3.8-flash:global:standard:all:cache_read':
    "OpenRouter is 1.1 times Google's figure. Google's page states no such uplift.",
  'google:gemini-3.5-flash-lite:global:batch:all:cache_read':
    "Google prints $0.02, and half of its standard cached price, $0.03, is $0.015. The sheet keeps the page's digits.",
  'cursor:gemini-3.6-flash:global:standard:all:input_uncached':
    'Cursor shows the rate Google schedules from January 1, 2027.',
  'cursor:gemini-3.6-flash:global:standard:all:cache_read':
    'Cursor shows the rate Google schedules from January 1, 2027.',
  'cursor:gemini-3.6-flash:global:standard:all:output': 'Cursor shows the rate Google schedules from January 1, 2027.',
  ...noted(
    classes(
      'google:gemini-2.5-pro:global',
      ['standard:all', 'batch:all', 'flex:all', 'priority:all'],
      ['input_uncached', 'output', 'cache_read'],
      FROM_DECEMBER,
    ),
    ROUTED_PRO,
  ),
  ...noted(
    classes('google:gemini-2.5-flash:global', ['batch:all', 'flex:all', 'priority:all'], ['cache_read'], FROM_DECEMBER),
    ROUTED_FLASH,
  ),
  ...noted(
    classes(
      'github-copilot:gpt-5.6-sol:global:standard',
      ['to-272000', 'over-272000'],
      ['input_uncached', 'cache_read', 'cache_write_unspecified', 'output'],
    ),
    COPILOT_SOL,
  ),
  ...noted(
    [
      ...classes('cursor:gemini-4-argon:global', ['standard:all'], ['input_uncached', 'cache_read', 'output']),
      ...classes(
        'cursor:gemini-4-carbon:global',
        ['standard:all'],
        ['input_uncached', 'cache_read', 'output'],
        FROM_DECEMBER,
      ),
    ],
    CURSOR_GEMINI_4,
  ),
};
