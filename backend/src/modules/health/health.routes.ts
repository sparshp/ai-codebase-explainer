import { Router } from 'express'
import { pool } from '@config/database'
import { redis, isRedisConfigured } from '@config/redis'
import { chromaHeartbeatQuick } from '@config/chroma'

const router = Router()

/**
 * Liveness for Render: return 200 when API can take traffic (Postgres).
 * Redis and Chroma are reported but do NOT fail the health check — the API
 * runs without Redis, and free-tier Chroma sleep/429 must not block deploys.
 */
router.get('/', async (_req, res) => {
  const checks = await Promise.allSettled([
    pool.query('SELECT 1'),
    redis ? redis.ping() : Promise.reject(new Error('not configured')),
    chromaHeartbeatQuick(),
  ])

  const pg = checks[0].status === 'fulfilled' ? 'ok' : 'down'
  const rd = !isRedisConfigured() ? 'disabled'
    : checks[1].status === 'fulfilled' ? 'ok' : 'down'
  const ch =
    checks[2].status === 'fulfilled' && checks[2].value === 'ok' ? 'ok' : 'down'

  const coreOk = pg === 'ok'

  res.status(coreOk ? 200 : 503).json({
    status: coreOk ? (ch === 'ok' && rd === 'ok' ? 'ok' : 'degraded') : 'down',
    services: { postgres: pg, redis: rd, chroma: ch },
    uptime: process.uptime(),
    hint: [
      rd !== 'ok' && 'Redis unavailable: no query cache or rate limiting; ingestion runs in-process.',
      ch === 'down' && 'Chroma sleeping or wake-rate-limited. API is up; vectors wake on first ingest/chat.',
    ].filter(Boolean).join(' ') || undefined,
  })
})

export default router
