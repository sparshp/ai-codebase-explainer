import axios from 'axios'
import { config } from '@config/index'
import { logger } from '@utils/logger'
import { sleep } from '@utils/sleep'

function l2Normalize(vec: number[]): number[] {
  const norm = Math.sqrt(vec.reduce((s, v) => s + v * v, 0))
  return norm === 0 ? vec : vec.map(v => v / norm)
}

function toVector(raw: unknown): number[] {
  if (Array.isArray(raw) && typeof raw[0] === 'number') {
    return l2Normalize(raw as number[])
  }
  if (Array.isArray(raw) && Array.isArray(raw[0])) {
    // Token-level matrix → mean pool, or already [[embedding]]
    const first = raw[0] as unknown
    if (Array.isArray(first) && typeof (first as number[])[0] === 'number') {
      const tokens = raw as number[][]
      // single embedding row: [[dim0, dim1, ...]]
      if (tokens.length === 1) return l2Normalize(tokens[0])
      const dim  = tokens[0].length
      const mean = new Array(dim).fill(0)
      for (const tok of tokens) {
        for (let i = 0; i < dim; i++) mean[i] += tok[i]
      }
      return l2Normalize(mean.map(v => v / tokens.length))
    }
  }
  throw new Error('Unexpected embedding shape from provider')
}

function formatHfError(err: any): string {
  const data = err?.response?.data
  if (typeof data === 'string') return data.slice(0, 400)
  if (data?.error) return typeof data.error === 'string' ? data.error : JSON.stringify(data.error)
  if (data?.message) return data.message
  return err?.message || 'unknown error'
}

async function embedWithOllama(texts: string[]): Promise<number[][]> {
  const BATCH = 20
  const allVectors: number[][] = []

  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH)
    let attempts = 0

    while (attempts < 3) {
      try {
        const res = await axios.post(`${config.ollamaUrl}/api/embed`, {
          model:      config.ollamaEmbedModel,
          input:      batch,
          keep_alive: '30m',
        })
        const vecs: number[][] = res.data.embeddings
        allVectors.push(...vecs.map(l2Normalize))
        break
      } catch (err: any) {
        attempts++
        logger.warn({ attempt: attempts, error: err?.message }, 'Ollama embed retry')
        if (attempts >= 3) throw err
        await sleep(1000 * attempts)
      }
    }
  }

  return allVectors
}

