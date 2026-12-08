import { hybridRetrieve } from '@services/retriever/retriever.service'
import { embedTexts, embeddingPausedUntil } from '@services/embedder/embedder.service'
import { getVectorStatus } from '@services/vectorstore/chroma.rehydrate'
import { buildContext } from '@services/context/context.builder'
import { mapCitations } from '@services/context/citation.mapper'
import { generateAnswerLLM, generateStreamLLM } from '@services/llm/llm.factory'
import { analyseQuery, QueryIntent } from './query.analyser'
import { getCached, setCached } from '@services/cache/query.cache'
import { config } from '@config/index'
import { pool } from '@config/database'
import { logger } from '@utils/logger'
import { randomUUID } from 'crypto'
import { RankedResult } from '@services/retriever/rrf'
import { sanitizeUserQuestion, validateLlmOutput } from '@services/llm/prompt-guard'

const STREAM_CHUNK_SIZE = 48

const EMPTY_ANSWER =
  'No answer was generated for this question. Please try again, or rephrase it.'

function inAbout(date: Date): string {
  const mins = Math.max(1, Math.round((date.getTime() - Date.now()) / 60000))
  return mins < 90 ? `in about ${mins} min` : `in about ${Math.round(mins / 60)} h`
}

/**
 * Plain-language warnings shown with an answer when search was degraded, so
 * users know why an answer may be incomplete instead of guessing.
 */
async function searchNotices(repoId: string, semanticSearchFailed: boolean): Promise<string[]> {
  const paused = embeddingPausedUntil()
  if (semanticSearchFailed) {
    return [paused
      ? `Semantic search is paused: the daily embedding quota is used up (resets ${inAbout(paused)}). ` +
        'This answer uses keyword search only and may miss relevant code.'
      : 'Semantic search is unavailable right now, so this answer uses keyword search only and may miss relevant code.']
  }
  const st = await getVectorStatus(repoId).catch(() => null)
  if (st && st.totalChunks > 0 && st.embeddedChunks < st.totalChunks) {
    return [
      `The search index for this repository is incomplete (${st.embeddedChunks} of ${st.totalChunks} code chunks). ` +
      'Answers may miss some code until it finishes.' +
      (paused ? ` Indexing resumes when the daily embedding quota resets (${inAbout(paused)}).` : '')
    ]
  }
  return []
}

// ── Fetch conversation history ────────────────────────────────────
async function getHistory(
  conversationId: string,
  repoId: string,
  limit = 4
): Promise<Array<{ question: string; answer: string }>> {
  const res = await pool.query(
    `SELECT question, answer FROM conversations
     WHERE conversation_id = $1 AND repo_id = $2::uuid
     ORDER BY created_at DESC LIMIT $3`,
    [conversationId, repoId, limit]
  )
  return res.rows.reverse()
}

// ── Retrieve with multi-query expansion ──────────────────────────
async function retrieveWithExpansion(
  resolvedQuery:   string,
  expandedQueries: string[],
  repoId:          string,
  intent:          QueryIntent
): Promise<{ ranked: RankedResult[]; semanticSearchFailed: boolean }> {
  const allQueries = [resolvedQuery, ...expandedQueries]
  // If embedding fails (e.g. daily quota exhausted), answer with BM25 only
  // rather than failing the question.
  let semanticSearchFailed = false
  const vectors: Array<number[] | null> = await embedTexts(allQueries, 'query').catch((err: any) => {
    logger.warn({ err: err.message, repoId }, 'Query embedding failed — answering with BM25 only')
    semanticSearchFailed = true
    return allQueries.map(() => null)
  })

  const allResults = await Promise.all(
    allQueries.map((query, i) =>
      hybridRetrieve(query, repoId, 8, intent, vectors[i])
    )
  )

  const merged = new Map<string, RankedResult>()
  for (const results of allResults) {
    for (const r of results) {
      const existing = merged.get(r.id)
      if (!existing || r.rrfScore > existing.rrfScore) {
        merged.set(r.id, r)
      }
    }
  }

  const ranked = Array.from(merged.values())
    .sort((a, b) => b.rrfScore - a.rrfScore)
    .slice(0, 10)
  return { ranked, semanticSearchFailed }
}

async function maybeRerank(
  query:   string,
  chunks:  RankedResult[],
  intent:  QueryIntent
): Promise<RankedResult[]> {
  const shouldRerank =
    config.enableRerank &&
    ['ARCHITECTURE', 'DEBUG', 'FLOW'].includes(intent) &&
    chunks.length > 5

  if (!shouldRerank) return chunks

  const { rerank } = await import('@services/retriever/reranker.service')
  return rerank(query, chunks, 5)
}

function persistConversation(
  repoId:         string,
  conversationId: string,
  question:       string,
  answer:         string,
  citations:      Record<string, any>,
  latencyMs:      number,
  cacheable = true   // don't cache degraded answers: they'd outlive the problem
): void {
  void pool.query(
    `INSERT INTO conversations
       (repo_id, conversation_id, question, answer, citations, latency_ms, hallucination_count)
     VALUES ($1::uuid, $2, $3, $4, $5, $6, $7)`,
    [
      repoId, conversationId, question, answer,
      JSON.stringify(citations), latencyMs,
      Object.values(citations).filter((c: any) => !c.verified).length,
    ]
  ).catch(err => logger.warn({ err: err.message }, 'Failed to persist conversation'))

  if (!cacheable) return
  void setCached(question, repoId, { answer, citations })
    .catch(err => logger.warn({ err: err.message }, 'Failed to cache response'))
}

function* streamText(text: string): Generator<{ type: 'token'; token: string }> {
  for (let i = 0; i < text.length; i += STREAM_CHUNK_SIZE) {
    yield { type: 'token', token: text.slice(i, i + STREAM_CHUNK_SIZE) }
  }
}

