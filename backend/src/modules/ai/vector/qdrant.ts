import { lookup } from 'node:dns/promises'
import { Agent } from 'undici'
import { dnsLookupCallback } from '../dns-lookup.js'
import {
  assertCollectionConfig,
  assertKeywordIndex,
  collectionPointCount,
} from './qdrant-collections.js'
import {
  assertMutation,
  collectionPath,
  containsPoint,
  countPoints,
  fail,
  pointDeletion,
  QdrantError,
  replacePoints,
  searchPoints,
  validateSpace,
} from './qdrant-points.js'
import type { Space, Store } from './types.js'

const TIMEOUT_MS = 10_000
const CONNECT_TIMEOUT_MS = 2_500
const MAX_CONNECTIONS = 4
const MAX_RESPONSE_BYTES = 1_048_576
const MAX_URL_LENGTH = 2048
const MAX_API_KEY_LENGTH = 1024
const OK_STATUS = 200
const REDIRECT_STATUS_START = 300
const NOT_FOUND_STATUS = 404
const INVALID_BASE_URL = 'Invalid Qdrant base URL'
const INVALID_RESPONSE = 'Invalid Qdrant response'
const REQUEST_FAILED = 'Qdrant request failed'

function validateBaseUrl(parsed: URL) {
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') fail(INVALID_BASE_URL)
  if (parsed.username || parsed.password || parsed.search || parsed.hash || !parsed.hostname)
    fail(INVALID_BASE_URL)
}

function parseBaseUrl(value: unknown): string {
  if (
    typeof value !== 'string' ||
    value.length < 1 ||
    value.length > MAX_URL_LENGTH ||
    /[\u0000-\u0020\u007f]/.test(value)
  )
    fail(INVALID_BASE_URL)
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    fail(INVALID_BASE_URL)
  }
  validateBaseUrl(parsed)
  return parsed.origin + parsed.pathname.replace(/\/+$/, '')
}

function readApiKey(value: unknown): string | undefined {
  if (value === undefined) return undefined
  if (typeof value !== 'string') fail('Invalid Qdrant API key')
  if (value.trim() === '') return undefined
  if (value.length > MAX_API_KEY_LENGTH || /[\u0000-\u0020\u007f]/.test(value))
    fail('Invalid Qdrant API key')
  return value
}

// WHY: Bound decompressed bytes before parsing; never include a response body in errors.
async function readBoundedBody(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const result = await reader.read()
    if (result.done) break
    const value: unknown = result.value
    if (!(value instanceof Uint8Array)) {
      await reader.cancel().catch(() => undefined)
      fail('Invalid Qdrant response')
    }
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined)
      fail('Qdrant response too large')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

function createDispatcher() {
  // WHY: One DNS lookup per adapter keeps a Qdrant outage from starving libuv threads needed for storage I/O.
  const resolve = (host: string) =>
    lookup(host).finally(() => {
      resolving = undefined
    })
  let resolving: ReturnType<typeof resolve> | undefined
  return new Agent({
    connections: MAX_CONNECTIONS,
    connect: {
      timeout: CONNECT_TIMEOUT_MS,
      autoSelectFamily: false,
      // DESIGN: Undici supplies the hostname, lookup options, and callback.
      lookup: dnsLookupCallback(([host, , callback]) => {
        void (resolving ??= resolve(host)).then(
          ({ address, family }) => callback(null, address, family),
          (err: unknown) =>
            callback(err instanceof Error ? err : new Error('Qdrant DNS lookup failed'), '', 0),
        )
      }),
    },
  })
}

type RequestOptions = { method?: string; body?: unknown; parseJson?: boolean }
type QdrantResponse = { status: number; data: unknown }

function parseResponse(text: string, parseJson: boolean | undefined): unknown {
  if (parseJson === false || text.trim() === '') return null
  try {
    return JSON.parse(text) as unknown
  } catch {
    return fail(INVALID_RESPONSE)
  }
}

