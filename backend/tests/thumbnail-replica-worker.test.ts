import { describe, expect, test } from 'bun:test'
import { createHash } from 'node:crypto'
import { copyReplicaOnce, replicaEndpoint, runReplicaWorker } from '../src/modules/thumbnail-replicas/worker-client.js'

const data = Buffer.from('webp bytes')
const digest = createHash('sha256').update(data).digest('hex')
const lease = 'a'.repeat(64)
const id = '12345678-1234-1234-1234-123456789abc'
const url = `https://s3.example/bucket/.9drive-private/thumb/${id}/${'b'.repeat(64)}/${digest}.webp?X-Amz-Algorithm=AWS4-HMAC-SHA256&X-Amz-Credential=test&X-Amz-Date=20250101&X-Amz-Expires=45&X-Amz-SignedHeaders=host%3Bif-match&X-Amz-Signature=test`
const job = { lease, bytes: data.length, digest, url, ifMatch: '"etag"' }
const endpoint = 'http://127.0.0.1:1234'

describe('replica worker', () => {
  test('requires an isolated endpoint and does nothing when unset', async () => {
    expect(replicaEndpoint(undefined)).toBeUndefined()
    for (const value of ['https://127.0.0.1:1234', 'http://localhost:1234', 'http://127.1:1234', 'http://127.0.0.1:1234/path']) {
      expect(() => replicaEndpoint(value)).toThrow()
    }
    await runReplicaWorker({ endpoint: undefined, token: 'secret', signal: new AbortController().signal })
  })
  test('copies validated bytes without sending bearer to storage', async () => {
    const calls: { url: string; init: RequestInit }[] = []
    const mock = (async (input: string | URL | Request, init?: RequestInit) => {
      calls.push({ url: String(input), init: init ?? {} })
      if (calls.length === 1) return Response.json({ job })
      if (calls.length === 2) return new Response(data, { headers: { 'content-type': 'image/webp', 'content-length': String(data.length) } })
      return new Response(null, { status: 204 })
    }) as typeof fetch
    expect(await copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock })).toBe(true)
    expect(calls.map(call => call.url)).toEqual([`${endpoint}/claim`, url, `${endpoint}/copy`])
    expect(calls[0].init.headers).toEqual({ Authorization: 'Bearer secret', 'Content-Length': '0' })
    expect(calls[1].init.headers).toEqual({ 'Accept-Encoding': 'identity', 'If-Match': '"etag"' })
    expect(calls[1].init).toMatchObject({ decompress: false, credentials: 'omit' })
    expect(calls[1].init.redirect).toBe('error')
    expect(calls[2].init.headers).toEqual({ Authorization: 'Bearer secret', 'X-Worker-Lease': lease, 'Content-Type': 'image/webp', 'Content-Length': String(data.length) })
    expect(Buffer.from(calls[2].init.body as Uint8Array).equals(data)).toBe(true)
  })
  test('rejects mismatched bytes and unsigned validators before copy', async () => {
    for (const badJob of [{ ...job, digest: 'c'.repeat(64) }, { ...job, url: url.replace('host%3Bif-match', 'host') }]) {
      let count = 0
      const mock = (async () => { count++; return count === 1 ? Response.json({ job: badJob }) : new Response(data, { headers: { 'content-type': 'image/webp' } }) }) as unknown as typeof fetch
      await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock })).rejects.toThrow()
      expect(count).toBeLessThan(3)
    }
  })
  test('rejects invalid keys, digest pins, and ambiguous version pins before storage', async () => {
    const processing = url.replace(`/thumb/${id}/${'b'.repeat(64)}/${digest}.webp`, `/processing/${id}/thumbnail.webp/${digest}`)
    const invalid = [
      processing.replace('thumbnail.webp', 'poster.webp'),
      url.replace(`/${digest}.webp`, `/${'c'.repeat(64)}.webp`),
      url.replace('/bucket/', '/bucket/extra/'),
      url.replace(`/thumb/${id}/`, '/thumb/not-a-uuid/'),
      `${url}&versionId=v1&versionId=v2`,
      `${url}&versionId=null`,
      `${url}&versionId=v1&VersionId=v2`,
    ]
    for (const badUrl of invalid) {
      let count = 0
      const mock = (async () => { count++; return Response.json({ job: { ...job, url: badUrl } }) }) as unknown as typeof fetch
      await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock })).rejects.toThrow()
      expect(count).toBe(1)
    }
  })
  test('supports signed version pins and rejects weak or unsigned etags', async () => {
    const versioned = `${url.replace('host%3Bif-match', 'host')}&versionId=version1`
    for (const badJob of [{ ...job, ifMatch: 'W/"etag"' }, { ...job, ifMatch: '"etag"', url: versioned }]) {
      let count = 0
      const mock = (async () => { count++; return Response.json({ job: badJob }) }) as unknown as typeof fetch
      await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock })).rejects.toThrow()
      expect(count).toBe(1)
    }
    let count = 0
    const mock = (async () => {
      count++
      if (count === 1) return Response.json({ job: { ...job, url: versioned, ifMatch: undefined } })
      if (count === 2) return new Response(data, { headers: { 'content-type': 'image/webp' } })
      return new Response(null, { status: 204 })
    }) as unknown as typeof fetch
    expect(await copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock })).toBe(true)
  })
  test('cancels rejected bodies and refuses a mismatching storage etag', async () => {
    for (const stage of ['claim', 'source', 'copy']) {
      let cancelled = false
      let count = 0
      const invalid = () => new Response(new ReadableStream({ cancel() { cancelled = true } }), {
        status: stage === 'source' ? 200 : 500,
        headers: { 'content-type': 'image/webp', etag: '"wrong"' },
      })
      const mock = (async () => {
        count++
        if (count === 1) return stage === 'claim' ? invalid() : Response.json({ job })
        if (count === 2) return stage === 'source' ? invalid() : new Response(data, { headers: { 'content-type': 'image/webp' } })
        return invalid()
      }) as unknown as typeof fetch
      await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock })).rejects.toThrow()
      expect(cancelled).toBe(true)
    }
  })
  test('accepts only an empty etag with the verified exact modification date and verified bytes', async () => {
    const modified = Date.UTC(2025, 0, 1)
    const date = new Date(modified).toUTCString()
    const cases = [
      { etag: '""', date, bytes: data, modified, success: true },
      { etag: '"etag"', date, bytes: data, modified, success: true },
      { etag: '""', date, bytes: data, modified: undefined },
      { etag: '""', date: undefined, bytes: data, modified },
      { etag: '""', date: new Date(modified + 1000).toUTCString(), bytes: data, modified },
      { etag: '""', date: '2025-01-01T00:00:00Z', bytes: data, modified },
      { etag: '"wrong"', date, bytes: data, modified },
      { etag: 'W/"etag"', date, bytes: data, modified },
      { etag: 'malformed', date, bytes: data, modified },
      { etag: '""', date, bytes: Buffer.alloc(data.length), modified },
      { etag: '""', date, bytes: data.subarray(1), modified },
    ]
    for (const item of cases) {
      let count = 0
      const mock = (async () => {
        count++
        if (count === 1) return Response.json({ job: { ...job, verifiedModifiedMs: item.modified } })
        if (count === 2) return new Response(item.bytes, { headers: { 'content-type': 'image/webp', etag: item.etag,
          ...(item.date === undefined ? {} : { 'last-modified': item.date }) } })
        return new Response(null, { status: 204 })
      }) as unknown as typeof fetch
      const result = copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock })
      if (item.success) await expect(result).resolves.toBe(true)
      else await expect(result).rejects.toThrow()
      expect(count).toBe(item.success ? 3 : 2)
    }
  })
  test('rejects invalid verified modification timestamps before fetching storage', async () => {
    for (const modified of [0, -1000, 1001, 1.5, '1735689600000', 8_640_000_000_001_000]) {
      let count = 0
      const mock = (async () => { count++; return Response.json({ job: { ...job, verifiedModifiedMs: modified } }) }) as unknown as typeof fetch
      await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock }))
        .rejects.toMatchObject({ stage: 'claim-shape' })
      expect(count).toBe(1)
    }
  })
  test('unpinned grants bind to the exact modification time', async () => {
    const modified = Date.parse('Wed, 30 Dec 2026 04:40:46 GMT')
    const unpinned = url.replace('host%3Bif-match', 'host')
    const run = async (headers: Record<string, string>, extra: Record<string, unknown> = {}) => {
      let count = 0
      const mock = (async () => {
        count++
        if (count === 1) return Response.json({ job: { ...job, url: unpinned, ifMatch: undefined, verifiedModifiedMs: modified, ...extra } })
        if (count === 2) return new Response(data, { headers })
        return new Response(null, { status: 204 })
      }) as unknown as typeof fetch
      return { copied: await copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock }), count }
    }
    const exact = new Date(modified).toUTCString()
    const base = { 'content-type': 'image/webp', 'content-length': String(data.length) }
    expect(await run({ ...base, 'last-modified': exact })).toEqual({ copied: true, count: 3 })
    expect(await run({ ...base, etag: '""', 'last-modified': exact })).toEqual({ copied: true, count: 3 })
    expect(await run({ ...base, etag: '"other"', 'last-modified': exact })).toEqual({ copied: true, count: 3 })
    await expect(run({ ...base, 'last-modified': new Date(modified + 1000).toUTCString() })).rejects.toMatchObject({ stage: 'source-modified' })
    await expect(run({ ...base })).rejects.toMatchObject({ stage: 'source-modified' })
    let unboundCount = 0
    const unbound = (async () => {
      unboundCount++
      return Response.json({ job: { ...job, url: unpinned, ifMatch: undefined, verifiedModifiedMs: undefined } })
    }) as unknown as typeof fetch
    await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: unbound }))
      .rejects.toMatchObject({ stage: 'claim-shape' })
    expect(unboundCount).toBe(1)
  })
  test('aborts a stalled response stream and cancels it without copying', async () => {
    const controller = new AbortController()
    let cancelled = false
    let count = 0
    const mock = (async () => {
      count++
      if (count === 1) return Response.json({ job })
      return new Response(new ReadableStream({ start() { queueMicrotask(() => controller.abort()) }, cancel() { cancelled = true } }), {
        headers: { 'content-type': 'image/webp' },
      })
    }) as unknown as typeof fetch
    await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: controller.signal, fetcher: mock })).rejects.toThrow()
    expect(cancelled).toBe(true)
    expect(count).toBe(2)
  })
  test('aborts in-flight work', async () => {
    const controller = new AbortController()
    const mock = ((_input: unknown, init: RequestInit) => new Promise((_resolve, reject) => {
      init.signal?.addEventListener('abort', () => reject(new Error('aborted')), { once: true })
      controller.abort()
    })) as typeof fetch
    await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: controller.signal, fetcher: mock })).rejects.toThrow()
  })
  test('classifies failures without including sensitive data', async () => {
    const cases: { responses: (() => Response)[]; stage: string; status?: number }[] = [
      { responses: [() => new Response(null, { status: 503 })], stage: 'claim-status', status: 503 },
      { responses: [() => Response.json({ job: { url: 'secret' } })], stage: 'claim-shape' },
      { responses: [() => Response.json({ job }), () => new Response(null, { status: 403 })], stage: 'storage-status', status: 403 },
      ...[
        [{ 'content-type': 'text/plain' }, 'source-mime'],
        [{ 'content-type': 'image/webp', 'content-encoding': 'gzip' }, 'source-encoding'],
        [{ 'content-type': 'image/webp', 'content-length': '1' }, 'source-length'],
        [{ 'content-type': 'image/webp', etag: 'secret' }, 'source-etag'],
        [{ 'content-type': 'image/webp', etag: '""' }, 'source-modified'],
      ].map(([headers, stage]) => ({ responses: [() => Response.json({ job }), () => new Response(data, { headers: headers as Record<string, string> })], stage: stage as string })),
      { responses: [() => Response.json({ job }), () => new Response(Buffer.alloc(data.length), { headers: { 'content-type': 'image/webp' } })], stage: 'source-digest' },
      { responses: [() => Response.json({ job }), () => new Response(data, { headers: { 'content-type': 'image/webp' } }), () => new Response(null, { status: 500 })], stage: 'copy-status', status: 500 },
    ]
    for (const item of cases) {
      const mock = Object.assign(async () => {
        const next = item.responses.shift()
        if (!next) throw new Error('Unexpected request')
        return next()
      }, { preconnect: fetch.preconnect })
      try {
        await copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock })
        throw new Error('Expected failure')
      } catch (error) {
        expect(error).toMatchObject({ stage: item.stage, status: item.status, message: 'Replica worker failure' })
        expect(String(error)).not.toContain('secret')
      }
    }
    for (const [index, stage] of [[0, 'claim-transport'], [1, 'storage-transport'], [2, 'copy-transport']] as const) {
      let count = 0
      const mock = Object.assign(async () => {
        if (count++ === index) throw new Error('secret provider error')
        return count === 1 ? Response.json({ job }) : new Response(data, { headers: { 'content-type': 'image/webp' } })
      }, { preconnect: fetch.preconnect })
      await expect(copyReplicaOnce({ endpoint, token: 'secret', signal: new AbortController().signal, fetcher: mock }))
        .rejects.toMatchObject({ stage, message: 'Replica worker failure' })
    }
  })
  test('worker logs only a fixed stage and numeric status', async () => {
    const controller = new AbortController()
    const originalFetch = globalThis.fetch
    const originalWarn = console.warn
    const logs: unknown[][] = []
    globalThis.fetch = Object.assign(async () => new Response(null, { status: 503, statusText: 'secret' }), { preconnect: originalFetch.preconnect })
    console.warn = (...args: unknown[]) => { logs.push(args); controller.abort() }
    try {
      await runReplicaWorker({ endpoint, token: 'secret', signal: controller.signal })
      expect(logs).toEqual([['Replica worker:', 'claim-status', 503]])
    } finally {
      globalThis.fetch = originalFetch
      console.warn = originalWarn
    }
  })
})
