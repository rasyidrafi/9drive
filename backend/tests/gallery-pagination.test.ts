import assert from 'node:assert/strict'
import { beforeEach, test } from 'node:test'
import type { Request, Response as ExpressResponse } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const {
  galleryRouter, encodeGalleryCursor, decodeGalleryCursor, localDayRangeUtc,
} = require('../src/modules/gallery/gallery.routes.js')
const token = signAccessToken({ sub: 'owner', sid: 'session' })

// In-memory stand-in for the file/album tables. The matcher honours the
// where shapes the gallery router builds (owner, status, mime kinds, name /
// galleryAt search ORs, the keyset cursor OR, and the albumFiles membership
// scoped by album owner), plus orderBy/take, so pagination runs exactly as
// it would against Prisma/MySQL. No listener, database, or secrets involved.
type Row = {
  id: string; userId: string; status: string; name: string; mimeType: string
  starred: boolean; createdAt: Date; capturedAt: Date | null; galleryAt: Date
}
type AlbumRow = { id: string; userId: string }

const db = {
  files: new Map<string, Row>(),
  albums: new Map<string, AlbumRow>(),
  links: [] as Array<{ albumId: string; fileId: string }>,
  lastArgs: null as any,
}

function reset() {
  db.files.clear(); db.albums.clear(); db.links.length = 0; db.lastArgs = null
}
function addFile(over: Partial<Row> & { id: string }) {
  const galleryAt = over.galleryAt ?? over.createdAt ?? new Date('2026-01-01T00:00:00.000Z')
  const row: Row = {
    userId: 'owner', status: 'active', name: `${over.id}.jpg`, mimeType: 'image/jpeg',
    starred: false, createdAt: galleryAt, capturedAt: null, galleryAt, ...over,
  }
  db.files.set(row.id, row)
  return row
}
function addAlbum(id: string, userId = 'owner') {
  db.albums.set(id, { id, userId })
}
function link(albumId: string, fileId: string) {
  db.links.push({ albumId, fileId })
}

const time = (value: Date | string) => (value instanceof Date ? value.getTime() : new Date(value).getTime())

function matchesLink(linkRow: { albumId: string; fileId: string }, some: any = {}): boolean {
  if (some.albumId !== undefined && linkRow.albumId !== some.albumId) return false
  if (some.fileId !== undefined && linkRow.fileId !== some.fileId) return false
  const owner = some.album?.userId ?? some.album?.is?.userId
  if (owner !== undefined && db.albums.get(linkRow.albumId)?.userId !== owner) return false
  return true
}

function matchesWhere(row: Row, where: any = {}): boolean {
  for (const [key, cond] of Object.entries(where) as Array<[string, any]>) {
    if (key === 'AND') {
      if (!cond.every((sub: any) => matchesWhere(row, sub))) return false
    } else if (key === 'OR') {
      if (!cond.some((sub: any) => matchesWhere(row, sub))) return false
    } else if (key === 'userId' || key === 'status' || key === 'starred') {
      if ((row as any)[key] !== cond) return false
    } else if (key === 'id') {
      if (typeof cond === 'string') { if (row.id !== cond) return false } else {
        if (cond.lt !== undefined && !(row.id < cond.lt)) return false
        if (cond.gt !== undefined && !(row.id > cond.gt)) return false
        if (cond.lte !== undefined && !(row.id <= cond.lte)) return false
        if (cond.gte !== undefined && !(row.id >= cond.gte)) return false
      }
    } else if (key === 'mimeType') {
      if (typeof cond === 'string') { if (row.mimeType !== cond) return false } else if (cond.startsWith !== undefined) {
        if (!row.mimeType.startsWith(cond.startsWith)) return false
      }
    } else if (key === 'name') {
      // MySQL's usual case-insensitive collation makes `contains` insensitive.
      if (cond?.contains !== undefined && !row.name.toLowerCase().includes(String(cond.contains).toLowerCase())) return false
    } else if (key === 'galleryAt') {
      const t = row.galleryAt.getTime()
      if (cond instanceof Date || typeof cond === 'string') {
        if (t !== time(cond)) return false
      } else {
        if (cond.lt !== undefined && !(t < time(cond.lt))) return false
        if (cond.lte !== undefined && !(t <= time(cond.lte))) return false
        if (cond.gt !== undefined && !(t > time(cond.gt))) return false
        if (cond.gte !== undefined && !(t >= time(cond.gte))) return false
      }
    } else if (key === 'albumFiles') {
      if (!db.links.some((linkRow) => linkRow.fileId === row.id && matchesLink(linkRow, cond.some))) return false
    } else {
      return false
    }
  }
  return true
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))

