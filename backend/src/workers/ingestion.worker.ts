import { Worker, Job } from 'bullmq'
import { createBullConnection } from '@config/redis'
import { db, pool } from '@config/database'
import { repos, ingestionJobs } from '@db/schema'
import { eq } from 'drizzle-orm'
import { fetchChangedFiles, fetchRepoFiles } from '@services/github/github.fetcher'
import { parseFile } from '@services/parser/parser.service'
import { buildChunks } from '@services/chunker/chunker.service'
import { deleteCollection, deleteVectors } from '@services/vectorstore/chroma.client'
import {
  needsVectorRebuild, rebuildVectorsFromPostgres, markVectorsStale,
} from '@services/vectorstore/chroma.rehydrate'
import { IngestionJobData } from '@queues/ingestion.queue'
import { logger } from '@utils/logger'
import { RawFile } from '@services/github/github.filter'
import { sanitizeTextForDb } from '@utils/text'

async function updateJobProgress(jobId: string, progress: number, status: string) {
  await pool.query(
    `UPDATE ingestion_jobs SET status=$1, progress=$2 WHERE id=$3::uuid`,
    [status, progress, jobId]
  )
}

async function updateRepoStatus(repoId: string, status: string) {
  await pool.query(
    `UPDATE repos SET status=$1, updated_at=NOW() WHERE id=$2::uuid`,
    [status, repoId]
  )
}

async function processIngestion(data: IngestionJobData) {
  const { repoId, jobId, repoUrl, branch, incremental } = data

  logger.info({ repoId, repoUrl, incremental }, 'Starting ingestion')
  await updateJobProgress(jobId, 5, 'processing')
  await updateRepoStatus(repoId, 'processing')

  // Vector building reports progress in 60–95%
  const vectorProgress = (done: number, total: number) =>
    updateJobProgress(jobId, 60 + Math.floor((35 * done) / Math.max(total, 1)), 'processing')

  let filesToProcess: RawFile[]
  let deletedPaths:   string[] = []

  if (incremental) {
    // Finish vectors an earlier run left missing (quota hit, Chroma wiped,
    // embedding model changed) before looking for new changes.
    if (await needsVectorRebuild(repoId)) {
      logger.info({ repoId }, 'Resuming missing vectors from Postgres')
      await rebuildVectorsFromPostgres(repoId, vectorProgress)
    }

    // ── INCREMENTAL: only changed files ──────────────────────────
    logger.info({ repoId }, 'Running incremental diff...')
    const diff = await fetchChangedFiles(repoUrl, branch, repoId)

    if (diff.added.length === 0 && diff.modified.length === 0 && diff.deleted.length === 0) {
      logger.info({ repoId }, 'No changes detected — skipping re-index')
      await pool.query(
        `UPDATE ingestion_jobs SET status='completed', progress=100, completed_at=NOW() WHERE id=$1::uuid`,
        [jobId]
      )
      await updateRepoStatus(repoId, 'ready')
      return
    }

    filesToProcess = [...diff.added, ...diff.modified]
    deletedPaths   = diff.deleted
    logger.info({
      toProcess: filesToProcess.length,
      toDelete:  deletedPaths.length,
      unchanged: diff.unchanged,
    }, 'Incremental diff ready')
  } else {
    // ── FULL INDEX: fetch everything ──────────────────────────────
    filesToProcess = await fetchRepoFiles(repoUrl, branch)
  }

  if (filesToProcess.length === 0 && !incremental) {
    throw new Error('No files fetched from repository — check GitHub token and repo URL')
  }

  await updateJobProgress(jobId, 20, 'processing')

  // ── Remove old chunks + their vectors ─────────────────────────
  if (!incremental) {
    // Full index starts clean (also drops files that no longer exist)
    await pool.query(`DELETE FROM chunks WHERE repo_id = $1::uuid`, [repoId])
    await deleteCollection(repoId)
  } else {
    const staleFiles = [...deletedPaths, ...filesToProcess.map(f => f.path)]
    if (staleFiles.length > 0) {
      const { rows } = await pool.query(
        `DELETE FROM chunks WHERE repo_id = $1::uuid AND file_path = ANY($2) RETURNING id`,
        [repoId, staleFiles]
      )
      await deleteVectors(repoId, rows.map((r: any) => r.id))
      logger.info({ files: staleFiles.length, chunks: rows.length }, 'Stale chunks + vectors removed')
    }
  }
  markVectorsStale(repoId)

  if (filesToProcess.length === 0) {
    // Incremental run with only deletions — nothing left to process
    await pool.query(
      `UPDATE ingestion_jobs SET status='completed', progress=100, completed_at=NOW() WHERE id=$1::uuid`,
      [jobId]
    )
    await updateRepoStatus(repoId, 'ready')
    return
  }

  await updateJobProgress(jobId, 35, 'processing')

  // ── Parse ────────────────────────────────────────────────────
  const parsedFiles = filesToProcess.map(f => parseFile(f))
  await updateJobProgress(jobId, 50, 'processing')

  // ── Chunk ────────────────────────────────────────────────────
  const allChunks = parsedFiles.flatMap(pf => buildChunks(pf, repoId))

  // Attach file SHA to each chunk for future diff detection
  const chunksWithSha = allChunks.map(c => {
    const file = filesToProcess.find(f => f.path === c.filePath)
    return { ...c, fileSha: file?.sha || '' }
  })

  logger.info({ count: chunksWithSha.length }, 'Chunks built')
  await updateJobProgress(jobId, 55, 'processing')

  // Postgres first: it's the source of truth, so if embedding stops partway
  // (e.g. daily quota) a later run resumes from here instead of starting over.
  // ── Write to Postgres ─────────────────────────────────────────
  const BATCH = 200
  for (let i = 0; i < chunksWithSha.length; i += BATCH) {
    const batch  = chunksWithSha.slice(i, i + BATCH)
    const values: any[] = []

    const placeholders = batch.map((c, idx) => {
      const b = idx * 10
      values.push(
        String(c.id),
        String(c.repoId),
        sanitizeTextForDb(String(c.text)),
        sanitizeTextForDb(String(c.filePath)),
        Number(c.startLine),
        Number(c.endLine),
        c.symbolName ? sanitizeTextForDb(String(c.symbolName)) : null,
        c.symbolType ? sanitizeTextForDb(String(c.symbolType)) : null,
        c.language   ? sanitizeTextForDb(String(c.language))   : null,
        String((c as any).fileSha || '')
      )
      return `($${b+1},$${b+2}::uuid,$${b+3},$${b+4},$${b+5},$${b+6},$${b+7},$${b+8},$${b+9},$${b+10})`
    }).join(', ')

    await pool.query(
      `INSERT INTO chunks
         (id, repo_id, text, file_path, start_line, end_line,
          symbol_name, symbol_type, language, file_sha)
       VALUES ${placeholders}
       ON CONFLICT (id) DO UPDATE SET
         text        = EXCLUDED.text,
         symbol_name = EXCLUDED.symbol_name,
         file_sha    = EXCLUDED.file_sha`,
      values
    )

    logger.debug({
      batch: Math.floor(i / BATCH) + 1,
      total: Math.ceil(chunksWithSha.length / BATCH),
    }, 'Chunks saved to Postgres')
  }

  await updateJobProgress(jobId, 60, 'processing')

  // ── Embed + save vectors (resumable, in slices) ───────────────
  logger.info('Embedding chunks...')
  await rebuildVectorsFromPostgres(repoId, vectorProgress)

  await pool.query(
    `UPDATE ingestion_jobs SET status='completed', progress=100, completed_at=NOW() WHERE id=$1::uuid`,
    [jobId]
  )
  await updateRepoStatus(repoId, 'ready')
  logger.info({ repoId, chunks: chunksWithSha.length }, 'Ingestion complete')
}


