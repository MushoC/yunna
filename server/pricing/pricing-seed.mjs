// Public seed pricing catalog (USD per 1M tokens) for common LLM families.
// Users may override prices locally or enable consensus lookup from LiteLLM / models.dev / OpenRouter.
// Missing prices stay null (honest fallback: UI displays "—" instead of fabricating $0).

const ANTHROPIC_SOURCE = 'anthropic-public-seed'
const OPENAI_SOURCE = 'openai-public-seed'
const GEMINI_SOURCE = 'google-public-seed'
const DEEPSEEK_SOURCE = 'deepseek-public-seed'
const MOONSHOT_SOURCE = 'moonshot-public-seed'
const ZAI_SOURCE = 'zai-public-seed'

export const BUILTIN_MODEL_IDS = Object.freeze([
  'claude-opus-5-5',
  'claude-sonnet-5-5',
  'claude-haiku-5-5',
  'claude-fable-5-2',
  'claude-fable-5-1',
  'claude-sonnet-4-6',
  'claude-opus-4-6',
  'claude-haiku-4-5',
  'gpt-6.3-astra',
  'gpt-6.2-astra',
  'gpt-6-astra',
  'gpt-6.2-sol',
  'gpt-5',
  'gpt-5-mini',
  'gpt-5-codex',
  'gpt-4.1',
  'gpt-4o',
  'o3',
  'o4-mini',
  'gemini-4-carbon',
  'gemini-4-argon',
  'gemini-4-neon',
  'gemini-4-hydrogen',
  'gemini-3.8-flash',
  'gemini-2.5-pro',
  'gemini-2.5-flash',
  'deepseek-chat',
  'deepseek-reasoner',
  'deepseek-flash',
  'kimi-k3.1-pro',
  'kimi-k3',
  'kimi-k2',
])

