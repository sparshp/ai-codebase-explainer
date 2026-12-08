import Redis, { RedisOptions } from 'ioredis'
import { config as appConfig } from './index'
import { logger } from '@utils/logger'

/**
 * Redis is OPTIONAL. If REDIS_URL is unset, or the server is unreachable
 * (e.g. a free Upstash DB deleted for inactivity), the API keeps running:
 *   - query cache        → skipped
 *   - rate limiting      → skipped (requests allowed)
 *   - ingestion queue    → jobs run in-process instead of via BullMQ
 * Connections keep retrying in the background and recover automatically.
 */

const baseOptions: RedisOptions = {
  connectTimeout: 5000,
  // Back off up to 30s between reconnect attempts; never give up.
  retryStrategy: (times) => Math.min(times * 500, 30_000),
}

/** Log once when a connection goes down and once when it recovers. */
function attachQuietLogging(client: Redis, name: string) {
  let down = false
  client.on('error', (err) => {
    if (down) return
    down = true
    logger.warn(
      { err: err.message },
      `Redis (${name}) unavailable — continuing without it, retrying in background`
    )
  })
  client.on('ready', () => {
    if (!down) return
    down = false
    logger.info(`✅ Redis (${name}) reconnected`)
  })
}

/**
 * Client for cache + rate limiting. Fails fast instead of queueing commands
 * while disconnected, so requests never hang waiting on Redis.
 */
export const redis: Redis | null = appConfig.redisUrl
  ? new Redis(appConfig.redisUrl, {
      ...baseOptions,
      enableOfflineQueue:   false,
      maxRetriesPerRequest: 1,
    })
  : null

if (redis) attachQuietLogging(redis, 'cache')

export function isRedisConfigured(): boolean {
  return redis !== null
}

export function isRedisReady(): boolean {
  return redis?.status === 'ready'
}

/**
 * New connection for BullMQ (Queue / Worker). BullMQ requires
 * maxRetriesPerRequest: null. Returns null when Redis isn't configured.
 */
export function createBullConnection(name: string): Redis | null {
  if (!appConfig.redisUrl) return null
  const client = new Redis(appConfig.redisUrl, {
    ...baseOptions,
    maxRetriesPerRequest: null,
  })
  attachQuietLogging(client, name)
  return client
}

/** Wait briefly for Redis at startup. Never throws. */
export async function connectRedis(timeoutMs = 5000): Promise<void> {
  if (!redis) {
    logger.warn(
      'REDIS_URL not set — running without Redis (no query cache or rate limiting; ingestion runs in-process)'
    )
    return
  }
  if (redis.status === 'ready') {
    logger.info('✅ Redis connected')
    return
  }

  const ready = await new Promise<boolean>((resolve) => {
    const timer = setTimeout(() => { cleanup(); resolve(false) }, timeoutMs)
    const onReady = () => { cleanup(); resolve(true) }
    const cleanup = () => { clearTimeout(timer); redis.off('ready', onReady) }
    redis.once('ready', onReady)
  })

  if (ready) logger.info('✅ Redis connected')
  else logger.warn('Redis not reachable at startup — starting without it (will keep retrying)')
}