Reflect.set(prisma.file, 'findMany', async (args: any = {}) => {
  db.lastArgs = args
  const { where = {}, orderBy, take, select } = args
  let rows = [...db.files.values()].filter((row) => matchesWhere(row, where))
  const specs = (Array.isArray(orderBy) ? orderBy : [orderBy]).filter(Boolean)
  rows.sort((a, b) => {
    for (const spec of specs) {
      for (const [field, dir] of Object.entries(spec) as Array<[string, string]>) {
        const av: any = (a as any)[field]
        const bv: any = (b as any)[field]
        const diff = av instanceof Date ? av.getTime() - bv.getTime() : av < bv ? -1 : av > bv ? 1 : 0
        if (diff) return dir === 'desc' ? -diff : diff
      }
    }
    return 0
  })
  if (typeof take === 'number') rows = rows.slice(0, take)
  if (!select) return rows
  return rows.map((row) => {
    const picked: any = {}
    for (const field of Object.keys(select)) if (select[field]) picked[field] = (row as any)[field]
    return picked
  })
})

function call(query: Record<string, string> = {}, opts: { authenticated?: boolean } = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req: any = {
      method: 'GET', url: '/', query, params: {},
      header: () => opts.authenticated === false ? undefined : `Bearer ${token}`,
    }
    const res: any = {
      statusCode: 200, headersSent: false,
      status(code: number) { this.statusCode = code; return this },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this },
    }
    const next = (error?: any) => {
      if (!error) return reject(new Error('Unexpected next()'))
      return errorMiddleware(error, req, res, () => reject(error))
    }
    galleryRouter(req as unknown as Request, res as unknown as ExpressResponse, next)
  })
}

const ids = (body: any) => body.files.map((file: any) => file.id)

async function walkAll(query: Record<string, string>) {
  const seen: string[] = []
  let cursor: string | undefined
  for (let page = 0; page < 20; page++) {
    const { status, body } = await call({ ...query, ...(cursor ? { cursor } : {}) })
    assert.equal(status, 200)
    seen.push(...ids(body))
    cursor = body.nextCursor ?? undefined
    if (!cursor) return seen
  }
  assert.fail('pagination did not terminate')
}

beforeEach(reset)

test('gallery requires authentication', async () => {
  assert.deepEqual(await call({}, { authenticated: false }), {
    status: 401, body: { code: 'AUTH_REQUIRED', message: 'Bearer token required.' },
  })
})

test('defaults: owner-only active media, newest first, exact serialized shape', async () => {
  addFile({
    id: 'newest', name: 'beach.jpg', galleryAt: new Date('2026-01-03T10:00:00Z'),
    createdAt: new Date('2026-01-04T10:00:00Z'), capturedAt: new Date('2025-12-25T09:00:00Z'),
  })
  addFile({ id: 'clip', name: 'clip.mp4', mimeType: 'video/mp4', galleryAt: new Date('2026-01-02T10:00:00Z'), starred: true })
  addFile({ id: 'oldest', galleryAt: new Date('2026-01-01T10:00:00Z') })
  addFile({ id: 'doc', name: 'notes.pdf', mimeType: 'application/pdf', galleryAt: new Date('2026-01-05T10:00:00Z') })
  addFile({ id: 'trashed', status: 'deleted', galleryAt: new Date('2026-01-06T10:00:00Z') })
  addFile({ id: 'foreign', userId: 'someone-else', galleryAt: new Date('2026-01-07T10:00:00Z') })

  const { status, body } = await call()
  assert.equal(status, 200)
  assert.equal(body.nextCursor, null)
  assert.deepEqual(body.files, [
    {
      id: 'newest', name: 'beach.jpg', mimeType: 'image/jpeg',
      createdAt: '2026-01-04T10:00:00.000Z', capturedAt: '2025-12-25T09:00:00.000Z',
      galleryAt: '2026-01-03T10:00:00.000Z', starred: false,
    },
    {
      id: 'clip', name: 'clip.mp4', mimeType: 'video/mp4',
      createdAt: '2026-01-02T10:00:00.000Z', capturedAt: null,
      galleryAt: '2026-01-02T10:00:00.000Z', starred: true,
    },
    {
      id: 'oldest', name: 'oldest.jpg', mimeType: 'image/jpeg',
      createdAt: '2026-01-01T10:00:00.000Z', capturedAt: null,
      galleryAt: '2026-01-01T10:00:00.000Z', starred: false,
    },
  ])
  assert.equal(db.lastArgs.where.userId, 'owner')
  assert.equal(db.lastArgs.where.status, 'active')
  assert.equal(db.lastArgs.take, 61) // default limit 60, plus one probe row
  assert.deepEqual(db.lastArgs.orderBy, [{ galleryAt: 'desc' }, { id: 'desc' }])
  assert.deepEqual(
    Object.keys(db.lastArgs.select).sort(),
    ['capturedAt', 'createdAt', 'galleryAt', 'id', 'mimeType', 'name', 'starred'],
  )
})

