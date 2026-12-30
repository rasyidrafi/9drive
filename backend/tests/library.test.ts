import { beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Request, Response as ExpressResponse } from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js')
const { thumbnailVersion } = require('../src/modules/media/version.js')
const { libraryRouter } = require('../src/modules/library/library.routes.js')
const token = signAccessToken({ sub: 'owner', sid: 'session' })

// In-memory stand-in for the tables the library router touches. The mocks
// honour the `where` clauses in the handlers (owner, status, and the media
// mime filter albums use), so cross-owner / trashed / non-media rows behave
// like they would in MySQL.
type FileRow = {
  id: string; userId: string; status: string; mimeType: string; starred: boolean; updatedAt: Date; galleryAt: Date
  provider: string; connectedAccountId: string; providerFileId: string; checksum: string | null; sizeBytes: bigint
}
type AlbumRow = { id: string; userId: string; name: string; createdAt: Date }

const db = {
  files: new Map<string, FileRow>(),
  albums: new Map<string, AlbumRow>(),
  albumFiles: new Map<string, { albumId: string; fileId: string }>(),
  calls: [] as Array<{ op: string; where?: any; data?: any }>,
  albumSeq: 0,
}

function reset() {
  db.files.clear(); db.albums.clear(); db.albumFiles.clear(); db.calls.length = 0; db.albumSeq = 0
}
function addFile(over: Partial<FileRow> & { id: string }) {
  const file: FileRow = {
    userId: 'owner', status: 'active', mimeType: 'image/jpeg', starred: false, updatedAt: new Date(),
    galleryAt: new Date('2026-01-01'), provider: 's3', connectedAccountId: 'account',
    providerFileId: `private/${over.id}`, checksum: null, sizeBytes: 123n, ...over,
  }
  db.files.set(file.id, file)
  return file
}
function addAlbum(over: Partial<AlbumRow> & { id: string }) {
  const album: AlbumRow = { userId: 'owner', name: over.id, createdAt: new Date(), ...over }
  db.albums.set(album.id, album)
  return album
}
const linkKey = (albumId: string, fileId: string) => `${albumId}${fileId}`
function link(albumId: string, fileId: string) {
  db.albumFiles.set(linkKey(albumId, fileId), { albumId, fileId })
}

function matchesFile(file: FileRow, where: any = {}): boolean {
  if (where.userId !== undefined && file.userId !== where.userId) return false
  if (where.status !== undefined && file.status !== where.status) return false
  if (where.starred !== undefined && file.starred !== where.starred) return false
  if (where.id?.in && !where.id.in.includes(file.id)) return false
  if (where.OR && !where.OR.some((c: any) => file.mimeType.startsWith(c.mimeType.startsWith))) return false
  return true
}
function matchesAlbum(album: AlbumRow, where: any = {}): boolean {
  if (where.id !== undefined && album.id !== where.id) return false
  if (where.userId !== undefined && album.userId !== where.userId) return false
  return true
}
function matchesAlbumFile(row: { albumId: string; fileId: string }, where: any = {}): boolean {
  if (where.albumId !== undefined && row.albumId !== where.albumId) return false
  if (where.fileId?.in && !where.fileId.in.includes(row.fileId)) return false
  if (where.album?.userId !== undefined && db.albums.get(row.albumId)?.userId !== where.album.userId) return false
  if (where.file) {
    const file = db.files.get(row.fileId)
    if (!file || !matchesFile(file, where.file)) return false
  }
  return true
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({ expiresAt: new Date(Date.now() + 60_000) }))

Reflect.set(prisma, '$queryRaw', async (query: any) => {
  const sql = String(query.sql).replace(/\s+/g, ' ')
  assert.match(sql, /a\.user_id = \?/)
  assert.match(sql, /f\.user_id = \? AND f\.status = 'active'/)
  assert.match(sql, /PARTITION BY af\.album_id ORDER BY f\.gallery_at DESC, f\.id DESC/)
  const [albumOwner, fileOwner, albumId] = query.values
  db.calls.push({ op: '$queryRaw', where: { albumOwner, fileOwner, albumId } })
  const rows: any[] = []
  for (const album of db.albums.values()) {
    if (album.userId !== albumOwner || (albumId !== undefined && album.id !== albumId)) continue
    const members = [...db.albumFiles.values()]
      .filter(row => row.albumId === album.id)
      .map(row => db.files.get(row.fileId))
      .filter((file): file is FileRow => !!file && file.userId === fileOwner && file.status === 'active'
        && (file.mimeType.startsWith('image/') || file.mimeType.startsWith('video/')))
      .sort((a, b) => b.galleryAt.getTime() - a.galleryAt.getTime() || b.id.localeCompare(a.id))
    if (members[0]) rows.push({ ...members[0], albumId: album.id, mediaCount: BigInt(members.length) })
  }
  return rows
})

