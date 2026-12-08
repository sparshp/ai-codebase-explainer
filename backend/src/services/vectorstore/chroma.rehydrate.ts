import { pool } from '@config/database'
import { embedTexts, embedModelId } from '@services/embedder/embedder.service'
import {
  upsertChunks, collectionModelMismatch, deleteCollection, listVectorIds, countVectors,
} from '@services/vectorstore/chroma.client'
import { embeddingPausedUntil } from '@services/embedder/embedder.service'
import { Chunk } from '@services/chunker/chunker.service'
import { logger } from '@utils/logger'

/**
 * Postgres `chunks` is the source of truth; Chroma holds their vectors.
 * Vectors are embedded in slices and saved after each one, so a run that stops
 * (rate limit, daily quota, restart) loses at most one slice — the next run
 * embeds only the chunks that still have no vector.
 */

const SLICE = 100   // chunks embedded + saved per step (~1 min on Gemini free tier)

const inFlight = new Map<string, Promise<number>>()
// Repos verified to have a vector for every chunk (in-memory; reset on restart)
const complete = new Set<string>()
// Why the last vector build for a repo stopped (cleared when one succeeds)
const lastBuildError = new Map<string, string>()

export interface VectorStatus {
  totalChunks:    number
  embeddedChunks: number
  building:       boolean
  lastError:      string | null
  /** Set while the embedding provider's daily quota is used up */
  pausedUntil:    string | null
}

/** How much of a repo is searchable by meaning, and why not all of it. */
export async function getVectorStatus(repoId: string): Promise<VectorStatus> {
  const { rows } = await pool.query(
    `SELECT COUNT(*)::int AS n FROM chunks WHERE repo_id = $1::uuid`,
    [repoId]
  )
  const totalChunks = rows[0]?.n || 0
  let embeddedChunks = totalChunks
  if (!complete.has(repoId)) {
    // Count is approximate (stale vectors from another model are counted until rebuilt)
    embeddedChunks = await countVectors(repoId).catch(() => 0)
    if (await collectionModelMismatch(repoId).catch(() => false)) embeddedChunks = 0
  }
  return {
    totalChunks,
    embeddedChunks: Math.min(embeddedChunks, totalChunks),
    building:       inFlight.has(repoId),
    lastError:      lastBuildError.get(repoId) || null,
    pausedUntil:    embeddingPausedUntil()?.toISOString() || null,
  }
}

export function isRebuilding(repoId: string): boolean {
  return inFlight.has(repoId)
}

/** Call after changing a repo's chunks so the next check looks again. */
export function markVectorsStale(repoId: string): void {
  complete.delete(repoId)
}

async function chunkIdsInPostgres(repoId: string): Promise<string[]> {
  const { rows } = await pool.query(
    `SELECT id FROM chunks WHERE repo_id = $1::uuid`,
    [repoId]
  )
  return rows.map((r: any) => r.id)
}

/** Chunk ids that have no vector yet. Deletes a collection built with another model. */
async function missingChunkIds(repoId: string): Promise<string[]> {
  const pgIds = await chunkIdsInPostgres(repoId)
  if (pgIds.length === 0) return []

  if (await collectionModelMismatch(repoId)) {
    logger.info({ repoId, embedModel: embedModelId() }, 'Embedding model changed — rebuilding vectors')
    await deleteCollection(repoId)
  }

  const have = await listVectorIds(repoId)
  return pgIds.filter(id => !have.has(id))
}

/**
 * True if some chunks in Postgres have no vector in Chroma: collection wiped
 * (Docker restart / ephemeral disk), built with a different embedding model,
 * or an earlier run stopped partway.
 */
export async function needsVectorRebuild(repoId: string): Promise<boolean> {
  if (complete.has(repoId)) return false
  const missing = await missingChunkIds(repoId)
  if (missing.length === 0) {
    complete.add(repoId)
    return false
  }
  return true
}

/**
 * Embed every chunk that has no vector yet (no GitHub re-fetch), saving after
 * each slice. Concurrent callers share one run. Returns chunks embedded.
 */
export async function rebuildVectorsFromPostgres(
  repoId:      string,
  onProgress?: (done: number, total: number) => Promise<void> | void
): Promise<number> {
  const existing = inFlight.get(repoId)
  if (existing) return existing

  const promise = (async () => {
    const missing = await missingChunkIds(repoId)
    if (missing.length === 0) {
      complete.add(repoId)
      return 0
    }

    const { rows } = await pool.query(
      `SELECT id, repo_id, text, file_path, start_line, end_line,
              symbol_name, symbol_type, language
       FROM chunks WHERE repo_id = $1::uuid AND id = ANY($2)
       ORDER BY file_path, start_line`,
      [repoId, missing]
    )

    const chunks: Chunk[] = rows.map((r: any) => ({
      id:          r.id,
      repoId:      r.repo_id,
      text:        r.text,
      filePath:    r.file_path,
      startLine:   r.start_line,
      endLine:     r.end_line,
      symbolName:  r.symbol_name,
      symbolType:  r.symbol_type,
      language:    r.language || 'unknown',
      contentHash: r.id,
    }))

    const total = chunks.length
    logger.info({ repoId, missing: total }, 'Embedding chunks that have no vector yet')

    let done = 0
    for (let i = 0; i < total; i += SLICE) {
      const slice = chunks.slice(i, i + SLICE)
      try {
        const vectors = await embedTexts(slice.map(c => c.text))
        await upsertChunks(repoId, slice, vectors)
      } catch (err: any) {
        logger.warn({ repoId, done, total }, 'Vector build stopped — progress saved')
        lastBuildError.set(repoId, err.message)
        throw new Error(
          `${err.message} (${done}/${total} chunks embedded and saved; ` +
          're-index or ask a question later to resume)'
        )
      }
      done += slice.length
      logger.info({ repoId, done, total }, 'Vectors saved')
      await onProgress?.(done, total)
    }

    complete.add(repoId)
    lastBuildError.delete(repoId)
    logger.info({ repoId, count: total }, 'Vector build complete')
    return total
  })().finally(() => {
    inFlight.delete(repoId)
  })

  inFlight.set(repoId, promise)
  return promise
}
