import axios from 'axios'
import { config } from '@config/index'
import { Chunk } from '@services/chunker/chunker.service'
import { logger } from '@utils/logger'
import { ensureChromaAwake, markChromaDown } from '@config/chroma'
import { embedModelId } from '@services/embedder/embedder.service'

const BASE = () => `${config.chromaUrl}/api/v2/tenants/default_tenant/databases/default_database`

function collectionName(repoId: string): string {
  return `repo-${repoId.replace(/_/g, '-')}`
}

const collectionIdCache = new Map<string, string>()
// Embedding model each collection was built with (metadata.embed_model; null = untagged/legacy)
const collectionModelCache = new Map<string, string | null>()

async function withChroma<T>(fn: () => Promise<T>): Promise<T> {
  const awake = await ensureChromaAwake()
  if (!awake) {
    throw new Error(
      'Chroma is still waking up or rate-limited on Render free tier. ' +
      'Open the Chroma heartbeat URL once, wait ~60s, then retry.'
    )
  }
  try {
    return await fn()
  } catch (err: any) {
    const status = err?.response?.status
    if (status === 429 || status === 502 || status === 503) {
      markChromaDown()
    }
    throw err
  }
}

// ── helpers ──────────────────────────────────────────────────────

function cacheCollection(name: string, data: { id: string; metadata?: Record<string, any> | null }): string {
  collectionIdCache.set(name, data.id)
  collectionModelCache.set(name, data.metadata?.embed_model ?? null)
  return data.id
}

async function getOrCreateCollection(name: string): Promise<string> {
  const cached = collectionIdCache.get(name)
  if (cached) return cached

  // Try to get existing collection
  try {
    const res = await axios.get(`${BASE()}/collections/${name}`)
    return cacheCollection(name, res.data)
  } catch (err: any) {
    if (err?.response?.status !== 404) throw err
  }

  // Create new collection
  const res = await axios.post(`${BASE()}/collections`, {
    name,
    metadata: { 'hnsw:space': 'cosine', embed_model: embedModelId() },
    get_or_create: true,
  })
  return cacheCollection(name, res.data)
}

async function getCollectionId(name: string): Promise<string | null> {
  const cached = collectionIdCache.get(name)
  if (cached) return cached

  try {
    const res = await axios.get(`${BASE()}/collections/${name}`)
    return cacheCollection(name, res.data)
  } catch {
    return null
  }
}

export async function collectionExists(repoId: string): Promise<boolean> {
  const id = await getCollectionId(collectionName(repoId))
  return id != null
}

/**
 * True if the repo's collection was built with a different embedding model
 * (or predates model tagging). Its vectors can't be compared with new query
 * vectors, so it must be rebuilt. False if it matches or doesn't exist.
 */
export async function collectionModelMismatch(repoId: string): Promise<boolean> {
  const name = collectionName(repoId)
  const id   = await getCollectionId(name)
  if (!id) return false
  return collectionModelCache.get(name) !== embedModelId()
}

// ── public API ───────────────────────────────────────────────────

export async function upsertChunks(
  repoId: string,
  chunks: Chunk[],
  vectors: number[][]
): Promise<void> {
  await withChroma(async () => {
    const name         = collectionName(repoId)
    const collectionId = await getOrCreateCollection(name)

    const BATCH = 100
    for (let i = 0; i < chunks.length; i += BATCH) {
      const batchChunks  = chunks.slice(i, i + BATCH)
      const batchVectors = vectors.slice(i, i + BATCH)

      await axios.post(`${BASE()}/collections/${collectionId}/upsert`, {
        ids:        batchChunks.map(c => c.id),
        embeddings: batchVectors,
        metadatas:  batchChunks.map(c => ({
          repoId:     c.repoId,
          filePath:   c.filePath,
          startLine:  String(c.startLine),
          endLine:    String(c.endLine),
          symbolName: c.symbolName || '',
          symbolType: c.symbolType || '',
        })),
        documents: batchChunks.map(c => c.text),
      })

      logger.debug({
        batch: Math.floor(i / BATCH) + 1,
        total: Math.ceil(chunks.length / BATCH),
      }, 'Chroma upsert batch')
    }
  })
}

export async function queryVectors(
  repoId: string,
  queryVector: number[],
  topK: number = 10
): Promise<Array<{ id: string; score: number; metadata: Record<string, any>; text: string }>> {
  return withChroma(async () => {
    const name         = collectionName(repoId)
    const collectionId = await getCollectionId(name)
    if (!collectionId) return []

    const res = await axios.post(`${BASE()}/collections/${collectionId}/query`, {
      query_embeddings: [queryVector],
      n_results:        topK,
      include:          ['distances', 'metadatas', 'documents'],
    })

    const ids       = res.data.ids?.[0]       || []
    const distances = res.data.distances?.[0] || []
    const metadatas = res.data.metadatas?.[0] || []
    const documents = res.data.documents?.[0] || []

    return ids.map((id: string, i: number) => ({
      id,
      score:    1 - (distances[i] || 0),
      metadata: metadatas[i] || {},
      text:     documents[i] || '',
    }))
  })
}

/** Number of vectors stored for a repo (0 if it has no collection). */
export async function countVectors(repoId: string): Promise<number> {
  return withChroma(async () => {
    const collectionId = await getCollectionId(collectionName(repoId))
    if (!collectionId) return 0
    const res = await axios.get(`${BASE()}/collections/${collectionId}/count`)
    return Number(res.data) || 0
  })
}

/** All vector ids stored for a repo (empty if it has no collection). */
export async function listVectorIds(repoId: string): Promise<Set<string>> {
  return withChroma(async () => {
    const collectionId = await getCollectionId(collectionName(repoId))
    const ids = new Set<string>()
    if (!collectionId) return ids

    const PAGE = 1000
    for (let offset = 0; ; offset += PAGE) {
      const res = await axios.post(`${BASE()}/collections/${collectionId}/get`, {
        include: [], limit: PAGE, offset,
      })
      const page: string[] = res.data?.ids || []
      page.forEach(id => ids.add(id))
      if (page.length < PAGE) break
    }
    return ids
  })
}

/** Delete specific vectors (e.g. chunks of files that changed or were removed). */
export async function deleteVectors(repoId: string, ids: string[]): Promise<void> {
  if (ids.length === 0) return
  await withChroma(async () => {
    const collectionId = await getCollectionId(collectionName(repoId))
    if (!collectionId) return
    const BATCH = 500
    for (let i = 0; i < ids.length; i += BATCH) {
      await axios.post(`${BASE()}/collections/${collectionId}/delete`, { ids: ids.slice(i, i + BATCH) })
    }
  })
}

export async function deleteCollection(repoId: string): Promise<void> {
  await withChroma(async () => {
    const name         = collectionName(repoId)
    const collectionId = await getCollectionId(name)
    if (!collectionId) return
    try {
      // Chroma v2 deletes by collection NAME (deleting by id returns 404)
      await axios.delete(`${BASE()}/collections/${name}`)
    } catch (err: any) {
      // ignore if already gone; anything else means stale vectors would linger
      if (err?.response?.status !== 404) throw err
    } finally {
      collectionIdCache.delete(name)
      collectionModelCache.delete(name)
    }
  })
}