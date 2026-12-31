import { beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { fileRouter } = require('../src/modules/files/file.routes.js')
const { installEvidenceSearch } = require('../src/modules/files/search.js')
const get = fileRouter.stack.find((layer: any) => layer.route?.path === '/' && layer.route.methods.get).route.stack.at(-1).handle
const getTrash = fileRouter.stack.find((layer: any) => layer.route?.path === '/trash' && layer.route.methods.get).route.stack.at(-1).handle

const row = (id: string, overrides = {}) => ({
  id, userId: 'owner', name: 'same', status: 'active', createdAt: new Date('2026-04-02'),
  provider: 's3', connectedAccountId: 'account', providerFileId: id, checksum: null,
  mimeType: 'image/jpeg', sizeBytes: 10n, starred: true, folderId: 'folder', ...overrides,
})
const fixture = [row('c'), row('a'), row('b', { name: 'before', createdAt: new Date('2026-04-01') }),
  row('d', { userId: 'other' }), row('e', { status: 'deleted' }), row('f', { starred: false, folderId: null })]
let rows = fixture
const reads: any[] = []
const groups: any[] = []
const compare = (a: any, b: any) => a < b ? -1 : a > b ? 1 : 0
function matches(row: any, where: any): boolean {
  return Object.entries(where).every(([key, filter]: [string, any]) => {
    if (key === 'AND') return filter.every((clause: any) => matches(row, clause))
    if (key === 'OR') return filter.some((clause: any) => matches(row, clause))
    const value = row[key]
    if (filter === null) return value === null
    if (!filter || typeof filter !== 'object' || filter instanceof Date) return compare(value, filter) === 0
    return Object.entries(filter).every(([op, operand]: [string, any]) => {
      if (op === 'in') return operand.includes(value)
      if (op === 'contains') return value.includes(operand)
      if (op === 'startsWith') return value.startsWith(operand)
      if (op === 'not') return value !== operand
      if (op === 'lt') return value !== null && value < operand
      if (op === 'gt') return value !== null && value > operand
      if (op === 'gte') return value >= operand
      throw new Error(`Unexpected operator ${op}`)
    })
  })
}

beforeEach(() => {
  rows = fixture
  reads.length = 0
  groups.length = 0
  installEvidenceSearch(undefined, undefined)
})

Reflect.set(prisma.file, 'findMany', async (args: any) => {
  reads.push(args)
  const selected = rows.filter(row => matches(row, args.where))
  if (args.orderBy) {
    const order = [args.orderBy].flat().flatMap(item => Object.entries(item))
    selected.sort((a: any, b: any) => {
      for (const [key, dir] of order) {
        const comparison = compare(a[key], b[key])
        if (comparison) return dir === 'asc' ? comparison : -comparison
      }
      return 0
    })
  }
  const start = args.skip ?? 0
  const page = selected.slice(start, start + (args.take ?? selected.length))
  return args.select ? page.map(({ id }) => ({ id })) : page
})
Reflect.set(prisma.file, 'count', async ({ where }: any) => rows.filter(row => matches(row, where)).length)
Reflect.set(prisma, '$transaction', async (run: (tx: typeof prisma) => unknown) => run(prisma))
Reflect.set(prisma.file, 'findFirst', async ({ where }: any) => rows.find(row => matches(row, where)) ?? null)
Reflect.set(prisma.file, 'groupBy', async (args: any) => {
  groups.push(args)
  const counts = new Map<string, number>()
  for (const file of rows.filter(row => matches(row, args.where))) {
    counts.set(file.folderId, (counts.get(file.folderId) ?? 0) + 1)
  }
  return [...counts].map(([folderId, count]) => ({ folderId, _count: { _all: count } }))
})

async function list(query: Record<string, unknown> = {}, handle = get) {
  let status = 200
  const res = { status(code: number) { status = code; return this }, set() {}, json(body: any) { return body } }
  const body = await handle({ user: { id: 'owner' }, query }, res, (error: unknown) => { throw error })
  return { status, body }
}
const ids = (body: any) => body.files.map((file: any) => file.id)

test('quarantine is visible only to the owner and never exposes private digests', async () => {
  const mismatched = { status: 'integrity_failed', pendingSha256: 'b'.repeat(64), contentSha256: 'a'.repeat(64) }
  rows = [row('wrong', mismatched), row('foreign', { ...mismatched, userId: 'other' })]
  const { body } = await list()
  assert.equal(body.files.length, 1)
  assert.equal(body.files[0].id, 'wrong')
  assert.equal(body.files[0].integrityError, 'UPLOAD_DIGEST_MISMATCH')
  assert.equal('pendingSha256' in body.files[0], false)
  assert.equal('contentSha256' in body.files[0], false)
})

test('unpaginated listing includes thumbnail grants and retains its default query', async () => {
  const { body } = await list()
  assert.deepEqual(Object.keys(body), ['files', 'thumbnailGrants'])
  assert.deepEqual(body.thumbnailGrants, [])
  assert.deepEqual(ids(body), ['c', 'a', 'f', 'b'])
  assert.deepEqual(reads[0].orderBy, { createdAt: 'desc' })
  assert.equal(reads[0].take, undefined)
})

test('root-only pages, cursors and bulk selection exclude nested, deleted and other users’ files', async () => {
  rows = [...fixture, row('g', { folderId: null }), row('h', { folderId: null, status: 'deleted' }),
    row('i', { folderId: null, userId: 'other' })]
  const query = { rootOnly: '1', limit: '1', sort: 'newest', folderCounts: '1' }
  const { body: first } = await list(query)
  assert.deepEqual(ids(first), ['g'])
  assert.equal(first.total, 2)
  assert.equal(first.nextCursor, 'g')
  assert.deepEqual(first.folderCounts, { folder: 3 })
  const { body: second } = await list({ ...query, cursor: first.nextCursor })
  assert.deepEqual(ids(second), ['f'])
  assert.equal(second.nextCursor, null)
  assert.equal(second.folderCounts, undefined)
  assert.equal((await list({ ...query, cursor: 'c' })).body.code, 'INVALID_CURSOR')
  assert.deepEqual((await list({ ...query, idsOnly: '1' })).body, { ids: ['f', 'g'] })
})

test('numbered pages use the current ordering without requiring an anchor or revision', async () => {
  const query = { limit: '2', sort: 'newest', page: '2' }
  const { body: before } = await list(query)
  assert.deepEqual(ids(before), ['a', 'b'])
  assert.equal(before.page, 2)
  rows = [...fixture, row('z')]
  const { body: after } = await list(query)
  assert.deepEqual(ids(after), ['c', 'a'])
  assert.equal(after.page, 2)
  assert.equal(after.total, 5)
  assert.equal(after.nextCursor, null)
  assert.equal(reads.at(-1).skip, 2)

  rows = [row('f', { folderId: null }), row('nested')]
  const { body: clamped } = await list({ ...query, rootOnly: '1', page: '9007199254740991' })
  assert.deepEqual(ids(clamped), ['f'])
  assert.equal(clamped.page, 1)
  assert.equal(clamped.total, 1)
  rows = []
  const { body: empty } = await list(query)
  assert.deepEqual(ids(empty), [])
  assert.equal(empty.page, 1)
  for (const page of ['0', '-1', '1.5', '9007199254740992']) await assert.rejects(list({ page }), { name: 'ZodError' })
  await assert.rejects(list({ ...query, cursor: 'f' }), { name: 'ZodError' })
})

test('all sorts page globally through ties without losing or repeating IDs', async () => {
  for (const [sort, expected] of Object.entries({ newest: ['c', 'a', 'b'], oldest: ['b', 'a', 'c'], name: ['b', 'a', 'c'],
    'name-desc': ['c', 'a', 'b'], largest: ['c', 'b', 'a'], smallest: ['a', 'b', 'c'] })) {
    const query = { limit: '2', sort, starred: '1' }
    const { body: first } = await list(query)
    const { body: last } = await list({ ...query, cursor: first.nextCursor })
    assert.deepEqual([...ids(first), ...ids(last)], expected)
    assert.equal(first.nextCursor, expected[1])
    assert.equal(last.nextCursor, null)
    assert.equal(first.total, 3)
    assert.equal(last.total, 3)
    assert.equal(reads.at(-1).take, 3)
  }
})

test('50,000 matching files request only a page plus one lookahead row', async () => {
  rows = Array.from({ length: 50_000 }, (_, i) => row(String(i).padStart(5, '0')))
  const { body } = await list({ limit: '200' })
  assert.equal(body.total, 50_000)
  assert.equal(reads[0].take, 201)
  assert.equal(body.files.length, 200)
  assert.equal(body.nextCursor, '49800')
  assert.equal(body.files[0].sizeBytes, '10')
  assert.ok(body.files[0].thumbnailVersion)
})

test('limit validation and cursor scope', async () => {
  for (const limit of ['0', '201', '1.5', '', ['2']]) await assert.rejects(list({ limit }), { name: 'ZodError' })
  for (const cursor of ['d', 'e', 'f']) {
    const { status, body } = await list({ cursor, starred: '1' })
    assert.equal(status, 400)
    assert.equal(body.code, 'INVALID_CURSOR')
  }
  const { body } = await list({ cursor: 'c', starred: '1' })
  assert.deepEqual(ids(body), ['a', 'b'])
  assert.equal(body.total, 3)
})

test('verify-ui date window includes start and excludes the next boundary', async () => {
  const { body } = await list({ startDate: '2026-04-01T00:00:00.000Z', endDate: '2026-04-02T00:00:00.000Z' })
  assert.deepEqual(ids(body), ['b'])
  assert.deepEqual(reads[0].where.createdAt, { gte: new Date('2026-04-01'), lt: new Date('2026-04-02') })
})

test('idsOnly bypasses pagination while fileId intersects search evidence and other filters', async () => {
  installEvidenceSearch(async () => new Map([['a', ['label']], ['f', ['label']], ['d', ['label']]]), undefined)
  const query = { q: 'before', starred: '1', kind: 'media', folderId: 'folder', limit: '1' }
  const { body } = await list({ ...query, idsOnly: '1', cursor: 'b' })
  assert.deepEqual(body, { ids: ['a', 'b'] })
  assert.deepEqual(reads[0].select, { id: true })
  assert.equal(reads[0].include, undefined)
  assert.equal(reads[0].take, 101)
  const { body: selected } = await list({ ...query, fileId: 'a' })
  assert.deepEqual(ids(selected), ['a'])
  assert.deepEqual(selected.files[0].matchedTasks, ['label'])
  assert.equal(selected.total, 1)
  for (const fileId of ['c', 'd', 'f']) assert.deepEqual(ids((await list({ ...query, fileId })).body), [])
})

test('bulk selection rejects more matches than can be acted on instead of returning a partial selection', async () => {
  rows = Array.from({ length: 100 }, (_, i) => row(`file-${i}`))
  assert.equal((await list({ idsOnly: '1' })).body.ids.length, 100)
  rows.push(row('overflow'))
  const { status, body } = await list({ idsOnly: '1' })
  assert.equal(status, 400)
  assert.equal(body.code, 'FILE_SELECTION_LIMIT')
  assert.equal('ids' in body, false)
  assert.deepEqual(reads.at(-1), {
    where: { userId: 'owner', status: { in: ['active', 'integrity_failed'] } }, select: { id: true }, take: 101,
  })
})

test('Trash pages seek through deletion-date ties and legacy nulls using only owned deleted rows', async () => {
  const tombstone = { status: 'deleted', deletedAt: new Date('2026-05-01') }
  rows = [row('a', tombstone), row('b', tombstone), row('c', { ...tombstone, deletedAt: null }),
    row('old', { ...tombstone, deletedAt: new Date('2026-04-01') }), row('active'),
    row('foreign', { ...tombstone, userId: 'other' })]
  for (const [sort, expected] of [['newest', ['b', 'a', 'old', 'c']], ['oldest', ['c', 'old', 'a', 'b']]]) {
    const seen: string[] = []
    let cursor: string | undefined
    for (let index = 0; index < 4; index++) {
      const { body } = await list({ sort, limit: '1', ...(cursor ? { cursor } : {}) }, getTrash)
      seen.push(...ids(body))
      cursor = body.nextCursor
      assert.equal(reads.at(-1).take, 2)
      assert.equal(reads.at(-1).skip, undefined)
    }
    assert.equal(cursor, null)
    assert.deepEqual(seen, expected)
  }
  for (const query of [{ cursor: 'foreign' }, { cursor: 'active' }, { cursor: 'a', q: 'not matching' }]) {
    const { status, body } = await list(query, getTrash)
    assert.equal(status, 400)
    assert.equal(body.code, 'INVALID_CURSOR')
  }
  assert.equal((await list({}, getTrash)).body.files.length, 4)
  assert.equal(reads.at(-1).take, 41)
})

test('folderCounts returns unfiltered active owned counts only on the requested root first page', async () => {
  const query = { folderCounts: '1', limit: '1' }
  const { body } = await list({ ...query, q: 'before' })
  assert.deepEqual(body.folderCounts, { folder: 3 })
  assert.deepEqual(groups[0], { by: ['folderId'], where: { userId: 'owner', status: { in: ['active', 'integrity_failed'] }, folderId: { not: null } }, _count: { _all: true } })
  assert.equal((await list({ ...query, cursor: 'f' })).body.folderCounts, undefined)
  assert.equal((await list({ ...query, folderId: 'folder' })).body.folderCounts, undefined)
  assert.equal(groups.length, 1)
})


test('owner list always exposes the current file, without alternate presentations', async () => {
  const current = row('media', { mimeType: 'application/octet-stream', deletedAt: null,
    pendingSha256: null, contentSha256: 'a'.repeat(64) })
  rows = [current]
    const { body } = await list({ limit: '10' })
    assert.equal(body.files[0].mimeType, 'application/octet-stream')
    assert.equal(body.files[0].presentation, undefined)
  assert.equal(body.files[0].contentSha256, undefined)
})
