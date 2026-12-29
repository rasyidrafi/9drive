import { readDirectArtifact } from '../direct-artifact-fixture.js'
import assert from 'node:assert/strict'
import { once } from 'node:events'
import type { AddressInfo } from 'node:net'
import express from 'express'
import type { Point, Store } from '../../src/modules/ai/vector/types.js'

const loopbackHosts = new Set(['127.0.0.1', 'localhost', '[::1]'])

export function assertAdaptiveDisposableDatabase(value: string): void {
  const url = new URL(value)
  assert.equal(url.protocol, 'mysql:')
  assert.ok(loopbackHosts.has(url.hostname), 'adaptive integration database must be loopback only')
  assert.match(url.pathname, /^\/ai_adaptive_test[a-z0-9_]*$/i, 'database name must be disposable and test scoped')
  assert.equal(url.search, '', 'database URL options may not override the local connection')
}

export async function serveAdaptiveWorkerApi() {
  const [{ errorMiddleware }, { jobRouter }, { inputRouter }] = await Promise.all([
    import('../../src/middleware/error.middleware.js'),
    import('../../src/modules/ai/job.routes.js'),
    import('../../src/modules/ai/input.routes.js'),
  ])
  const app = express()
  app.use(express.json())
  app.use('/worker/v2/ai', jobRouter, inputRouter)
  const { processingRouter } = await import('../../src/modules/workers/processing.routes.js')
  app.use('/worker/v2/processing', processingRouter)
  app.use(errorMiddleware)

  const server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const { port } = server.address() as AddressInfo
  return {
    origin: 'http://127.0.0.1:' + port,
    async input(id: string, session: string, lease: string) {
      const response = await fetch(`http://127.0.0.1:${port}/worker/v2/ai/jobs/${id}/input`, {
        headers: { 'X-AI-Schema-Version': '4', Authorization: `Bearer ${session}`, 'X-Worker-Lease': lease }, signal: AbortSignal.timeout(10_000),
      })
      assert.equal(response.status, 200)
      const body = await response.json() as { frames: { url: string; bytes: number; sha256: string; mimeType: string }[] }
      assert.equal(body.frames.length, 12)
      return await Promise.all(body.frames.map(({ url, bytes, sha256, mimeType }) => {
        assert.equal(mimeType, 'image/webp')
        return readDirectArtifact(url, { bytes, digest: sha256 })
      }))
    },
    async post(path: string, options: { session?: string; body?: unknown; lease?: string } = {}) {
      const headers = new Headers({ 'X-AI-Schema-Version': '4' })
      if (options.session) headers.set('Authorization', `Bearer ${options.session}`)
      if (options.body !== undefined) headers.set('Content-Type', 'application/json')
      if (options.lease) headers.set('X-Worker-Lease', options.lease)
      const response = await fetch(`http://127.0.0.1:${port}/worker/v2/ai${path}`, {
        method: 'POST',
        headers,
        body: options.body === undefined ? undefined : JSON.stringify(options.body),
        signal: AbortSignal.timeout(10_000),
      })
      return { status: response.status, json: response.status === 204 ? null : await response.json() as unknown }
    },
    async close() {
      server.closeAllConnections()
      await new Promise<void>((resolve, reject) => {
        server.close(error => error ? reject(error) : resolve())
      })
    },
  }
}

export function adaptiveTestVectorStore() {
  const collections = new Set<string>()
  const points = new Map<string, Point>()
  const key = (collection: string, id: string) => `${collection}:${id}`
  const store: Store = {
    async healthy() { return true },
    async inspect(space) {
      if (!collections.has(space.collection)) return { state: 'missing', points: null }
      const count = [...points.entries()].filter(([pointKey, point]) => pointKey.startsWith(`${space.collection}:`) &&
        point.payload.profileId === space.profileId).length
      return { state: 'ready', points: count }
    },
    async ensure(space) { collections.add(space.collection) },
    async replace({ ownerId, profileId, resultId, space, points: replacements }) {
      for (const [pointKey, point] of points) {
        if (pointKey.startsWith(`${space.collection}:`) && point.payload.ownerId === ownerId && point.payload.profileId === profileId &&
          point.payload.resultId === resultId) points.delete(pointKey)
      }
      for (const point of replacements) {
        if (point.payload.ownerId !== ownerId || point.payload.profileId !== profileId || point.payload.resultId !== resultId)
          throw new Error('Test vector point escaped its requested owner/profile/result scope')
        points.set(key(space.collection, point.id), structuredClone(point))
      }
    },
    async remove(address) {
      for (const [pointKey, point] of points) {
        if (pointKey.startsWith(`${address.collection}:`) && point.payload.ownerId === address.ownerId &&
          point.payload.profileId === address.profileId && point.payload.resultId === address.resultId) points.delete(pointKey)
      }
    },
    async search() { return [] },
    async contains({ space, point }) { return points.has(key(space.collection, point.id)) },
    async count({ space, ownerId }) {
      return [...points.entries()].filter(([pointKey, point]) => pointKey.startsWith(`${space.collection}:`) &&
        point.payload.profileId === space.profileId && point.payload.ownerId === ownerId).length
    },
  }
  return { store, points }
}