Reflect.set(prisma.file, 'findMany', async ({ where = {}, orderBy }: any = {}) => {
  db.calls.push({ op: 'file.findMany', where })
  let rows = [...db.files.values()].filter((file) => matchesFile(file, where))
  if (orderBy?.updatedAt === 'desc') rows = rows.sort((a, b) => b.updatedAt.getTime() - a.updatedAt.getTime())
  return rows
})
Reflect.set(prisma, '$executeRaw', async (sql: TemplateStringsArray, starred: boolean, userId: string, target: boolean, ids: { values: string[] }) => {
  assert.match(sql.join('?').replace(/\s+/g, ' '), /UPDATE files SET starred = \? WHERE user_id = \? AND status = 'active' AND starred <> \? AND id IN/)
  assert.equal(starred, target)
  let changed = 0
  for (const file of db.files.values()) {
    if (file.userId !== userId || file.status !== 'active' || file.starred === target || !ids.values.includes(file.id)) continue
    file.starred = starred
    changed++
  }
  return changed
})

Reflect.set(prisma.album, 'findMany', async ({ where = {}, orderBy }: any = {}) => {
  db.calls.push({ op: 'album.findMany', where })
  let rows = [...db.albums.values()].filter((album) => matchesAlbum(album, where))
  if (orderBy?.createdAt === 'asc') rows = rows.sort((a, b) => a.createdAt.getTime() - b.createdAt.getTime())
  return rows.map(({ id, name }) => ({ id, name }))
})
Reflect.set(prisma.album, 'findFirst', async ({ where = {} }: any = {}) => {
  db.calls.push({ op: 'album.findFirst', where })
  return [...db.albums.values()].find((album) => matchesAlbum(album, where)) ?? null
})
Reflect.set(prisma.album, 'create', async ({ data }: any = {}) => {
  db.calls.push({ op: 'album.create', data })
  const album: AlbumRow = { id: `album-${++db.albumSeq}`, createdAt: new Date(), ...data }
  db.albums.set(album.id, album)
  return album
})
Reflect.set(prisma.album, 'updateMany', async ({ where = {}, data }: any = {}) => {
  db.calls.push({ op: 'album.updateMany', where, data })
  let count = 0
  for (const album of db.albums.values()) {
    if (!matchesAlbum(album, where)) continue
    Object.assign(album, data)
    count++
  }
  return { count }
})
Reflect.set(prisma.album, 'deleteMany', async ({ where = {} }: any = {}) => {
  db.calls.push({ op: 'album.deleteMany', where })
  let count = 0
  for (const album of [...db.albums.values()]) {
    if (!matchesAlbum(album, where)) continue
    db.albums.delete(album.id)
    for (const [key, row] of [...db.albumFiles.entries()]) if (row.albumId === album.id) db.albumFiles.delete(key)
    count++
  }
  return { count }
})
Reflect.set(prisma.albumFile, 'count', async ({ where = {} }: any = {}) => {
  db.calls.push({ op: 'albumFile.count', where })
  return [...db.albumFiles.values()].filter((row) => matchesAlbumFile(row, where)).length
})
Reflect.set(prisma.albumFile, 'createMany', async ({ data = [], skipDuplicates }: any = {}) => {
  db.calls.push({ op: 'albumFile.createMany', data })
  let count = 0
  for (const row of data) {
    const key = linkKey(row.albumId, row.fileId)
    if (skipDuplicates && db.albumFiles.has(key)) continue
    db.albumFiles.set(key, { albumId: row.albumId, fileId: row.fileId })
    count++
  }
  return { count }
})
Reflect.set(prisma.albumFile, 'deleteMany', async ({ where = {} }: any = {}) => {
  db.calls.push({ op: 'albumFile.deleteMany', where })
  let count = 0
  for (const [key, row] of [...db.albumFiles.entries()]) {
    if (!matchesAlbumFile(row, where)) continue
    db.albumFiles.delete(key)
    count++
  }
  return { count }
})

