import { beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Request, Response as ExpressResponse } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@127.0.0.1:1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const { thumbnailVersion } = require('../src/modules/media/version.js')
const {
  galleryRouter, encodeGalleryCursor, decodeGalleryCursor, localDayRangeUtc, buildGalleryQuery,
} = require('../src/modules/gallery/gallery.routes.js')
const token = signAccessToken({ sub: 'owner', sid: 'session' })

test('gallery attribute sorts seek by exact key and id, without forcing the date index', () => {
  const { encodeAttributeCursor } = require('../src/modules/gallery/cursor.js')
  const row = { id: 'tie', name: 'a photo.jpg', sizeBytes: 9007199254740993n }
  for (const order of ['largest', 'smallest', 'name', 'name-desc']) {
    const cursor = encodeAttributeCursor(row, order)
    const query = buildGalleryQuery('owner', { order, cursor, kind: 'all', limit: 2, tzOffset: 0 })
    const column = order.startsWith('name') ? 'files.name' : 'files.size_bytes'
    const desc = order === 'largest' || order === 'name-desc'
    const direction = desc ? 'DESC' : 'ASC'
    assert.ok(query.sql.includes(`ORDER BY ${column} ${direction}, files.id ${direction}`))
    assert.ok(query.sql.includes(`${column} ${desc ? '<' : '>'} ?`))
    assert.ok(!query.sql.includes('FORCE INDEX'))
    const value = order.startsWith('name') ? row.name : row.sizeBytes
    assert.deepEqual(query.values, ['owner', value, value, row.id, 3])
    assert.throws(() => buildGalleryQuery('owner', { cursor, order: 'desc' }), /Invalid cursor/)
  }
})

test('numbered gallery queries use stable ordering and a bounded offset for every sort', () => {
  for (const order of ['asc', 'desc', 'name', 'name-desc', 'largest', 'smallest']) {
    const query = buildGalleryQuery('owner', { order, page: 3, kind: 'all', limit: 40, tzOffset: 0 })
    assert.match(query.sql, /ORDER BY .*files\.id (?:ASC|DESC)/)
    assert.match(query.sql, /LIMIT \?\s+OFFSET \?/)
    assert.deepEqual(query.values.slice(-2), [40, 80])
  }
})

// In-memory stand-in for the file/album tables. The gallery router now sends
// one parameterized statement ($queryRaw) to MySQL; the mock below interprets
// that SQL text + bound values against the in-memory rows so pagination runs
// with exactly the same semantics (owner, status, mime kinds, name LIKE with
// ESCAPE, the (gallery_at, id) tuple keyset seek, the local-day range OR, and
// the album EXISTS scoped by album owner), plus ORDER BY / LIMIT. Unknown SQL
// shapes fail loudly instead of being silently ignored. No listener,
// database, or secrets involved.
type Row = {
  id: string; userId: string; status: string; name: string; mimeType: string
  starred: boolean; createdAt: Date; capturedAt: Date | null; galleryAt: Date
  provider: string; connectedAccountId: string; providerFileId: string; checksum: string | null; sizeBytes: bigint
}
type AlbumRow = { id: string; userId: string }

const db = {
  files: new Map<string, Row>(),
  albums: new Map<string, AlbumRow>(),
  links: [] as Array<{ albumId: string; fileId: string }>,
  lastQuery: null as null | { sql: string; values: any[] },
  lastArgs: null as any,
  queries: [] as string[],
}