async function embedWithHuggingFace(texts: string[]): Promise<number[][]> {
  if (!config.hfApiKey) {
    throw new Error('HF_API_KEY is required when EMBED_PROVIDER=huggingface')
  }

  // Explicit feature-extraction pipeline — required by Inference Providers
  const url =
    `https://router.huggingface.co/hf-inference/models/${config.hfEmbedModel}` +
    '/pipeline/feature-extraction'

  const vectors: number[][] = []
  const BATCH = 8

  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH).map(t => t.slice(0, 8000))
    let attempts = 0

    while (attempts < 3) {
      try {
        const res = await axios.post(
          url,
          {
            inputs: batch.length === 1 ? batch[0] : batch,
            truncate: true,
            normalize: true,
          },
          {
            headers: {
              Authorization: `Bearer ${config.hfApiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 120000,
          }
        )

        const data = res.data
        if (batch.length === 1) {
          vectors.push(toVector(data))
        } else if (Array.isArray(data)) {
          for (const item of data) vectors.push(toVector(item))
        } else {
          throw new Error('Unexpected batch embedding response from Hugging Face')
        }
        break
      } catch (err: any) {
        attempts++
        const status = err?.response?.status
        const detail = formatHfError(err)
        logger.warn({ attempt: attempts, status, error: detail, model: config.hfEmbedModel }, 'HF embed retry')

        if (attempts >= 3) {
          if (status === 401 || status === 403) {
            throw new Error(
              `Hugging Face rejected the API key (${status}): ${detail}. ` +
              'Create a new token with Inference Providers access and set HF_API_KEY on Render.'
            )
          }
          if (status === 400) {
            throw new Error(
              `Hugging Face bad request (400) for model "${config.hfEmbedModel}": ${detail}. ` +
              'Set HF_EMBED_MODEL to a serverless-supported embedding model ' +
              '(e.g. sentence-transformers/all-mpnet-base-v2) and keep EMBED_DIM=768.'
            )
          }
          throw new Error(`Hugging Face embed failed (${status ?? 'network'}): ${detail}`)
        }
        await sleep(status === 503 ? 3000 * attempts : 1000 * attempts)
      }
    }
  }

  return vectors
}

// ── Google Gemini ─────────────────────────────────────────────────

/** 'document' = code chunks being indexed; 'query' = user questions. */
export type EmbedTask = 'document' | 'query'

// Gemini embedding input limit is ~2048 tokens; code averages ~3–4 chars/token.
const GEMINI_MAX_CHARS = 6000
const GEMINI_MAX_ATTEMPTS = 6

function geminiErrorDetail(err: any): string {
  const e = err?.response?.data?.error
  return e?.message || formatHfError(err)
}

/** Seconds Google asks us to wait (RetryInfo.retryDelay, e.g. "37s"), if given. */
function geminiRetryDelaySeconds(err: any): number | null {
  const details: any[] = err?.response?.data?.error?.details || []
  for (const d of details) {
    const m = typeof d?.retryDelay === 'string' && d.retryDelay.match(/^([\d.]+)s$/)
    if (m) return parseFloat(m[1])
  }
  return null
}

function isDailyQuota(err: any): boolean {
  const details: any[] = err?.response?.data?.error?.details || []
  const text = JSON.stringify(details) + geminiErrorDetail(err)
  return /per\s*day|PerDay/i.test(text)
}

// After a daily-quota error, skip calling the provider until its quota resets.
let dailyQuotaResetAt = 0
let dailyQuotaMessage = ''

function pauseForDailyQuota(resetAt: number, message: string) {
  dailyQuotaResetAt = resetAt
  dailyQuotaMessage = message
}

function throwIfPaused() {
  if (Date.now() < dailyQuotaResetAt) {
    const mins = Math.ceil((dailyQuotaResetAt - Date.now()) / 60000)
    throw new Error(`${dailyQuotaMessage} (resets in about ${mins} min)`)
  }
}

/** When embedding is paused by the provider's daily quota, the time it resets. */
export function embeddingPausedUntil(): Date | null {
  return Date.now() < dailyQuotaResetAt ? new Date(dailyQuotaResetAt) : null
}

async function embedWithGemini(texts: string[], task: EmbedTask): Promise<number[][]> {
  throwIfPaused()
  if (!config.geminiApiKey) {
    throw new Error(
      'GEMINI_API_KEY is required when EMBED_PROVIDER=gemini. ' +
      'Create a free key at https://aistudio.google.com/apikey'
    )
  }

  const model = config.geminiEmbedModel
  const url = `https://generativelanguage.googleapis.com/v1beta/models/${model}:batchEmbedContents`
  // Documents vs natural-language questions about code
  const taskType = task === 'query' ? 'CODE_RETRIEVAL_QUERY' : 'RETRIEVAL_DOCUMENT'
  const BATCH = config.geminiEmbedBatch

  const vectors: number[][] = []

  for (let i = 0; i < texts.length; i += BATCH) {
    const batch = texts.slice(i, i + BATCH).map(t => t.slice(0, GEMINI_MAX_CHARS))
    let attempts = 0

    while (true) {
      try {
        const res = await axios.post(
          url,
          {
            requests: batch.map(text => ({
              model:                `models/${model}`,
              content:              { parts: [{ text }] },
              taskType,
              outputDimensionality: config.embedDim,
            })),
          },
          {
            headers: {
              'x-goog-api-key': config.geminiApiKey,
              'Content-Type':   'application/json',
            },
            timeout: 120000,
          }
        )

        const embeddings: Array<{ values: number[] }> = res.data?.embeddings || []
        if (embeddings.length !== batch.length) {
          throw new Error(`Gemini returned ${embeddings.length} embeddings for ${batch.length} inputs`)
        }
        // Reduced dimensions (< 3072) are not normalized by Google — normalize for cosine
        for (const e of embeddings) vectors.push(l2Normalize(e.values))
        break
      } catch (err: any) {
        attempts++
        const status = err?.response?.status
        const detail = geminiErrorDetail(err)

        if (status === 400) {
          throw new Error(
            `Gemini bad request (400) for model "${model}": ${detail}. ` +
            'Check GEMINI_EMBED_MODEL and EMBED_DIM (768 recommended).'
          )
        }
        if (status === 401 || status === 403) {
          throw new Error(
            `Gemini rejected the API key (${status}): ${detail}. ` +
            'Create a key at https://aistudio.google.com/apikey and set GEMINI_API_KEY.'
          )
        }
        if (status === 404) {
          throw new Error(`Gemini model "${model}" not found (404): ${detail}. Set GEMINI_EMBED_MODEL.`)
        }
        if (status === 429 && isDailyQuota(err)) {
          pauseForDailyQuota(
            Date.now() + (geminiRetryDelaySeconds(err) ?? 3600) * 1000,
            'Gemini daily embedding quota exhausted. It resets daily; ' +
            'enable billing on the Google AI Studio project to raise it'
          )
          throw new Error(`Gemini daily embedding quota exhausted: ${detail}. ` +
            'It resets daily; wait or enable billing on the Google AI Studio project.')
        }
        if (attempts >= GEMINI_MAX_ATTEMPTS) {
          throw new Error(`Gemini embed failed (${status ?? 'network'}): ${detail}`)
        }

        // 429 (per-minute limit): wait as long as Google asks, capped at 65s
        const waitMs = status === 429
          ? Math.min((geminiRetryDelaySeconds(err) ?? 15 * attempts) + 1, 65) * 1000
          : 2000 * attempts
        logger.warn(
          { attempt: attempts, status, error: detail, waitMs, done: i, total: texts.length },
          'Gemini embed retry'
        )
        await sleep(waitMs)
      }
    }
  }

  return vectors
}

// ── Cloudflare Workers AI ──────────────────────────────────────────────────
// Free plan: 10,000 Neurons/day (bge-m3 ≈ 1,100 Neurons per 1M tokens), reset at
// 00:00 UTC. A request may hold ~60k tokens in total; code is ~3 chars/token.
const CF_MAX_CHARS = 24000        // per text (bge-m3 reads up to 8k tokens)
const CF_BATCH_CHARS = 120000     // per request
const CF_BATCH_SIZE = 100
const CF_MAX_ATTEMPTS = 6

function cloudflareErrorDetail(err: any): string {
  const d = err?.response?.data
  const msg = d?.errors?.map((e: any) => e?.message).filter(Boolean).join('; ') || formatHfError(err)
  return String(msg).replace(/\s*\([0-9a-f-]{36}\)/g, '')
}

function nextUtcMidnight(): number {
  const d = new Date()
  return Date.UTC(d.getUTCFullYear(), d.getUTCMonth(), d.getUTCDate() + 1)
}

/** Split texts into requests that respect the count and total-size limits. */
function sizeBatches(texts: string[], maxCount: number, maxChars: number): string[][] {
  const batches: string[][] = []
  let cur: string[] = []
  let chars = 0
  for (const t of texts) {
    if (cur.length && (cur.length >= maxCount || chars + t.length > maxChars)) {
      batches.push(cur); cur = []; chars = 0
    }
    cur.push(t); chars += t.length
  }
  if (cur.length) batches.push(cur)
  return batches
}

async function embedWithCloudflare(texts: string[]): Promise<number[][]> {
  throwIfPaused()
  if (!config.cloudflareAccountId || !config.cloudflareApiToken) {
    throw new Error(
      'CLOUDFLARE_ACCOUNT_ID and CLOUDFLARE_API_TOKEN are required when EMBED_PROVIDER=cloudflare. ' +
      'Create a token with the "Workers AI" template at https://dash.cloudflare.com/profile/api-tokens'
    )
  }

  const model = config.cloudflareEmbedModel
  const url = `https://api.cloudflare.com/client/v4/accounts/${config.cloudflareAccountId}/ai/run/${model}`
  const vectors: number[][] = []
  let done = 0

  for (const batch of sizeBatches(texts.map(t => t.slice(0, CF_MAX_CHARS)), CF_BATCH_SIZE, CF_BATCH_CHARS)) {
    let attempts = 0

    while (true) {
      try {
        const res = await axios.post(url, { text: batch }, {
          headers: {
            Authorization:  `Bearer ${config.cloudflareApiToken}`,
            'Content-Type': 'application/json',
          },
          timeout: 120000,
        })

        const data: number[][] = res.data?.result?.data || []
        if (data.length !== batch.length) {
          throw new Error(`Cloudflare returned ${data.length} embeddings for ${batch.length} inputs`)
        }
        for (const v of data) vectors.push(l2Normalize(v))
        done += batch.length
        break
      } catch (err: any) {
        attempts++
        const status = err?.response?.status
        const detail = cloudflareErrorDetail(err)

        if (status === 401 || status === 403) {
          throw new Error(
            `Cloudflare rejected the API token (${status}): ${detail}. ` +
            'Check CLOUDFLARE_ACCOUNT_ID and that CLOUDFLARE_API_TOKEN has Workers AI permission.'
          )
        }
        if (/neuron|daily free allocation|free tier/i.test(detail) && (status === 429 || status === 400 || status === 402)) {
          pauseForDailyQuota(
            nextUtcMidnight(),
            'Cloudflare Workers AI daily free allocation (10,000 Neurons) used up. It resets at 00:00 UTC'
          )
          throw new Error(`Cloudflare daily free allocation used up: ${detail}. It resets at 00:00 UTC.`)
        }
        if (status === 413 || (status === 400 && /token|context window|too (large|long)/i.test(detail))) {
          if (batch.length > 1) {
            const half = Math.ceil(batch.length / 2)
            vectors.push(...await embedWithCloudflare(batch.slice(0, half)))
            vectors.push(...await embedWithCloudflare(batch.slice(half)))
            done += batch.length
            break
          }
          throw new Error(`Cloudflare rejected an over-long text (${status}): ${detail}`)
        }
        if (status === 400 || status === 404) {
          throw new Error(`Cloudflare request failed (${status}) for model "${model}": ${detail}. Check CLOUDFLARE_EMBED_MODEL.`)
        }
        if (attempts >= CF_MAX_ATTEMPTS) {
          throw new Error(`Cloudflare embed failed (${status ?? 'network'}): ${detail}`)
        }

        const waitMs = status === 429 ? 5000 * attempts : 2000 * attempts
        logger.warn(
          { attempt: attempts, status, error: detail, waitMs, done, total: texts.length },
          'Cloudflare embed retry'
        )
        await sleep(waitMs)
      }
    }
  }

  return vectors
}

// ── Mistral ────────────────────────────────────────────────────────────────
// Pay-as-you-go API (the free plan has no API access); low tiers allow ~1 request/second. Inputs are capped at 8k tokens each
// and a request at ~16k tokens in total, so batches are also limited by size.
const MISTRAL_URL = 'https://api.mistral.ai/v1/embeddings'
const MISTRAL_MAX_CHARS = 12000           // per text  (~3–4k tokens of code)
const MISTRAL_BATCH_CHARS = 36000         // per request (~10–12k tokens)
const MISTRAL_MIN_INTERVAL_MS = 1100
const MISTRAL_MAX_ATTEMPTS = 6
let mistralLastCallAt = 0

/** Only codestral-embed accepts output_dimension; mistral-embed is always 1024-d. */
function mistralSupportsDimension(model: string): boolean {
  return /codestral-embed/i.test(model)
}

function mistralErrorDetail(err: any): string {
  const d = err?.response?.data
  const msg = d?.message || d?.detail?.[0]?.msg || (typeof d?.detail === 'string' ? d.detail : '') || formatHfError(err)
  return String(msg).replace(/\.\s*$/, '')
}

function mistralRetryAfterMs(err: any): number | null {
  const h = err?.response?.headers?.['retry-after']
  const n = h != null ? parseFloat(h) : NaN
  return Number.isFinite(n) ? n * 1000 : null
}

async function embedWithMistral(texts: string[]): Promise<number[][]> {
  if (!config.mistralApiKey) {
    throw new Error(
      'MISTRAL_API_KEY is required when EMBED_PROVIDER=mistral. ' +
      'Create a key at https://console.mistral.ai/api-keys'
    )
  }

  const model = config.mistralEmbedModel
  const vectors: number[][] = []
  let done = 0

  for (const raw of sizeBatches(texts.map(t => t.slice(0, MISTRAL_MAX_CHARS)), config.mistralEmbedBatch, MISTRAL_BATCH_CHARS)) {
    let batch = raw
    let attempts = 0

    while (true) {
      const wait = mistralLastCallAt + MISTRAL_MIN_INTERVAL_MS - Date.now()
      if (wait > 0) await sleep(wait)
      mistralLastCallAt = Date.now()

      try {
        const res = await axios.post(
          MISTRAL_URL,
          {
            model,
            input: batch,
            ...(mistralSupportsDimension(model) ? { output_dimension: config.embedDim } : {}),
          },
          {
            headers: {
              Authorization:  `Bearer ${config.mistralApiKey}`,
              'Content-Type': 'application/json',
            },
            timeout: 120000,
          }
        )

        const data: Array<{ embedding: number[]; index?: number }> = res.data?.data || []
        if (data.length !== batch.length) {
          throw new Error(`Mistral returned ${data.length} embeddings for ${batch.length} inputs`)
        }
        const ordered = [...data].sort((a, b) => (a.index ?? 0) - (b.index ?? 0))
        for (const e of ordered) vectors.push(l2Normalize(e.embedding))
        done += batch.length
        break
      } catch (err: any) {
        attempts++
        const status = err?.response?.status
        const detail = mistralErrorDetail(err)

        if (status === 401 || status === 403) {
          throw new Error(
            `Mistral rejected the API key (${status}): ${detail}. ` +
            'Create a key at https://console.mistral.ai/api-keys and set MISTRAL_API_KEY.'
          )
        }
        if (status === 402) {
          throw new Error(
            `Mistral embeddings need an active plan (402): ${detail}. ` +
            'Enable API pay-as-you-go in console.mistral.ai (Admin → Subscription), or use EMBED_PROVIDER=cloudflare.'
          )
        }
        if (status === 404) {
          throw new Error(`Mistral model "${model}" not found (404): ${detail}. Set MISTRAL_EMBED_MODEL.`)
        }
        if (status === 400 || status === 422) {
          // Most likely the request is too large in tokens: split it and retry
          if (batch.length > 1 && /token|too (large|long)|exceed/i.test(detail)) {
            const half = Math.ceil(batch.length / 2)
            const first = await embedWithMistral(batch.slice(0, half))
            const rest  = await embedWithMistral(batch.slice(half))
            vectors.push(...first, ...rest)
            done += batch.length
            break
          }
          throw new Error(
            `Mistral bad request (${status}) for model "${model}": ${detail}. ` +
            'Check MISTRAL_EMBED_MODEL and EMBED_DIM.'
          )
        }
        if (attempts >= MISTRAL_MAX_ATTEMPTS) {
          throw new Error(`Mistral embed failed (${status ?? 'network'}): ${detail}`)
        }

        const waitMs = status === 429
          ? Math.min(mistralRetryAfterMs(err) ?? 5000 * attempts, 60000)
          : 2000 * attempts
        logger.warn(
          { attempt: attempts, status, error: detail, waitMs, done, total: texts.length },
          'Mistral embed retry'
        )
        await sleep(waitMs)
      }
    }
  }

  return vectors
}

/**
 * Identifies the embedding space. Stored on each Chroma collection so vectors
 * made by a different provider/model/dimension are detected and rebuilt.
 */
export function embedModelId(): string {
  switch (config.embedProvider) {
    case 'gemini':      return `gemini:${config.geminiEmbedModel}:${config.embedDim}`
    case 'cloudflare':  return `cloudflare:${config.cloudflareEmbedModel}`
    case 'mistral':     return `mistral:${config.mistralEmbedModel}:${
      mistralSupportsDimension(config.mistralEmbedModel) ? config.embedDim : 'native'}`
    case 'huggingface': return `huggingface:${config.hfEmbedModel}`
    default:            return `ollama:${config.ollamaEmbedModel}`
  }
}

export async function embedTexts(texts: string[], task: EmbedTask = 'document'): Promise<number[][]> {
  if (texts.length === 0) return []

  const safe = texts.map(t => (t?.trim() ? t.trim() : '(empty)'))

  if (config.embedProvider === 'gemini') {
    return embedWithGemini(safe, task)
  }
  if (config.embedProvider === 'cloudflare') {
    return embedWithCloudflare(safe)
  }
  if (config.embedProvider === 'mistral') {
    return embedWithMistral(safe)
  }
  if (config.embedProvider === 'huggingface') {
    return embedWithHuggingFace(safe)
  }
  return embedWithOllama(safe)
}

export async function embedSingle(text: string, task: EmbedTask = 'query'): Promise<number[]> {
  const [vec] = await embedTexts([text], task)
  return vec
}