function createTransport(base: string, apiKey?: string) {
  const dispatcher = createDispatcher()
  const key = readApiKey(apiKey)
  const headers: Record<string, string> = { accept: 'application/json' }
  if (key !== undefined) headers['api-key'] = key

  async function rawRequest(path: string, options: RequestOptions = {}): Promise<QdrantResponse> {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
    try {
      const hasBody = options.body !== undefined
      const init: RequestInit & { dispatcher: Agent } = {
        dispatcher,
        method: options.method ?? 'GET',
        headers: hasBody ? { ...headers, 'content-type': 'application/json' } : { ...headers },
        body: hasBody ? JSON.stringify(options.body) : undefined,
        signal: controller.signal,
        redirect: 'error',
      }
      const response = await globalThis.fetch(`${base}${path}`, init)
      const { status } = response
      if (status === 0) fail(REQUEST_FAILED)
      return { status, data: parseResponse(await readBoundedBody(response), options.parseJson) }
    } catch (error) {
      if (error instanceof QdrantError) throw error
      return fail(REQUEST_FAILED)
    } finally {
      clearTimeout(timer)
    }
  }

  async function request(path: string, options?: RequestOptions): Promise<unknown> {
    const { status, data } = await rawRequest(path, options)
    assertSuccess(status)
    return data
  }
  return { rawRequest, request }
}

function isSuccess(status: number) {
  return status >= OK_STATUS && status < REDIRECT_STATUS_START
}

function assertSuccess(status: number) {
  if (!isSuccess(status)) fail(`${REQUEST_FAILED} (status ${status})`)
}

type RawRequest = ReturnType<typeof createTransport>['rawRequest']

async function getCollection(rawRequest: RawRequest, path: string) {
  const result = await rawRequest(path)
  if (result.status === NOT_FOUND_STATUS) return null
  assertSuccess(result.status)
  return result
}

async function ensureIndexes(
  rawRequest: RawRequest,
  { path, schema }: { path: string; schema?: Record<string, unknown> },
) {
  for (const [field, entry] of [
    ['ownerId', schema?.ownerId],
    ['profileId', schema?.profileId],
    ['resultId', schema?.resultId],
  ] as const) {
    if (entry !== undefined) {
      assertKeywordIndex(entry)
      continue
    }
    const { status } = await rawRequest(`${path}/index?wait=true`, {
      method: 'PUT',
      body: { field_name: field, field_schema: 'keyword' },
    })
    assertSuccess(status)
  }
}

async function ensureCollection(rawRequest: RawRequest, spaceInput: Space) {
  const space = validateSpace(spaceInput)
  const path = collectionPath(space)
  const existing = await getCollection(rawRequest, path)
  if (existing)
    return await ensureIndexes(rawRequest, {
      path,
      schema: assertCollectionConfig(existing.data, space),
    })
  const vectors = { size: space.dimension, distance: 'Cosine' }
  const created = await rawRequest(path, { method: 'PUT', body: { vectors } })
  if (isSuccess(created.status)) return await ensureIndexes(rawRequest, { path })
  // WHY: A peer may have created the collection between the GET and the PUT.
  const raced = await getCollection(rawRequest, path)
  if (!raced) fail(`${REQUEST_FAILED} (status ${created.status})`)
  await ensureIndexes(rawRequest, { path, schema: assertCollectionConfig(raced.data, space) })
}

// DESIGN: MySQL remains authoritative; Qdrant v1.15.5 only holds a derived index, with repeatable mutations.
export function createStore(url: string, apiKey?: string): Store {
  const { rawRequest, request } = createTransport(parseBaseUrl(url), apiKey)
  return {
    async healthy() {
      try {
        return isSuccess((await rawRequest('/healthz', { parseJson: false })).status)
      } catch {
        return false
      }
    },
    async ensure(space) {
      await ensureCollection(rawRequest, space)
    },
    async inspect(input) {
      try {
        const space = validateSpace(input)
        const existing = await getCollection(rawRequest, collectionPath(space))
        if (!existing) return { state: 'missing', points: null }
        assertCollectionConfig(existing.data, space)
        return { state: 'ready', points: collectionPointCount(existing.data) }
      } catch {
        return { state: 'offline', points: null }
      }
    },
    async replace(options) {
      await replacePoints(request, options)
    },
    async search(options) {
      return await searchPoints(request, options)
    },
    async contains(options) {
      return await containsPoint(request, options)
    },
    async count(options) {
      return await countPoints(request, options)
    },
    async remove(address) {
      const { path, body } = pointDeletion(address)
      const removed = await rawRequest(path, { method: 'POST', body })
      if (removed.status === NOT_FOUND_STATUS && !(await getCollection(rawRequest, collectionPath(address)))) return
      assertSuccess(removed.status)
      assertMutation(removed.data)
    },
  }
}