test('keyset pagination walks (galleryAt, id) ties in both orders without gaps or repeats', async () => {
  const t = new Date('2026-02-01T12:00:00Z')
  addFile({ id: 'a', galleryAt: t })
  addFile({ id: 'b', galleryAt: t })
  addFile({ id: 'c', galleryAt: t })
  addFile({ id: 'd', galleryAt: new Date('2026-01-01T12:00:00Z') })
  addFile({ id: 'e', galleryAt: new Date('2026-03-01T12:00:00Z') })

  assert.deepEqual(await walkAll({ limit: '2', order: 'desc' }), ['e', 'c', 'b', 'a', 'd'])
  assert.deepEqual(await walkAll({ limit: '2', order: 'asc' }), ['d', 'a', 'b', 'c', 'e'])
  assert.deepEqual(await walkAll({ limit: '5' }), ['e', 'c', 'b', 'a', 'd'])

  // An exactly-full final page still reports nextCursor: null.
  const last = await call({ limit: '2', cursor: encodeGalleryCursor({ galleryAt: t, id: 'a' }) })
  assert.deepEqual(ids(last.body), ['d'])
  assert.equal(last.body.nextCursor, null)
})

test('a cursor stays stable when a newer file is inserted between pages', async () => {
  addFile({ id: 't4', galleryAt: new Date('2026-01-04T00:00:00Z') })
  addFile({ id: 't3', galleryAt: new Date('2026-01-03T00:00:00Z') })
  addFile({ id: 't2', galleryAt: new Date('2026-01-02T00:00:00Z') })
  addFile({ id: 't1', galleryAt: new Date('2026-01-01T00:00:00Z') })

  const page1 = await call({ limit: '2' })
  assert.deepEqual(ids(page1.body), ['t4', 't3'])
  assert.equal(typeof page1.body.nextCursor, 'string')

  addFile({ id: 't5', galleryAt: new Date('2026-01-05T00:00:00Z') })
  const page2 = await call({ limit: '2', cursor: page1.body.nextCursor })
  assert.deepEqual(ids(page2.body), ['t2', 't1'])
  assert.equal(page2.body.nextCursor, null)
})

test('kind and starred filters compose with pagination', async () => {
  addFile({ id: 'photo-star', starred: true, galleryAt: new Date('2026-01-03T00:00:00Z') })
  addFile({ id: 'photo-plain', galleryAt: new Date('2026-01-02T00:00:00Z') })
  addFile({ id: 'video-star', mimeType: 'video/mp4', starred: true, galleryAt: new Date('2026-01-04T00:00:00Z') })
  addFile({ id: 'video-plain', mimeType: 'video/webm', galleryAt: new Date('2026-01-01T00:00:00Z') })

  assert.deepEqual(ids((await call({ kind: 'photo' })).body), ['photo-star', 'photo-plain'])
  assert.deepEqual(ids((await call({ kind: 'video' })).body), ['video-star', 'video-plain'])
  assert.deepEqual(ids((await call({ kind: 'all', starred: '1' })).body), ['video-star', 'photo-star'])
  assert.deepEqual(ids((await call({ kind: 'video', starred: '1' })).body), ['video-star'])
  assert.deepEqual(await walkAll({ kind: 'photo', limit: '1' }), ['photo-star', 'photo-plain'])
})

test('q matches filenames (trimmed, case-insensitive)', async () => {
  addFile({ id: 'beach-day', name: 'Beach day.jpg', galleryAt: new Date('2026-01-02T00:00:00Z') })
  addFile({ id: 'beach-clip', name: 'beach-clip.mp4', mimeType: 'video/mp4', galleryAt: new Date('2026-01-03T00:00:00Z') })
  addFile({ id: 'mountain', name: 'mountain.png', mimeType: 'image/png', galleryAt: new Date('2026-01-04T00:00:00Z') })

  assert.deepEqual(ids((await call({ q: ' beach ' })).body), ['beach-clip', 'beach-day'])
  assert.deepEqual(ids((await call({ q: 'DAY' })).body), ['beach-day'])
  assert.deepEqual(ids((await call({ q: '' })).body), ['mountain', 'beach-clip', 'beach-day'])
})

