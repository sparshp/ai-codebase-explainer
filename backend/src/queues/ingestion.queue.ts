import { Queue } from 'bullmq'
import type Redis from 'ioredis'
import { createBullConnection, isRedisReady } from '@config/redis'
import { logger } from '@utils/logger'
import { AppError } from '@utils/errors'

export interface IngestionJobData {
  repoId:  string
  jobId:   string   // Postgres UUID — NOT the BullMQ numeric job.id
  repoUrl: string
  branch:  string
  incremental: boolean
}

// Created lazily so nothing connects to Redis unless it's configured.
let queue: Queue<IngestionJobData> | null = null
let queueConnection: Redis | null = null

function getQueue(): Queue<IngestionJobData> | null {
  if (queue) return queue
  queueConnection = createBullConnection('queue')
  if (!queueConnection) return null
  queue = new Queue<IngestionJobData>('ingestion', {
    connection: queueConnection,
    defaultJobOptions: {
      attempts:         1,   // no auto-retry — rate limit burns quota on each attempt
      removeOnComplete: 50,
      removeOnFail:     20,
    },
  })
  queue.on('error', () => {})  // connection errors are logged once by config/redis
  return queue
}

// ── In-process fallback (no Redis) ────────────────────────────────
const INLINE_CONCURRENCY = 2
let inlineRunning = 0
const inlinePending: IngestionJobData[] = []

function pumpInline() {
  while (inlineRunning < INLINE_CONCURRENCY && inlinePending.length > 0) {
    const data = inlinePending.shift()!
    inlineRunning++
    import('@workers/ingestion.worker')
      .then(({ runIngestion }) => runIngestion(data))
      .catch(() => {})   // runIngestion already logs + marks the job failed
      .finally(() => { inlineRunning--; pumpInline() })
  }
}

function runInline(data: IngestionJobData): string {
  logger.warn({ jobId: data.jobId }, 'Redis unavailable — running ingestion in-process')
  inlinePending.push(data)
  pumpInline()
  return `inline:${data.jobId}`
}

/** Resolve true once the connection is ready, false after timeoutMs. */
function waitForReady(conn: Redis, timeoutMs: number): Promise<boolean> {
  if (conn.status === 'ready') return Promise.resolve(true)
  return new Promise((resolve) => {
    const timer = setTimeout(() => { conn.off('ready', onReady); resolve(false) }, timeoutMs)
    const onReady = () => { clearTimeout(timer); resolve(true) }
    conn.once('ready', onReady)
  })
}

export async function addIngestionJob(data: IngestionJobData): Promise<string> {
  const q = getQueue()
  if (!q || !queueConnection) return runInline(data)

  // The queue connection opens lazily; if Redis itself is up, give it a moment.
  const ready = queueConnection.status === 'ready'
    || (isRedisReady() && await waitForReady(queueConnection, 3000))
  if (!ready) return runInline(data)

  // Connected: enqueue, but don't hang forever if Redis drops mid-request.
  let timer: NodeJS.Timeout | undefined
  try {
    const job = await Promise.race([
      q.add('ingest', data),
      new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new Error('Redis enqueue timed out')), 5000)
      }),
    ])
    return job.id!
  } catch (err: any) {
    // Don't fall back here: a timed-out add may still land, and the job would run twice.
    logger.error({ err: err.message, jobId: data.jobId }, 'Failed to enqueue ingestion job')
    throw new AppError('Ingestion queue unavailable, please retry shortly', 503, 'QUEUE_UNAVAILABLE')
  } finally {
    clearTimeout(timer)
  }
}