// ── Non-streaming query ───────────────────────────────────────────
export async function queryRepo(
  question:       string,
  repoId:         string,
  conversationId: string = randomUUID(),
  intentHint?:    QueryIntent
): Promise<{
  answer:         string
  citations:      Record<string, any>
  conversationId: string
  latencyMs:      number
  notices:        string[]
}> {
  const start = Date.now()
  const safeQuestion = sanitizeUserQuestion(question)

  const cached = !intentHint ? await getCached(safeQuestion, repoId) : null
  if (cached) {
    logger.info({ question: safeQuestion }, 'Cache hit')
    return { ...cached, conversationId, latencyMs: Date.now() - start, notices: [] }
  }

  const history  = conversationId ? await getHistory(conversationId, repoId) : []
  const analysed = await analyseQuery(safeQuestion, history, intentHint)
  logger.info({ question: safeQuestion, repoId, intent: analysed.intent }, 'Query received')

  const retrieval = await retrieveWithExpansion(
    analysed.resolvedQuery,
    analysed.expandedQueries,
    repoId,
    analysed.intent
  )
  let ranked = retrieval.ranked
  const notices = await searchNotices(repoId, retrieval.semanticSearchFailed)

  if (ranked.length === 0) {
    return {
      answer: "I couldn't find relevant code for this question. Make sure the repository has been indexed and try rephrasing.",
      citations: {},
      conversationId,
      latencyMs: Date.now() - start,
      notices,
    }
  }

  ranked = await maybeRerank(analysed.resolvedQuery, ranked, analysed.intent)

  const { text: contextText, usedChunks } = buildContext(ranked)
  const generated = await generateAnswerLLM(analysed.resolvedQuery, contextText, analysed.intent)
  const latencyMs = Date.now() - start

  if (!generated.trim()) {
    logger.warn({ intent: analysed.intent, repoId }, 'LLM returned an empty answer')
    return { answer: EMPTY_ANSWER, citations: {}, conversationId, latencyMs, notices }
  }

  const citations = mapCitations(generated, usedChunks)
  persistConversation(repoId, conversationId, safeQuestion, generated, citations, latencyMs, notices.length === 0)
  logger.info({ latencyMs, intent: analysed.intent }, 'Query complete')
  return { answer: generated, citations, conversationId, latencyMs, notices }
}

// ── Streaming query ───────────────────────────────────────────────
export async function* queryRepoStream(
  question:       string,
  repoId:         string,
  conversationId: string = randomUUID(),
  intentHint?:    QueryIntent
): AsyncGenerator<
  | { type: 'token';     token: string }
  | { type: 'citations'; citations: Record<string, any>; conversationId: string; latencyMs: number }
  | { type: 'error';     message: string }
  | { type: 'notice';    level: 'warning'; message: string }
> {
  const start = Date.now()
  const safeQuestion = sanitizeUserQuestion(question)

  // Intent override (e.g. Debug mode) must skip generic cache to avoid wrong prompt style
  const cached = !intentHint ? await getCached(safeQuestion, repoId) : null
  if (cached) {
    logger.info({ question: safeQuestion }, 'Cache hit — streaming cached response')
    yield* streamText(cached.answer)
    yield { type: 'citations', citations: cached.citations, conversationId, latencyMs: Date.now() - start }
    return
  }

  const history  = await getHistory(conversationId, repoId)
  const analysed = await analyseQuery(safeQuestion, history, intentHint)
  logger.info({ question: safeQuestion, repoId, intent: analysed.intent }, 'Stream query received')

  const retrieval = await retrieveWithExpansion(
    analysed.resolvedQuery,
    analysed.expandedQueries,
    repoId,
    analysed.intent
  )
  let ranked = retrieval.ranked
  const notices = await searchNotices(repoId, retrieval.semanticSearchFailed)
  for (const message of notices) yield { type: 'notice', level: 'warning', message }

  if (ranked.length === 0) {
    const msg = "I couldn't find relevant code. Make sure the repo is indexed and try rephrasing."
    yield* streamText(msg)
    yield { type: 'citations', citations: {}, conversationId, latencyMs: Date.now() - start }
    return
  }

  ranked = await maybeRerank(analysed.resolvedQuery, ranked, analysed.intent)

  const { text: contextText, usedChunks } = buildContext(ranked)

  const historyMessages = history.flatMap(h => [
    { role: 'user',      content: h.question },
    { role: 'assistant', content: h.answer   },
  ])

  let fullResponse = ''
  try {
    for await (const token of generateStreamLLM(
      analysed.resolvedQuery,
      contextText,
      analysed.intent,
      historyMessages
    )) {
      fullResponse += token
      yield { type: 'token', token }
    }
  } catch (err: any) {
    yield { type: 'error', message: 'LLM generation failed: ' + err.message }
    return
  }

  if (!fullResponse.trim()) {
    logger.warn({ intent: analysed.intent, repoId }, 'LLM returned an empty answer (stream)')
    yield* streamText(EMPTY_ANSWER)
    yield { type: 'citations', citations: {}, conversationId, latencyMs: Date.now() - start }
    return   // not persisted or cached
  }

  const safeAnswer = validateLlmOutput(fullResponse)
  if (safeAnswer !== fullResponse) {
    yield {
      type: 'error',
      message: 'Response blocked: the model attempted to leave its codebase-assistant role.',
    }
    return
  }

  const citations = mapCitations(safeAnswer, usedChunks)
  const latencyMs = Date.now() - start

  yield { type: 'citations', citations, conversationId, latencyMs }
  persistConversation(repoId, conversationId, safeQuestion, safeAnswer, citations, latencyMs, notices.length === 0)
}
