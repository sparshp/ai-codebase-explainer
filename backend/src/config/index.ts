import dotenv from 'dotenv'
dotenv.config()

function requireEnv(key: string): string {
  const val = process.env[key]
  if (!val) throw new Error(`Missing required env var: ${key}`)
  return val
}

/**
 * Read an env var that must be one of `allowed`. An unknown value used to fall
 * through silently to Ollama (e.g. EMBED_PROVIDER=gemini on an old build), so
 * fail at startup with a clear message instead.
 */
function oneOf<T extends string>(key: string, allowed: readonly T[], fallback: T): T {
  const raw = process.env[key]?.trim().toLowerCase()
  if (!raw) return fallback
  if (!(allowed as readonly string[]).includes(raw)) {
    throw new Error(`Invalid ${key}="${process.env[key]}". Expected one of: ${allowed.join(', ')}`)
  }
  return raw as T
}

const nodeEnv = process.env.NODE_ENV || 'development'
const isProd  = nodeEnv === 'production'

function normalizeChromaUrl(raw: string): string {
  let url = raw.trim().replace(/^["']|["']$/g, '')

  if (!url.includes('://')) {
    // Blueprint hostport e.g. "codeexplainer-chroma:8000" — free tier has no private net
    const host = url.split(':')[0]
    if (host !== 'localhost' && host !== '127.0.0.1') {
      url = `https://${host}.onrender.com`
    } else {
      url = `http://${url}`
    }
  }

  return url.replace(/\/$/, '')
}

/** Accept plain rediss:// URLs or accidental redis-cli paste from Upstash. */
function normalizeRedisUrl(raw: string): string {
  let url = raw.trim().replace(/^["']|["']$/g, '')

  // Strip: redis-cli --tls -u <url>
  const cliMatch = url.match(/redis(?:s)?:\/\/\S+/)
  if (cliMatch) url = cliMatch[0]

  // Upstash requires TLS — upgrade redis:// → rediss://
  if (url.startsWith('redis://') && /upstash\.io/i.test(url)) {
    url = 'rediss://' + url.slice('redis://'.length)
  }

  return url
}

export const config = {
  port:              parseInt(process.env.PORT || '3000'),
  nodeEnv,
  isProd,
  databaseUrl:       requireEnv('DATABASE_URL'),
  // Optional — app runs without Redis (see config/redis.ts)
  redisUrl:          process.env.REDIS_URL?.trim() ? normalizeRedisUrl(process.env.REDIS_URL) : null,
  chromaUrl:         normalizeChromaUrl(process.env.CHROMA_URL || 'http://localhost:8000'),
  frontendUrl:       process.env.FRONTEND_URL || 'http://localhost:5173',

  // Embeddings — ollama (local), cloudflare / gemini (cloud, free tiers), mistral / huggingface (cloud, paid)
  embedProvider:     oneOf('EMBED_PROVIDER', ['ollama', 'cloudflare', 'gemini', 'mistral', 'huggingface'] as const, isProd ? 'gemini' : 'ollama'),
  ollamaUrl:         process.env.OLLAMA_URL || 'http://localhost:11434',
  ollamaEmbedModel:  process.env.OLLAMA_EMBED_MODEL || 'nomic-embed-text',
  hfApiKey:          process.env.HF_API_KEY || '',
  // Nomic often returns 400 on HF serverless — use a widely supported 768-d model
  hfEmbedModel:      process.env.HF_EMBED_MODEL || 'sentence-transformers/all-mpnet-base-v2',
  embedDim:          parseInt(process.env.EMBED_DIM || '768'),
  geminiApiKey:      process.env.GEMINI_API_KEY || process.env.GOOGLE_API_KEY || '',
  geminiEmbedModel:  process.env.GEMINI_EMBED_MODEL || 'gemini-embedding-001',
  // Texts per batchEmbedContents call. Small batches stay under the free-tier tokens/minute limit.
  geminiEmbedBatch:  Math.min(100, Math.max(1, parseInt(process.env.GEMINI_EMBED_BATCH || '20'))),
  cloudflareAccountId: process.env.CLOUDFLARE_ACCOUNT_ID?.trim() || '',
  cloudflareApiToken:  process.env.CLOUDFLARE_API_TOKEN?.trim() || '',
  // Workers AI model; bge-m3 is the cheapest per token (≈9M tokens/day on the free 10k Neurons)
  cloudflareEmbedModel: process.env.CLOUDFLARE_EMBED_MODEL?.trim() || '@cf/baai/bge-m3',
  mistralApiKey:     process.env.MISTRAL_API_KEY || '',
  // codestral-embed is trained for code; mistral-embed is the general-purpose model (fixed 1024 dims)
  mistralEmbedModel: process.env.MISTRAL_EMBED_MODEL || 'codestral-embed',
  // Max texts per /v1/embeddings call (also capped by a character budget per request)
  mistralEmbedBatch: Math.min(128, Math.max(1, parseInt(process.env.MISTRAL_EMBED_BATCH || '32'))),

  ollamaLlmModel:    process.env.OLLAMA_LLM_MODEL || 'llama3.2',
  jwtSecret:         requireEnv('JWT_SECRET'),
  jwtAccessExpiry:   process.env.JWT_ACCESS_EXPIRY || '15m',
  jwtRefreshExpiry:  process.env.JWT_REFRESH_EXPIRY || '7d',
  githubToken:       process.env.GITHUB_TOKEN || '',

  llmProvider:       oneOf('LLM_PROVIDER', ['ollama', 'groq'] as const, isProd ? 'groq' : 'ollama'),
  groqApiKey:        process.env.GROQ_API_KEY || '',
  // llama-3.1-8b-instant shut down for free/dev tiers (Aug 2026) → openai/gpt-oss-20b
  groqLlmModel:      process.env.GROQ_LLM_MODEL || 'openai/gpt-oss-20b',

  enableRerank:      process.env.ENABLE_RERANK === 'true',
  maxExpandedQueries: parseInt(process.env.MAX_EXPANDED_QUERIES || '1'),
  maxContextTokens:  parseInt(process.env.MAX_CONTEXT_TOKENS || '2500'),
}

// Fail fast if the chosen cloud provider has no key (otherwise every ingest/chat fails later)
const requiredKeys: Array<[needed: boolean, key: string, present: boolean, setting: string]> = [
  [config.embedProvider === 'gemini',      'GEMINI_API_KEY', !!config.geminiApiKey, 'EMBED_PROVIDER=gemini'],
  [config.embedProvider === 'cloudflare',  'CLOUDFLARE_ACCOUNT_ID', !!config.cloudflareAccountId, 'EMBED_PROVIDER=cloudflare'],
  [config.embedProvider === 'cloudflare',  'CLOUDFLARE_API_TOKEN',  !!config.cloudflareApiToken,  'EMBED_PROVIDER=cloudflare'],
  [config.embedProvider === 'mistral',     'MISTRAL_API_KEY', !!config.mistralApiKey, 'EMBED_PROVIDER=mistral'],
  [config.embedProvider === 'huggingface', 'HF_API_KEY',     !!config.hfApiKey,     'EMBED_PROVIDER=huggingface'],
  [config.llmProvider   === 'groq',        'GROQ_API_KEY',   !!config.groqApiKey,   'LLM_PROVIDER=groq'],
]
for (const [needed, key, present, setting] of requiredKeys) {
  if (needed && !present) throw new Error(`${key} is required when ${setting}`)
}

/** Allowed browser origins for CORS (dev + deployed frontend). */
export function corsOrigins(): string[] {
  const origins = new Set<string>([
    'http://localhost:5173',
    'http://localhost:5174',
    'http://localhost:5175',
    'http://localhost:3000',
    'http://localhost:3001',
  ])

  if (config.frontendUrl) origins.add(config.frontendUrl.replace(/\/$/, ''))

  const extra = process.env.CORS_ORIGINS?.split(',').map(s => s.trim()).filter(Boolean) || []
  extra.forEach(o => origins.add(o.replace(/\/$/, '')))

  return [...origins]
}