function call(method: string, url: string, opts: { body?: any; authenticated?: boolean } = {}) {
  return new Promise<{ status: number; body: any }>((resolve, reject) => {
    const req: any = {
      method, url, query: {}, params: {}, body: opts.body,
      header: () => opts.authenticated === false ? undefined : `Bearer ${token}`,
    }
    const res: any = {
      statusCode: 200, headersSent: false,
      status(code: number) { this.statusCode = code; return this },
      set() { return this },
      json(payload: any) { resolve({ status: this.statusCode, body: payload }); return this },
    }
    const next = (error?: any) => {
      if (!error) return reject(new Error(`Unexpected next() for ${method} ${url}`))
      return errorMiddleware(error, req, res, () => reject(error))
    }
    libraryRouter(req as unknown as Request, res as unknown as ExpressResponse, next)
  })
}

beforeEach(reset)

test('library routes require authentication', async () => {
  assert.deepEqual(await call('GET', '/stars', { authenticated: false }), {
    status: 401, body: { code: 'AUTH_REQUIRED', message: 'Bearer token required.' },
  })
  assert.equal((await call('GET', '/albums', { authenticated: false })).status, 401)
})

test('GET /stars returns the owner\'s active starred files of any type', async () => {
  addFile({ id: 'photo', starred: true, updatedAt: new Date('2026-01-02') })
  addFile({ id: 'clip', mimeType: 'video/mp4', starred: true, updatedAt: new Date('2026-01-03') })
  addFile({ id: 'doc', mimeType: 'application/pdf', starred: true, updatedAt: new Date('2026-01-04') })
  addFile({ id: 'notes', mimeType: 'text/plain', starred: true, updatedAt: new Date('2026-01-05') })
  addFile({ id: 'trashed', status: 'deleted', starred: true })
  addFile({ id: 'foreign', userId: 'someone-else', starred: true })
  addFile({ id: 'unstarred' })
  assert.deepEqual(await call('GET', '/stars'), { status: 200, body: { fileIds: ['notes', 'doc', 'clip', 'photo'] } })
  const where = db.calls.find((c) => c.op === 'file.findMany')!.where
  assert.deepEqual(where, { userId: 'owner', status: 'active', starred: true })
})

test('PATCH /stars stars any active owned file, skips stale/foreign/inactive ids, and is idempotent', async () => {
  const stamp = new Date('2026-02-01T00:00:00Z')
  addFile({ id: 'photo', updatedAt: stamp })
  addFile({ id: 'clip', mimeType: 'video/webm', updatedAt: stamp })
  addFile({ id: 'doc', mimeType: 'application/pdf', updatedAt: stamp })
  addFile({ id: 'notes', mimeType: 'text/plain', updatedAt: stamp })
  addFile({ id: 'trashed', status: 'deleted', updatedAt: stamp })
  addFile({ id: 'foreign', userId: 'someone-else', updatedAt: stamp })
  const body = { fileIds: ['photo', 'photo', 'clip', 'doc', 'notes', 'missing', 'foreign', 'trashed'], starred: true }
  assert.deepEqual(await call('PATCH', '/stars', { body }), { status: 200, body: { count: 4 } })
  for (const id of ['photo', 'clip', 'doc', 'notes']) {
    assert.equal(db.files.get(id)!.starred, true, id)
    assert.equal(db.files.get(id)!.updatedAt.getTime(), stamp.getTime(), `${id} updatedAt must not move when starring`)
  }
  assert.equal(db.files.get('foreign')!.starred, false)
  assert.equal(db.files.get('trashed')!.starred, false)

  // Re-sending the same (already-applied) request changes and counts nothing.
  assert.deepEqual(await call('PATCH', '/stars', { body }), { status: 200, body: { count: 0 } })
  assert.deepEqual(await call('PATCH', '/stars', { body: { fileIds: ['photo', 'clip', 'doc', 'notes'], starred: false } }), { status: 200, body: { count: 4 } })
  assert.equal(db.files.get('photo')!.starred, false)
  assert.equal(db.files.get('photo')!.updatedAt.getTime(), stamp.getTime())
})

