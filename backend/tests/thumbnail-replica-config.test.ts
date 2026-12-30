import { describe, expect, test } from 'bun:test'
import { mkdtemp, readdir, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { replicaSettings } from '../src/modules/thumbnail-replicas/config.js'

const mib = 1_048_576

describe('thumbnail replica configuration', () => {
  test('defaults to disabled classes with bounded private budgets', () => {
    const settings = replicaSettings({})
    expect(settings.root).toBeUndefined()
    expect(settings.gallery).toEqual({ read: false, write: false, bytes: 384 * mib })
    expect(settings.people).toEqual({ read: false, write: false, bytes: 128 * mib })
    expect(settings.floor).toBe(2048 * mib)
    expect(settings.hydrate).toBe(false)
    expect(settings.workers.size).toBe(0)
  })

  test('validates each worker and rejects invalid input without exposing it', () => {
    const base = { THUMBNAIL_REPLICA_ROOT: '/tmp/replicas', THUMBNAIL_GALLERY_WRITE: 'true' }
    expect([...replicaSettings({ ...base, THUMBNAIL_REPLICA_WORKERS: 'worker_1,worker-2' }).workers])
      .toEqual(['worker_1', 'worker-2'])
    for (const id of ['', 'ok,', ',ok', 'ok,bad worker', 'a'.repeat(37), 'worker/secret']) {
      expect(() => replicaSettings({ ...base, THUMBNAIL_REPLICA_WORKERS: id })).toThrow('Invalid thumbnail replica configuration')
    }
    const secret = 'private-env-material'
    try { replicaSettings({ ...base, THUMBNAIL_GALLERY_READ: secret }) } catch (error) {
      expect(String(error)).not.toContain(secret)
    }
    expect(() => replicaSettings({ THUMBNAIL_GALLERY_READ: 'true' })).toThrow('Missing private thumbnail storage')
    expect(() => replicaSettings(base)).toThrow('Missing trusted thumbnail workers')
    expect(() => replicaSettings({ THUMBNAIL_REPLICA_ROOT: '/tmp/../tmp/replicas' })).toThrow('Invalid thumbnail replica configuration')
    expect(() => replicaSettings({ THUMBNAIL_FREE_MIB: '-1' })).toThrow('Invalid thumbnail replica configuration')
  })

  test('does not start People storage when no People resolver is registered', async () => {
    const root = await mkdtemp(join(tmpdir(), 'replica-config-'))
    const previous = { ...process.env }
    Object.assign(process.env, { DATABASE_URL: 'mysql://fixture:fixture@127.0.0.1:1/unused',
      FRONTEND_URL: 'http://localhost:3000', JWT_ACCESS_SECRET: 'x'.repeat(32), TOKEN_ENCRYPTION_KEY: 'x'.repeat(32) })
    try {
      const { startThumbnailReplicas } = await import('../src/modules/thumbnail-replicas/runtime.js')
      const settings = replicaSettings({ THUMBNAIL_REPLICA_ROOT: root, THUMBNAIL_PEOPLE_READ: 'true',
        THUMBNAIL_PEOPLE_WRITE: 'true', THUMBNAIL_REPLICA_WORKERS: 'worker' })
      const stop = await startThumbnailReplicas(settings)
      try { expect(await readdir(root)).toEqual([]) } finally { stop() }
    } finally {
      for (const name of ['DATABASE_URL', 'FRONTEND_URL', 'JWT_ACCESS_SECRET', 'TOKEN_ENCRYPTION_KEY'] as const) {
        if (previous[name] === undefined) delete process.env[name]
        else process.env[name] = previous[name]
      }
      await rm(root, { recursive: true, force: true })
    }
  })
})