/**
 * Run one ingestion; on failure mark the job/repo failed and rethrow.
 * Used by the BullMQ worker and by the in-process fallback when Redis is down.
 */
export async function runIngestion(data: IngestionJobData): Promise<void> {
  try {
    await processIngestion(data)
  } catch (err: any) {
    logger.error({ err: err.message, jobId: data.jobId }, 'Ingestion job failed')

    // Use raw SQL for error update too — avoids Drizzle type issues
    await pool.query(
      `UPDATE ingestion_jobs SET status='failed', error_message=$1 WHERE id=$2::uuid`,
      [err.message, data.jobId]
    ).catch(() => {})   // swallow — don't mask original error

    await pool.query(
      `UPDATE repos SET status='failed', updated_at=NOW() WHERE id=$1::uuid`,
      [data.repoId]
    ).catch(() => {})

    throw err
  }
}

/** Returns null when Redis isn't configured (ingestion then runs in-process). */
export function startIngestionWorker(): Worker<IngestionJobData> | null {
  const connection = createBullConnection('worker')
  if (!connection) {
    logger.warn('REDIS_URL not set — BullMQ worker not started; ingestion runs in-process')
    return null
  }

  const worker = new Worker<IngestionJobData>(
    'ingestion',
    async (job: Job<IngestionJobData>) => runIngestion(job.data),
    {
      connection,
      concurrency: 2,
    }
  )

  worker.on('completed', (job) =>
    logger.info({ jobId: job.id }, 'Job completed')
  )
  worker.on('failed', (job, err) =>
    logger.error({ jobId: job?.id, err: err.message }, 'Job failed')
  )
  worker.on('error', () => {})  // connection errors are logged once by config/redis

  logger.info('✅ Ingestion worker started')
  return worker
}
