import { describe, expect, test } from 'bun:test'
import type { Cover, Target } from '../src/modules/thumbnail-replicas/contract.js'
import type { ReplicaDisk } from '../src/modules/thumbnail-replicas/disk.js'
import { createMaintenance } from '../src/modules/thumbnail-replicas/maintenance.js'
import { replicaSettings } from '../src/modules/thumbnail-replicas/config.js'
import { prisma } from '../src/config/prisma.js'
import { createSweep } from '../src/modules/thumbnail-replicas/maintenance-sweep.js'

const target = (userId: string, id: string): Target => ({ userId, id, kind: 'gallery' })

describe('replica maintenance sweep', () => {
  test('reauthorizes per owner and removes only revoked, superseded or malformed copies', async () => {
    const identities = new Map<string, Target | undefined>([
      ['healthy', target('one', 'a')], ['stale', target('one', 'b')],
      ['revoked', target('two', 'c')], ['malformed', undefined],
    ])
    const removed: string[] = []
    const calls: Target[][] = []
    const disk = {
      kind: 'gallery', revisions: () => identities.keys(),
      identity: async (revision: string) => identities.get(revision),
      remove: async (revision: string) => { removed.push(revision) },
    } as unknown as ReplicaDisk
    await createSweep({ disk: kind => kind === 'gallery' ? disk : undefined, resolve: async targets => {
      calls.push(targets)
      return targets.map(item => item.id === 'c' ? undefined : ({ target: item,
        revision: item.id === 'a' ? 'healthy' : 'new' } as Cover))
    } })()
    expect(removed.sort()).toEqual(['malformed', 'revoked', 'stale'])
    expect(calls.map(group => group.map(item => item.userId))).toEqual([['one', 'one'], ['two']])
  })

  test('forgets missing indexed files and cools down completed traversals', async () => {
    let time = 1000
    let scans = 0
    const removed: string[] = []
    const disk = { kind: 'gallery', revisions: () => { scans++; return ['missing'].values() },
      identity: async () => { throw Object.assign(new Error('missing'), { code: 'ENOENT' }) },
      remove: async (revision: string) => { removed.push(revision) } } as unknown as ReplicaDisk
    const sweep = createSweep({ disk: kind => kind === 'gallery' ? disk : undefined,
      resolve: async () => [], now: () => time })
    await sweep()
    await sweep()
    expect(removed).toEqual(['missing'])
    expect(scans).toBe(1)
    time += 1_800_001
    await sweep()
    expect(scans).toBe(2)
  })

  test('keeps copies on resolver failures and advances in bounded pages', async () => {
    const ids = Array.from({ length: 45 }, (_, index) => String(index))
    const removed: string[] = []
    const batches: number[] = []
    const disk = {
      kind: 'gallery', revisions: () => ids.values(), identity: async (id: string) => target('owner', id),
      remove: async (revision: string) => { removed.push(revision) },
    } as unknown as ReplicaDisk
    const sweep = createSweep({ disk: kind => kind === 'gallery' ? disk : undefined, resolve: async targets => {
      batches.push(targets.length)
      throw new Error('temporary')
    } })
    await sweep()
    await sweep()
    expect(batches).toEqual([40, 5])
    expect(removed).toEqual([])
  })
})


describe('replica publication discovery', () => {
  test('discovers new manual publications without hydrating history, and respects a full disk', async () => {
    let time = 100_000
    let full = true
    let reads = 0
    const queries: unknown[] = []
    const hints: Target[] = []
    const row = { fileId: 'file', updatedAt: new Date(101_000), file: { userId: 'owner' } }
    const db = { thumbnailOverride: { findMany: async (query: unknown) => {
      queries.push(query)
      reads++
      return reads <= 2 ? [row] : []
    } } } as unknown as typeof prisma
    const disk = { revisions: () => [][Symbol.iterator](), has: () => false,
      stats: () => ({ allocated: full ? 1000 : 0, budget: 1000 }) } as unknown as ReplicaDisk
    const settings = replicaSettings({ THUMBNAIL_REPLICA_ROOT: '/tmp/replicas', THUMBNAIL_GALLERY_WRITE: 'true',
      THUMBNAIL_REPLICA_WORKERS: 'worker' })
    const maintenance = createMaintenance({ settings, disk: kind => kind === 'gallery' ? disk : undefined,
      hint: item => hints.push(item), resolve: async targets => targets.map(item => ({ target: item,
        revision: 'new', artifact: { receipt: { bytes: 10 } } } as Cover)) }, { db, now: () => time })
    time += 1000
    await maintenance.tick()
    expect(hints).toEqual([])
    full = false
    await maintenance.tick()
    expect(hints).toEqual([target('owner', 'file')])
    const query = queries[0] as { where: { updatedAt: { gte: Date } } }
    expect(query.where.updatedAt.gte.getTime()).toBe(100_000)
    expect(reads).toBe(2)
    maintenance.stop()
    await maintenance.tick()
    expect(reads).toBe(2)
  })

  test('stopping during reauthorization prevents hints', async () => {
    let release: ((covers: (Cover | undefined)[]) => void) | undefined
    const db = { thumbnailOverride: { findMany: async () => [{ fileId: 'file', updatedAt: new Date(),
      file: { userId: 'owner' } }] } } as unknown as typeof prisma
    const disk = { revisions: () => [][Symbol.iterator](), has: () => false,
      stats: () => ({ allocated: 0, budget: 1000 }) } as unknown as ReplicaDisk
    const settings = replicaSettings({ THUMBNAIL_REPLICA_ROOT: '/tmp/replicas', THUMBNAIL_GALLERY_WRITE: 'true',
      THUMBNAIL_REPLICA_WORKERS: 'worker' })
    const hints: Target[] = []
    const maintenance = createMaintenance({ settings, disk: kind => kind === 'gallery' ? disk : undefined,
      hint: item => hints.push(item), resolve: () => new Promise(resolve => { release = resolve }) }, { db })
    const pending = maintenance.tick()
    while (!release) await Promise.resolve()
    maintenance.stop()
    release([{ target: target('owner', 'file'), revision: 'new', artifact: { receipt: { bytes: 10 } } } as Cover])
    await pending
    expect(hints).toEqual([])
  })
})