test('q as YYYY-MM-DD matches the local gallery day given tzOffset, or the name', async () => {
  // 23:30 UTC on Dec 31 is already Jan 1 at UTC+2 (getTimezoneOffset() === -120).
  addFile({ id: 'cross', name: 'cross.jpg', galleryAt: new Date('2025-12-31T23:30:00Z') })
  addFile({ id: 'morning', name: 'morning.jpg', galleryAt: new Date('2026-01-01T01:00:00Z') })
  addFile({ id: 'prev', name: 'prev.jpg', galleryAt: new Date('2025-12-31T12:00:00Z') })
  addFile({ id: 'named', name: '2026-01-01-notes.jpg', galleryAt: new Date('2020-06-01T00:00:00Z') })

  const plusTwo = await call({ q: '2026-01-01', tzOffset: '-120' })
  assert.deepEqual(ids(plusTwo.body), ['morning', 'cross', 'named'])

  const utc = await call({ q: '2026-01-01', tzOffset: '0' })
  assert.deepEqual(ids(utc.body), ['morning', 'named'])

  const utcPrevDay = await call({ q: '2025-12-31', tzOffset: '0' })
  assert.deepEqual(ids(utcPrevDay.body), ['cross', 'prev'])

  // The date range reaches the database as galleryAt bounds, not post-filtering.
  const rangeWhere = JSON.stringify(db.lastArgs.where)
  assert.match(rangeWhere, /2025-12-31T00:00:00\.000Z|2025-12-31T00:00:00(\.\d+)?Z/)
})

test('albumId is scoped to albums owned by the caller', async () => {
  addAlbum('mine')
  addAlbum('theirs', 'someone-else')
  addFile({ id: 'f1', galleryAt: new Date('2026-01-03T00:00:00Z') })
  addFile({ id: 'f2', galleryAt: new Date('2026-01-02T00:00:00Z') })
  addFile({ id: 'f3', galleryAt: new Date('2026-01-04T00:00:00Z') })
  link('mine', 'f1'); link('mine', 'f2'); link('theirs', 'f3')

  assert.deepEqual(ids((await call({ albumId: 'mine' })).body), ['f1', 'f2'])
  assert.deepEqual(await walkAll({ albumId: 'mine', limit: '1' }), ['f1', 'f2'])

  // Foreign and missing albums leak nothing: an empty page, not an error.
  assert.deepEqual((await call({ albumId: 'theirs' })).body, { files: [], nextCursor: null })
  assert.deepEqual((await call({ albumId: 'no-such-album' })).body, { files: [], nextCursor: null })
})

test('invalid cursors and parameters are rejected before any query', async () => {
  addFile({ id: 'f1' })
  for (const cursor of ['garbage!!!', Buffer.from('{}').toString('base64url'), Buffer.from('{"g":"nope","i":"x"}').toString('base64url')]) {
    const result = await call({ cursor })
    assert.equal(result.status, 400, cursor)
    assert.equal(result.body.code, 'INVALID_CURSOR')
  }
  for (const query of [
    { limit: '0' }, { limit: '101' }, { limit: 'abc' }, { kind: 'media' },
    { order: 'newest' }, { tzOffset: '9999' }, { tzOffset: '1.5' }, { starred: 'yes' },
  ]) {
    const result = await call(query)
    assert.equal(result.status, 400, JSON.stringify(query))
    assert.equal(result.body.code, 'VALIDATION_ERROR')
  }
})

test('cursor and local-day helpers round-trip and reject impossible dates', () => {
  const at = new Date('2026-01-01T12:34:56.789Z')
  const decoded = decodeGalleryCursor(encodeGalleryCursor({ galleryAt: at, id: 'file-1' }))
  assert.equal(decoded.id, 'file-1')
  assert.equal(decoded.galleryAt.getTime(), at.getTime())
  assert.equal(
    decodeGalleryCursor(encodeGalleryCursor({ galleryAt: '2026-01-01T12:34:56.789Z', id: 's' })).id,
    's',
  )
  assert.throws(() => decodeGalleryCursor('%%%'), (error: any) => error.code === 'INVALID_CURSOR')

  assert.deepEqual(
    [localDayRangeUtc('2026-01-01', -120)?.start.toISOString(), localDayRangeUtc('2026-01-01', -120)?.end.toISOString()],
    ['2025-12-31T22:00:00.000Z', '2026-01-01T22:00:00.000Z'],
  )
  assert.deepEqual(
    [localDayRangeUtc('2026-01-01', 300)?.start.toISOString(), localDayRangeUtc('2026-01-01', 300)?.end.toISOString()],
    ['2026-01-01T05:00:00.000Z', '2026-01-02T05:00:00.000Z'],
  )
  assert.equal(localDayRangeUtc('2026-02-30', 0), null) // not a real calendar day
  assert.equal(localDayRangeUtc('2026-1-1', 0), null) // not zero-padded YYYY-MM-DD
  assert.equal(localDayRangeUtc('beach', 0), null)
})