function reset() {
  db.files.clear(); db.albums.clear(); db.links.length = 0; db.lastQuery = null; db.lastArgs = null; db.queries.length = 0
}
function addFile(over: Partial<Row> & { id: string }) {
  const galleryAt = over.galleryAt ?? over.createdAt ?? new Date('2026-01-01T00:00:00.000Z')
  const row: Row = {
    userId: 'owner', status: 'active', name: `${over.id}.jpg`, mimeType: 'image/jpeg',
    provider: 's3', connectedAccountId: 'account', providerFileId: `private/${over.id}`, checksum: null, sizeBytes: 123n,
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

/** MySQL LIKE with ESCAPE '!', case-insensitive (utf8mb4_unicode_ci collation). */
function likeMatches(value: string, pattern: string): boolean {
  let source = '^'
  for (let i = 0; i < pattern.length; i++) {
    const ch = pattern[i]
    if (ch === '!') {
      const next = pattern[++i]
      source += next === undefined ? '\\\\' : next.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
    } else if (ch === '%') source += '[\\s\\S]*'
    else if (ch === '_') source += '[\\s\\S]'
    else source += ch.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  source += '$'
  return new RegExp(source, 'i').test(value)
}

function runGalleryQuery(query: any): any[] {
  const sql: string = String(query.sql).replace(/\s+/g, ' ').trim()
  db.queries.push(sql)
  const values: any[] = Array.isArray(query.values) ? query.values : []
  db.lastQuery = { sql, values }
  db.lastArgs = { sql, values } // kept for shape assertions in the tests below
  let p = 0
  const next = () => values[p++]
  const fail = (): never => { throw new Error(`Unsupported gallery SQL shape: ${sql}`) }

  const isCount = sql.startsWith('SELECT COUNT(*) AS total')
  if (!isCount && !sql.startsWith('SELECT files.id AS id')) fail()
  if (!sql.includes('FROM files')) fail()

  // Bound parameters are consumed in textual order: user, album, search,
  // cursor, limit. Literals (status, mime prefixes, TRUE) bind nothing.
  let userId: string | undefined
  if (sql.includes('files.user_id = ?')) userId = next()
  else fail()
  if (!sql.includes("files.status = 'active'")) fail()

  let kind: 'all' | 'photo' | 'video' | null = null
  if (sql.includes("(files.mime_type LIKE 'image/%' OR files.mime_type LIKE 'video/%')")) kind = 'all'
  else if (sql.includes("files.mime_type LIKE 'image/%'")) kind = 'photo'
  else if (sql.includes("files.mime_type LIKE 'video/%'")) kind = 'video'
  else fail()
  const starredOnly = sql.includes('files.starred = TRUE')

  let albumId: string | undefined
  let albumUserId: string | undefined
  if (sql.includes('EXISTS (')) {
    if (!sql.includes('INNER JOIN albums ON albums.id = album_files.album_id')) fail()
    albumId = next()
    albumUserId = next()
  }

  let namePattern: string | undefined
  let rangeStart: any
  let rangeEnd: any
  const hasNameLike = sql.includes("files.name LIKE ? ESCAPE '!'")
  if (hasNameLike) {
    namePattern = next()
    if (sql.includes('(files.gallery_at >= ? AND files.gallery_at < ?')) {
      rangeStart = next()
      rangeEnd = next()
    }
  }

  let cursorGalleryAt: any
  let cursorId: string | undefined
  let cursorDir: 'lt' | 'gt' | null = null
  if (sql.includes('files.gallery_at = ? AND files.id < ?')) {
    cursorGalleryAt = next(); assert.deepEqual(next(), cursorGalleryAt); cursorId = next(); cursorDir = 'lt'
  } else if (sql.includes('files.gallery_at = ? AND files.id > ?')) {
    cursorGalleryAt = next(); assert.deepEqual(next(), cursorGalleryAt); cursorId = next(); cursorDir = 'gt'
  } else if (sql.includes('files.gallery_at < ?') || sql.includes('files.gallery_at > ?') || sql.includes('files.gallery_at <= ?')) {
    // gallery_at bounds belonging to the local-day search only (no cursor).
  }

  const orderMatch = /ORDER BY files\.gallery_at (ASC|DESC), files\.id (ASC|DESC) LIMIT \?(?: OFFSET \?)?$/.exec(sql)
  if (!isCount && (!orderMatch || orderMatch[1] !== orderMatch[2])) return fail()
  const descending = orderMatch?.[1] === 'DESC'
  const limit = isCount ? undefined : next()
  const offset = sql.includes(' OFFSET ?') ? next() : 0
  if (p !== values.length) fail()

  const matches = (row: Row): boolean => {
    if (row.userId !== userId) return false
    if (row.status !== 'active') return false
    if (kind === 'photo' && !row.mimeType.startsWith('image/')) return false
    if (kind === 'video' && !row.mimeType.startsWith('video/')) return false
    if (kind === 'all' && !row.mimeType.startsWith('image/') && !row.mimeType.startsWith('video/')) return false
    if (starredOnly && row.starred !== true) return false
    if (albumId !== undefined) {
      const ok = db.links.some((linkRow) =>
        linkRow.fileId === row.id &&
        linkRow.albumId === albumId &&
        db.albums.get(linkRow.albumId)?.userId === albumUserId)
      if (!ok) return false
    }
    if (namePattern !== undefined) {
      const byName = likeMatches(row.name, namePattern)
      const byDay = rangeStart !== undefined &&
        row.galleryAt.getTime() >= time(rangeStart) && row.galleryAt.getTime() < time(rangeEnd)
      if (!byName && !byDay) return false
    }
    if (cursorDir) {
      const t = row.galleryAt.getTime()
      const c = time(cursorGalleryAt)
      if (cursorDir === 'lt' && !(t < c || (t === c && row.id < cursorId!))) return false
      if (cursorDir === 'gt' && !(t > c || (t === c && row.id > cursorId!))) return false
    }
    return true
  }

  let rows = [...db.files.values()].filter(matches)
  if (isCount) return [{ total: BigInt(rows.length) }]
  rows.sort((a, b) => {
    const diff = a.galleryAt.getTime() - b.galleryAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
    return descending ? -diff : diff
  })
  if (typeof limit === 'number') rows = rows.slice(offset, offset + limit)
  return rows.map((row) => ({
    id: row.id, name: row.name, mimeType: row.mimeType,
    createdAt: row.createdAt, capturedAt: row.capturedAt,
    galleryAt: row.galleryAt, starred: row.starred,
    userId: row.userId, provider: row.provider, connectedAccountId: row.connectedAccountId,
    providerFileId: row.providerFileId, checksum: row.checksum, sizeBytes: row.sizeBytes,
  }))
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))

Reflect.set(prisma, '$queryRaw', async (query: any) => runGalleryQuery(query))

function call(query: Record<string, string> = {}, opts: { authenticated?: boolean } = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req: any = {
      method: 'GET', url: '/', query, params: {},
      header: () => opts.authenticated === false ? undefined : `Bearer ${token}`,
    }
    const res: any = {
      statusCode: 200, headersSent: false,
      set() { return this },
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

/** The SQL the route last sent to MySQL, with bound values rendered for assertions. */
function lastSql() {
  assert.ok(db.lastQuery, 'expected a gallery query to have been issued')
  return db.lastQuery
}
function lastValuesIso() {
  return lastSql().values.map((v) => (v instanceof Date ? v.toISOString() : v))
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
      id: 'newest', name: 'beach.jpg', mimeType: 'image/jpeg', sizeBytes: '123',
      createdAt: '2026-01-04T10:00:00.000Z', capturedAt: '2025-12-25T09:00:00.000Z',
      galleryAt: '2026-01-03T10:00:00.000Z', starred: false, thumbnailPositionX: 0.5, thumbnailPositionY: 0.5,
      thumbnailVersion: thumbnailVersion(db.files.get('newest')),
      compressed: false,
    },
    {
      id: 'clip', name: 'clip.mp4', mimeType: 'video/mp4', sizeBytes: '123',
      createdAt: '2026-01-02T10:00:00.000Z', capturedAt: null,
      galleryAt: '2026-01-02T10:00:00.000Z', starred: true, thumbnailPositionX: 0.5, thumbnailPositionY: 0.5,
      thumbnailVersion: thumbnailVersion(db.files.get('clip')),
      compressed: false,
    },
    {
      id: 'oldest', name: 'oldest.jpg', mimeType: 'image/jpeg', sizeBytes: '123',
      createdAt: '2026-01-01T10:00:00.000Z', capturedAt: null,
      galleryAt: '2026-01-01T10:00:00.000Z', starred: false, thumbnailPositionX: 0.5, thumbnailPositionY: 0.5,
      thumbnailVersion: thumbnailVersion(db.files.get('oldest')),
      compressed: false,
    },
  ])
  const { sql, values } = lastSql()
  assert.match(sql, /files\.user_id = \?/)
  assert.equal(values[0], 'owner')
  assert.match(sql, /files\.status = 'active'/)
  assert.equal(values[values.length - 1], 61) // default limit 60, plus one probe row
  assert.match(sql, /ORDER BY files\.gallery_at DESC, files\.id DESC/)
  for (const column of ['files.id AS id', 'files.name AS name', 'files.mime_type AS mimeType',
    'files.created_at AS createdAt', 'files.captured_at AS capturedAt',
    'files.gallery_at AS galleryAt', 'files.starred AS starred']) {
    assert.ok(sql.includes(column), `missing selected column: ${column}`)
  }
  assert.doesNotMatch(sql, /(?<!\w)count\s*\(/i) // keyset pagination, no global counts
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

test('deep pages explicitly seek by date and break ties by id', async () => {
  const t = new Date('2026-01-15T10:00:00Z')
  addFile({ id: 'x1', galleryAt: t })
  addFile({ id: 'x2', galleryAt: new Date('2026-01-14T10:00:00Z') })

  const descCursor = encodeGalleryCursor({ galleryAt: t, id: 'x1' })
  const desc = await call({ limit: '1', order: 'desc', cursor: descCursor })
  assert.deepEqual(ids(desc.body), ['x2'])
  assert.match(lastSql().sql, /files\.gallery_at = \? AND files\.id < \?/)
  assert.doesNotMatch(lastSql().sql, /OFFSET/)
  assert.ok(lastValuesIso().includes('2026-01-15T10:00:00.000Z'))
  assert.ok(lastSql().values.includes('x1'))

  const asc = await call({ limit: '1', order: 'asc', cursor: descCursor })
  assert.match(lastSql().sql, /files\.gallery_at = \? AND files\.id > \?/)
  assert.match(lastSql().sql, /ORDER BY files\.gallery_at ASC, files\.id ASC/)
  assert.deepEqual(ids(asc.body), [])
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

test('q matches literally: LIKE wildcards and quotes are values, never SQL', async () => {
  addFile({ id: 'pct', name: '100%_cover.jpg', galleryAt: new Date('2026-01-03T00:00:00Z') })
  addFile({ id: 'plain', name: '1000-cover.jpg', galleryAt: new Date('2026-01-02T00:00:00Z') })
  addFile({ id: 'quote', name: "it's.jpg", galleryAt: new Date('2026-01-01T00:00:00Z') })

  // '%' and '_' in the term must not act as wildcards.
  assert.deepEqual(ids((await call({ q: '%' })).body), ['pct'])
  assert.deepEqual(ids((await call({ q: '_' })).body), ['pct'])
  assert.deepEqual(ids((await call({ q: '100%_' })).body), ['pct'])
  // An injection-shaped term is just a (non-matching) bound LIKE value.
  assert.deepEqual(ids((await call({ q: "' OR 1=1 --" })).body), [])
  assert.deepEqual(ids((await call({ q: "it's" })).body), ['quote'])
  assert.ok(lastSql().values.includes("%it's%"))
  assert.doesNotMatch(lastSql().sql, /it's/)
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
  assert.ok(lastValuesIso().includes('2025-12-31T00:00:00.000Z'))
  assert.ok(lastValuesIso().includes('2026-01-01T00:00:00.000Z'))
})

test('date search paginates with a cursor inside the local day', async () => {
  addFile({ id: 'day-a', galleryAt: new Date('2026-01-01T01:00:00Z') })
  addFile({ id: 'day-b', galleryAt: new Date('2026-01-01T02:00:00Z') })
  addFile({ id: 'day-c', galleryAt: new Date('2026-01-01T03:00:00Z') })
  addFile({ id: 'named', name: '2026-01-01-scan.jpg', galleryAt: new Date('2020-06-01T00:00:00Z') })
  addFile({ id: 'other-day', galleryAt: new Date('2026-01-02T01:00:00Z') })

  assert.deepEqual(await walkAll({ q: '2026-01-01', tzOffset: '0', limit: '2', order: 'desc' }),
    ['day-c', 'day-b', 'day-a', 'named'])
  assert.deepEqual(await walkAll({ q: '2026-01-01', tzOffset: '0', limit: '2', order: 'asc' }),
    ['named', 'day-a', 'day-b', 'day-c'])
  // The cursor is applied as sargable gallery_at bounds alongside the day range.
  assert.match(lastSql().sql, /files\.gallery_at >= \?/)
})

test('albumId is scoped to albums owned by the caller', async () => {
  addAlbum('mine')
  addAlbum('theirs', 'someone-else')
  addFile({ id: 'f1', galleryAt: new Date('2026-01-03T00:00:00Z') })
  addFile({ id: 'f2', galleryAt: new Date('2026-01-02T00:00:00Z') })
  addFile({ id: 'f3', galleryAt: new Date('2026-01-04T00:00:00Z') })
  link('mine', 'f1'); link('mine', 'f2'); link('theirs', 'f3')

  assert.deepEqual(ids((await call({ albumId: 'mine' })).body), ['f1', 'f2'])
  assert.match(lastSql().sql, /EXISTS \(/)
  assert.match(lastSql().sql, /albums\.user_id = \?/)
  assert.deepEqual(await walkAll({ albumId: 'mine', limit: '1' }), ['f1', 'f2'])

  // Foreign and missing albums leak nothing: an empty page, not an error.
  assert.deepEqual((await call({ albumId: 'theirs' })).body, { files: [], nextCursor: null, thumbnailGrants: [] })
  assert.deepEqual((await call({ albumId: 'no-such-album' })).body, { files: [], nextCursor: null, thumbnailGrants: [] })
  // An injection-shaped album id is bound as a value, never interpolated.
  assert.deepEqual((await call({ albumId: "mine' OR '1'='1" })).body, { files: [], nextCursor: null, thumbnailGrants: [] })
  assert.doesNotMatch(lastSql().sql, /OR '1'='1/)
  assert.ok(lastSql().values.includes("mine' OR '1'='1"))
})

test('invalid cursors and parameters are rejected before any query', async () => {
  addFile({ id: 'f1' })
  for (const cursor of ['garbage!!!', Buffer.from('{}').toString('base64url'), Buffer.from('{"g":"nope","i":"x"}').toString('base64url')]) {
    const result = await call({ cursor })
    assert.equal(result.status, 400, cursor)
    assert.equal(result.body.code, 'INVALID_CURSOR')
  }
  const invalidQueries: Record<string, string>[] = [
    { limit: '0' }, { limit: '101' }, { limit: 'abc' }, { kind: 'media' },
    { order: 'newest' }, { tzOffset: '9999' }, { tzOffset: '1.5' }, { starred: 'yes' },
  ]
  for (const query of invalidQueries) {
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


test('numbered pages count only matching owned media, clamp stale page and reject mixed pagination', async () => {
  for (let i = 0; i < 5; i++) addFile({ id: `photo-${i}`, starred: i < 3 })
  addFile({ id: 'foreign', userId: 'other', starred: true })
  addFile({ id: 'document', mimeType: 'application/pdf', starred: true })
  const first = await call({ page: '1', limit: '2', starred: '1' })
  assert.equal(first.status, 200)
  assert.equal(first.body.total, 3)
  assert.equal(first.body.page, 1)
  assert.deepEqual(ids(first.body), ['photo-2', 'photo-1'])
  const second = await call({ page: '2', limit: '2', starred: '1' })
  assert.equal(second.body.total, 3)
  assert.deepEqual(ids(second.body), ['photo-0'])
  assert.equal(second.body.nextCursor, null)
  const clamped = await call({ page: '9', limit: '2', starred: '1' })
  assert.equal(clamped.body.page, 2)
  assert.deepEqual(ids(clamped.body), ['photo-0'])
  assert.equal((await call({ page: '1', cursor: 'not-a-cursor' })).status, 400)
})

test('adjacent gallery pages seek both directions without count or offset and keep display order', async () => {
  for (let i = 0; i < 5; i++) addFile({ id: `photo-${i}` })
  const numbered = await call({ page: '1', limit: '2' })
  assert.deepEqual(ids(numbered.body), ['photo-4', 'photo-3'])
  assert.equal(numbered.body.previousCursor, null)
  const start = db.queries.length
  const second = await call({ cursor: numbered.body.forwardCursor, limit: '2' })
  assert.deepEqual(ids(second.body), ['photo-2', 'photo-1'])
  const third = await call({ cursor: second.body.nextCursor, limit: '2' })
  assert.deepEqual(ids(third.body), ['photo-0'])
  assert.equal(third.body.nextCursor, null)
  const back = await call({ cursor: third.body.previousCursor, before: '1', limit: '2' })
  assert.deepEqual(ids(back.body), ids(second.body))
  const home = await call({ cursor: back.body.previousCursor, before: '1', limit: '2' })
  assert.deepEqual(ids(home.body), ids(numbered.body))
  assert.equal(home.body.previousCursor, null)
  assert.equal(db.queries.length - start, 4)
  assert.ok(db.queries.slice(start).every(sql => !/COUNT\(|OFFSET/.test(sql)))
  assert.equal((await call({ before: '1' })).status, 400)
})