test('PATCH /stars tolerates an empty batch and rejects batches over 100 or malformed bodies', async () => {
  assert.deepEqual(await call('PATCH', '/stars', { body: { fileIds: [], starred: true } }), { status: 200, body: { count: 0 } })
  const tooMany = await call('PATCH', '/stars', { body: { fileIds: Array.from({ length: 101 }, (_, i) => `f${i}`), starred: true } })
  assert.equal(tooMany.status, 400)
  assert.equal(tooMany.body.code, 'VALIDATION_ERROR')
  assert.equal((await call('PATCH', '/stars', { body: { fileIds: ['photo'] } })).status, 400)
  assert.equal((await call('PATCH', '/stars', { body: { fileIds: 'photo', starred: true } })).status, 400)
})

test('GET /albums lists only owned albums with active-media counts', async () => {
  addAlbum({ id: 'trip', name: 'Trip', createdAt: new Date('2026-01-01') })
  addAlbum({ id: 'empty', name: 'Empty', createdAt: new Date('2026-01-02') })
  addAlbum({ id: 'foreign-album', userId: 'someone-else', name: 'Theirs', createdAt: new Date('2025-01-01') })
  addFile({ id: 'photo' }); addFile({ id: 'clip', mimeType: 'video/mp4' })
  addFile({ id: 'trashed', status: 'deleted' }); addFile({ id: 'doc', mimeType: 'text/plain' })
  addFile({ id: 'foreign-file', userId: 'someone-else' })
  for (const fileId of ['photo', 'clip', 'trashed', 'doc', 'foreign-file']) link('trip', fileId)
  const result = await call('GET', '/albums')
  assert.deepEqual(result, {
    status: 200,
    body: {
      thumbnailGrants: [],
      albums: [
        { id: 'trip', name: 'Trip', count: 2, coverFileId: 'photo', coverThumbnailPositionX: null, coverThumbnailPositionY: null, coverThumbnailVersion: thumbnailVersion(db.files.get('photo')) },
        { id: 'empty', name: 'Empty', count: 0, coverFileId: null, coverThumbnailPositionX: null, coverThumbnailPositionY: null, coverThumbnailVersion: null },
      ],
    },
  })
})

test('POST /albums creates an owned album; PATCH renames only owned albums', async () => {
  assert.deepEqual(await call('POST', '/albums', { body: { name: '  Holiday  ' } }), {
    status: 201, body: { album: { id: 'album-1', name: 'Holiday', count: 0, coverFileId: null, coverThumbnailPositionX: null, coverThumbnailPositionY: null, coverThumbnailVersion: null } },
  })
  assert.equal(db.albums.get('album-1')!.userId, 'owner')
  assert.equal((await call('POST', '/albums', { body: { name: '   ' } })).status, 400)
  assert.equal((await call('POST', '/albums', { body: { name: 'x'.repeat(256) } })).status, 400)

  addFile({ id: 'photo' }); link('album-1', 'photo')
  assert.deepEqual(await call('PATCH', '/albums/album-1', { body: { name: 'Summer' } }), {
    status: 200, body: { album: { id: 'album-1', name: 'Summer', count: 1, coverFileId: 'photo', coverThumbnailPositionX: null, coverThumbnailPositionY: null, coverThumbnailVersion: thumbnailVersion(db.files.get('photo')) } },
  })

  addAlbum({ id: 'foreign-album', userId: 'someone-else', name: 'Theirs' })
  const foreign = await call('PATCH', '/albums/foreign-album', { body: { name: 'Hijacked' } })
  assert.equal(foreign.status, 404)
  assert.equal(foreign.body.code, 'ALBUM_NOT_FOUND')
  assert.equal(db.albums.get('foreign-album')!.name, 'Theirs')
  assert.equal((await call('PATCH', '/albums/missing', { body: { name: 'Nope' } })).status, 404)
  assert.equal((await call('PATCH', '/albums/album-1', { body: { name: '' } })).status, 400)
})