export const PRICING_SEED = {
  schema_version: 1,
  note: 'USD per 1M tokens. Seed prices are public reference defaults; consensus refresh fills additional models.',
  prices: {
    // Anthropic Claude (5.x & 4.x families)
    'claude-fable-5-2': { price_per_mtoken: { input: 10, output: 50, cache_read: 0.25, cache_create: 20 }, source: ANTHROPIC_SOURCE },
    'claude-fable-5-1': { price_per_mtoken: { input: 10, output: 50, cache_read: 0.25, cache_create: 20 }, source: ANTHROPIC_SOURCE },
    'claude-opus-5-5': { price_per_mtoken: { input: 4, output: 20, cache_read: 0.2, cache_create: 8 }, source: ANTHROPIC_SOURCE },
    'claude-sonnet-5-5': { price_per_mtoken: { input: 2, output: 10, cache_read: 0.1, cache_create: 4 }, source: ANTHROPIC_SOURCE },
    'claude-haiku-5-5': { price_per_mtoken: { input: 0.8, output: 4, cache_read: 0.08, cache_create: 1.6 }, source: ANTHROPIC_SOURCE },
    'claude-opus-4-6': { price_per_mtoken: { input: 15, output: 75, cache_read: 1.5, cache_create: 18.75 }, source: ANTHROPIC_SOURCE },
    'claude-sonnet-4-6': { price_per_mtoken: { input: 3, output: 15, cache_read: 0.3, cache_create: 3.75 }, source: ANTHROPIC_SOURCE },
    'claude-opus-4-5': { price_per_mtoken: { input: 15, output: 75, cache_read: 1.5, cache_create: 18.75 }, source: ANTHROPIC_SOURCE },
    'claude-sonnet-4-5': { price_per_mtoken: { input: 3, output: 15, cache_read: 0.3, cache_create: 3.75 }, source: ANTHROPIC_SOURCE },
    'claude-haiku-4-5': { price_per_mtoken: { input: 1, output: 5, cache_read: 0.1, cache_create: 1.25 }, source: ANTHROPIC_SOURCE },
    'claude-3-7-sonnet': { price_per_mtoken: { input: 3, output: 15, cache_read: 0.3, cache_create: 3.75 }, source: ANTHROPIC_SOURCE },

    // OpenAI / Codex
    'gpt-6.3-astra': { price_per_mtoken: { input: 2.5, output: 15, cache_read: 0.25, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-6.2-astra': { price_per_mtoken: { input: 2.5, output: 15, cache_read: 0.25, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-6-astra': { price_per_mtoken: { input: 2.5, output: 15, cache_read: 0.25, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-6.2-sol': { price_per_mtoken: { input: 1.25, output: 10, cache_read: 0.125, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-5': { price_per_mtoken: { input: 1.25, output: 10, cache_read: 0.125, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-5-mini': { price_per_mtoken: { input: 0.25, output: 2, cache_read: 0.025, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-5-codex': { price_per_mtoken: { input: 1.25, output: 10, cache_read: 0.125, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-4.1': { price_per_mtoken: { input: 2, output: 8, cache_read: 0.5, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-4.1-mini': { price_per_mtoken: { input: 0.4, output: 1.6, cache_read: 0.1, cache_create: null }, source: OPENAI_SOURCE },
    'gpt-4o': { price_per_mtoken: { input: 2.5, output: 10, cache_read: 1.25, cache_create: null }, source: OPENAI_SOURCE },
    'o3': { price_per_mtoken: { input: 2, output: 8, cache_read: 0.5, cache_create: null }, source: OPENAI_SOURCE },
    'o4-mini': { price_per_mtoken: { input: 1.1, output: 4.4, cache_read: 0.275, cache_create: null }, source: OPENAI_SOURCE },

    // Google Gemini (thinking tiers share base model rate)
    'gemini-4-carbon': { price_per_mtoken: { input: 4, output: 20, cache_read: 0.2, cache_create: null }, source: GEMINI_SOURCE },
    'gemini-4-argon': { price_per_mtoken: { input: 4, output: 20, cache_read: 0.2, cache_create: null }, source: GEMINI_SOURCE },
    'gemini-4-neon': { price_per_mtoken: { input: 3, output: 15, cache_read: 0.15, cache_create: null }, source: GEMINI_SOURCE },
    'gemini-4-hydrogen': { price_per_mtoken: { input: 1.5, output: 7.5, cache_read: 0.15, cache_create: null }, source: GEMINI_SOURCE },
    'gemini-3.8-flash': { price_per_mtoken: { input: 0.75, output: 3.75, cache_read: 0.075, cache_create: null }, source: GEMINI_SOURCE },
    'gemini-2.5-pro': { price_per_mtoken: { input: 1.25, output: 10, cache_read: 0.3125, cache_create: null }, source: GEMINI_SOURCE },
    'gemini-2.5-flash': { price_per_mtoken: { input: 0.3, output: 2.5, cache_read: 0.075, cache_create: null }, source: GEMINI_SOURCE },

    // DeepSeek
    'deepseek-flash': { price_per_mtoken: { input: 0.3, output: 1.2, cache_read: 0.006, cache_create: null }, source: DEEPSEEK_SOURCE },
    'deepseek-chat': { price_per_mtoken: { input: 0.27, output: 1.1, cache_read: 0.07, cache_create: null }, source: DEEPSEEK_SOURCE },
    'deepseek-reasoner': { price_per_mtoken: { input: 0.55, output: 2.19, cache_read: 0.14, cache_create: null }, source: DEEPSEEK_SOURCE },

    // Moonshot / Kimi & Z.ai
    'kimi-k3.1-pro': { price_per_mtoken: { input: 0.6, output: 2.5, cache_read: 0.15, cache_create: null }, source: MOONSHOT_SOURCE },
    'kimi-k3': { price_per_mtoken: { input: 0.6, output: 2.5, cache_read: 0.15, cache_create: null }, source: MOONSHOT_SOURCE },
    'kimi-k2': { price_per_mtoken: { input: 0.6, output: 2.5, cache_read: 0.15, cache_create: null }, source: MOONSHOT_SOURCE },
    'kimi-for-coding': { price_per_mtoken: { input: 0.6, output: 2.5, cache_read: 0.15, cache_create: null }, source: MOONSHOT_SOURCE },
    'glm-5.3': { price_per_mtoken: { input: 1.4, output: 4.4, cache_read: 0.26, cache_create: null }, source: ZAI_SOURCE },
    'glm-5.3-flash': { price_per_mtoken: { input: 0.15, output: 0.5, cache_read: 0.03, cache_create: null }, source: ZAI_SOURCE },
  },
}