test('PATCH /albums/:id/files add is owner/active-media scoped and idempotent', async () => {
  addAlbum({ id: 'trip', name: 'Trip' })
  addFile({ id: 'photo' }); addFile({ id: 'clip', mimeType: 'video/mp4' })
  addFile({ id: 'doc', mimeType: 'application/pdf' }); addFile({ id: 'trashed', status: 'deleted' })
  addFile({ id: 'foreign', userId: 'someone-else' })

  const body = { fileIds: ['photo', 'photo', 'clip', 'missing', 'foreign', 'doc', 'trashed'], action: 'add' }
  assert.deepEqual(await call('PATCH', '/albums/trip/files', { body }), { status: 200, body: { count: 2 } })
  assert.deepEqual([...db.albumFiles.values()].map((r) => r.fileId).sort(), ['clip', 'photo'])
  const created = db.calls.find((c) => c.op === 'albumFile.createMany')!.data
  assert.ok(created.every((row: any) => row.albumId === 'trip' && ['photo', 'clip'].includes(row.fileId)))

  // Re-adding the same files changes nothing.
  assert.deepEqual(await call('PATCH', '/albums/trip/files', { body }), { status: 200, body: { count: 2 } })
  assert.equal(db.albumFiles.size, 2)
  assert.deepEqual(await call('PATCH', '/albums/trip/files', { body: { fileIds: [], action: 'add' } }), { status: 200, body: { count: 2 } })

  // Another owner's album (or a missing one) rejects and creates no membership.
  addAlbum({ id: 'foreign-album', userId: 'someone-else', name: 'Theirs' })
  assert.equal((await call('PATCH', '/albums/foreign-album/files', { body: { fileIds: ['photo'], action: 'add' } })).status, 404)
  assert.equal((await call('PATCH', '/albums/missing/files', { body: { fileIds: ['photo'], action: 'add' } })).status, 404)
  assert.equal(db.albumFiles.size, 2)

  assert.equal((await call('PATCH', '/albums/trip/files', { body: { fileIds: Array.from({ length: 101 }, (_, i) => `f${i}`), action: 'add' } })).status, 400)
  assert.equal((await call('PATCH', '/albums/trip/files', { body: { fileIds: ['photo'], action: 'delete' } })).status, 400)
})

test('PATCH /albums/:id/files remove is idempotent and can unlink now-ineligible files', async () => {
  addAlbum({ id: 'trip', name: 'Trip' })
  addFile({ id: 'photo' }); addFile({ id: 'clip', mimeType: 'video/mp4' })
  addFile({ id: 'trashed', status: 'deleted' })
  link('trip', 'photo'); link('trip', 'clip'); link('trip', 'trashed')

  const body = { fileIds: ['photo', 'photo', 'missing', 'foreign'], action: 'remove' }
  assert.deepEqual(await call('PATCH', '/albums/trip/files', { body }), { status: 200, body: { count: 1 } })
  assert.equal(db.albumFiles.has(linkKey('trip', 'photo')), false)
  // Repeating the removal is a no-op success.
  assert.deepEqual(await call('PATCH', '/albums/trip/files', { body }), { status: 200, body: { count: 1 } })
  // A trashed file's membership can still be cleaned up.
  assert.deepEqual(await call('PATCH', '/albums/trip/files', { body: { fileIds: ['trashed'], action: 'remove' } }), { status: 200, body: { count: 1 } })
  assert.equal(db.albumFiles.has(linkKey('trip', 'trashed')), false)
  assert.deepEqual(await call('PATCH', '/albums/trip/files', { body: { fileIds: [], action: 'remove' } }), { status: 200, body: { count: 1 } })

  // Removal through a foreign album cannot touch the owner's membership.
  addAlbum({ id: 'foreign-album', userId: 'someone-else', name: 'Theirs' })
  assert.equal((await call('PATCH', '/albums/foreign-album/files', { body: { fileIds: ['clip'], action: 'remove' } })).status, 404)
  assert.equal(db.albumFiles.has(linkKey('trip', 'clip')), true)
})

test('DELETE /albums/:id deletes only owned albums', async () => {
  addAlbum({ id: 'trip', name: 'Trip' })
  addAlbum({ id: 'foreign-album', userId: 'someone-else', name: 'Theirs' })
  addFile({ id: 'photo' }); link('trip', 'photo'); link('foreign-album', 'photo')

  assert.equal((await call('DELETE', '/albums/foreign-album')).status, 404)
  assert.ok(db.albums.has('foreign-album'))

  assert.deepEqual(await call('DELETE', '/albums/trip'), { status: 200, body: { ok: true } })
  assert.equal(db.albums.has('trip'), false)
  assert.equal(db.albumFiles.has(linkKey('trip', 'photo')), false)
  assert.equal(db.albumFiles.has(linkKey('foreign-album', 'photo')), true)

  assert.equal((await call('DELETE', '/albums/trip')).status, 404)
  assert.equal((await call('DELETE', '/albums/missing')).status, 404)
})
