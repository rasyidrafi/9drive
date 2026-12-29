import { beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js')
const { recordCaptureMetadata } = require('../src/modules/files/capture-date.js')
const { extractCaptureDate } = require('../src/modules/media-frames/capture-date.js')
async function recordCaptureDate(file: unknown, bytes: Buffer) {
  await recordCaptureMetadata(file, { capturedAt: await extractCaptureDate(bytes) })
}
const sharp = require('sharp')

// No listener, database, or secrets: `file.updateMany` is replaced with an
// in-memory stand-in honouring exactly the guards recordCaptureDate relies
// on (owner, active status, unindexed, and the optimistic updatedAt match),
// so concurrent-indexing and stale-snapshot behaviour is exercised as it
// would against Prisma/MySQL. EXIF bytes are hand-built below.

type Row = {
  id: string; userId: string; status: string; mimeType: string
  capturedAt: Date | null; galleryAt: Date; mediaIndexedAt: Date | null
  createdAt: Date; updatedAt: Date
}

const db = { rows: new Map<string, Row>(), calls: [] as Array<{ where: any; data: any }>, fail: false }

function reset() {
  db.rows.clear(); db.calls.length = 0; db.fail = false
}

const CREATED = new Date('2026-01-10T08:00:00.000Z')
const UPDATED = new Date('2026-01-11T09:30:00.000Z')

function addRow(over: Partial<Row> & { id: string }): Row {
  const row: Row = {
    userId: 'owner', status: 'active', mimeType: 'image/jpeg',
    capturedAt: null, galleryAt: CREATED, mediaIndexedAt: null,
    createdAt: CREATED, updatedAt: UPDATED, ...over,
  }
  db.rows.set(row.id, row)
  return row
}

function makeFile(over: Partial<Row> = {}) {
  return {
    id: 'file-1', userId: 'owner', status: 'active', mimeType: 'image/jpeg',
    capturedAt: over.capturedAt ?? null, galleryAt: over.galleryAt ?? CREATED,
    mediaIndexedAt: over.mediaIndexedAt ?? null,
    createdAt: over.createdAt ?? CREATED, updatedAt: over.updatedAt ?? UPDATED,
    ...over,
  }
}

const timeOf = (value: any) => value instanceof Date ? value.getTime() : new Date(value).getTime()

Reflect.set(prisma.file, 'updateMany', async ({ where = {}, data = {} }: any) => {
  db.calls.push({ where, data })
  if (db.fail) throw new Error('database unavailable')
  let count = 0
  for (const row of db.rows.values()) {
    if (row.id !== where.id) continue
    if (where.userId !== undefined && row.userId !== where.userId) continue
    if (where.status !== undefined && row.status !== where.status) continue
    if (where.mediaIndexedAt === null && row.mediaIndexedAt !== null) continue
    if (where.updatedAt !== undefined && timeOf(row.updatedAt) !== timeOf(where.updatedAt)) continue
    Object.assign(row, data)
    // Prisma bumps @updatedAt on updateMany unless data pins it; mirroring
    // that here is what lets the tests prove the pin works.
    if (data.updatedAt === undefined) row.updatedAt = new Date(Date.now() + 60_000)
    count += 1
  }
  return { count }
})

// --- Minimal hand-rolled JPEG/EXIF builder ---------------------------------
// Little-endian TIFF with IFD0 (+ optional ModifyDate and Exif/GPS pointers),
// an Exif IFD, and an optional GPS IFD, so tests control every tag exactly.

type Entry = { tag: number; type: number; data: Buffer; count?: number }

const ascii = (tag: number, value: string): Entry => ({ tag, type: 2, data: Buffer.from(`${value}\0`, 'ascii') })
const rational = (num: number, den: number) => {
  const buf = Buffer.alloc(8); buf.writeUInt32LE(num, 0); buf.writeUInt32LE(den, 4); return buf
}

function makeJpeg({ modify, dto, create, offsetOriginal, offsetDigitized, subOriginal, gps }: {
  modify?: string; dto?: string; create?: string
  offsetOriginal?: string; offsetDigitized?: string; subOriginal?: string; gps?: boolean
} = {}) {
  const exifEntries: Entry[] = []
  if (dto) exifEntries.push(ascii(36867, dto)) // DateTimeOriginal
  if (create) exifEntries.push(ascii(36868, create)) // CreateDate
  if (offsetOriginal) exifEntries.push(ascii(36881, offsetOriginal))
  if (offsetDigitized) exifEntries.push(ascii(36882, offsetDigitized))
  if (subOriginal) exifEntries.push(ascii(37521, subOriginal))

  const ifd0Entries: Entry[] = []
  if (modify) ifd0Entries.push(ascii(306, modify)) // IFD0 ModifyDate
  const pointer = (tag: number, value: number): Entry => {
    const data = Buffer.alloc(4); data.writeUInt32LE(value, 0)
    // LONG pointers declare a component count of 1, not a byte length.
    return { tag, type: 4, data, count: 1 }
  }
  const ifd0Count = ifd0Entries.length + 1 + (gps ? 1 : 0)
  const exifOffset = 8 + 2 + ifd0Count * 12 + 4
  const gpsOffset = exifOffset + 2 + exifEntries.length * 12 + 4
  ifd0Entries.push(pointer(34665, exifOffset)) // ExifIFD
  if (gps) ifd0Entries.push(pointer(34853, gpsOffset)) // GPSIFD

  const gpsEntries: Entry[] = gps ? [
    { tag: 0, type: 1, data: Buffer.from([2, 3, 0, 0]) },
    ascii(1, 'N'),
    { tag: 2, type: 5, data: Buffer.concat([rational(51, 1), rational(30, 1), rational(0, 1)]) },
    ascii(3, 'W'),
    { tag: 4, type: 5, data: Buffer.concat([rational(0, 1), rational(7, 1), rational(30, 1)]) },
  ] : []

  const extraStart = gps ? gpsOffset + 2 + gpsEntries.length * 12 + 4 : exifOffset + 2 + exifEntries.length * 12 + 4
  let extra = Buffer.alloc(0)
  const encode = (entries: Entry[]) => entries.map((entry) => {
    const buf = Buffer.alloc(12)
    buf.writeUInt16LE(entry.tag, 0); buf.writeUInt16LE(entry.type, 2)
    buf.writeUInt32LE(entry.count ?? (entry.type === 5 ? entry.data.length / 8 : entry.data.length), 4)
    if (entry.data.length <= 4) entry.data.copy(buf, 8)
    else { buf.writeUInt32LE(extraStart + extra.length, 8); extra = Buffer.concat([extra, entry.data]) }
    return buf
  })
  const ifd0Bufs = encode(ifd0Entries)
  const exifBufs = encode(exifEntries)
  const gpsBufs = encode(gpsEntries)

  const tiff = Buffer.alloc(extraStart + extra.length)
  tiff.write('II', 0, 'ascii'); tiff.writeUInt16LE(42, 2); tiff.writeUInt32LE(8, 4)
  tiff.writeUInt16LE(ifd0Bufs.length, 8)
  ifd0Bufs.forEach((buf, i) => buf.copy(tiff, 10 + i * 12))
  tiff.writeUInt32LE(0, 10 + ifd0Bufs.length * 12)
  tiff.writeUInt16LE(exifBufs.length, exifOffset)
  exifBufs.forEach((buf, i) => buf.copy(tiff, exifOffset + 2 + i * 12))
  tiff.writeUInt32LE(0, exifOffset + 2 + exifBufs.length * 12)
  if (gps) {
    tiff.writeUInt16LE(gpsBufs.length, gpsOffset)
    gpsBufs.forEach((buf, i) => buf.copy(tiff, gpsOffset + 2 + i * 12))
    tiff.writeUInt32LE(0, gpsOffset + 2 + gpsBufs.length * 12)
  }
  extra.copy(tiff, extraStart)

  const app1 = Buffer.alloc(2); app1.writeUInt16BE(tiff.length + 8, 0)
  return Buffer.concat([
    Buffer.from([0xff, 0xd8, 0xff, 0xe1]), app1,
    Buffer.from('Exif\0\0', 'ascii'), tiff, Buffer.from([0xff, 0xd9]),
  ])
}

const iso = (date: Date | null) => date?.toISOString()

beforeEach(reset)

// --- Extraction --------------------------------------------------------------

test('extracts DateTimeOriginal honouring OffsetTimeOriginal', async () => {
  const buf = makeJpeg({ dto: '2023:05:14 12:00:00', offsetOriginal: '+05:30' })
  assert.equal(iso(await extractCaptureDate(buf)), '2023-05-14T06:30:00.000Z')
})

test('honours negative offsets and sub-seconds', async () => {
  const buf = makeJpeg({ dto: '2023:05:14 12:00:00', offsetOriginal: '-04:00', subOriginal: '123' })
  assert.equal(iso(await extractCaptureDate(buf)), '2023-05-14T16:00:00.123Z')
})

test('without a usable offset the wall clock is read as UTC', async () => {
  assert.equal(iso(await extractCaptureDate(makeJpeg({ dto: '2023:05:14 12:00:00' }))), '2023-05-14T12:00:00.000Z')
  assert.equal(iso(await extractCaptureDate(makeJpeg({ dto: '2023:05:14 12:00:00', offsetOriginal: '+99:99' }))), '2023-05-14T12:00:00.000Z')
  assert.equal(iso(await extractCaptureDate(makeJpeg({ dto: '2023:05:14 12:00:00', offsetOriginal: '+14:00' }))), '2023-05-13T22:00:00.000Z')
  assert.equal(iso(await extractCaptureDate(makeJpeg({ dto: '2023:05:14 12:00:00', offsetOriginal: '+15:00' }))), '2023-05-14T12:00:00.000Z')
})

test('falls back to CreateDate with OffsetTimeDigitized, prefers the original', async () => {
  const onlyCreate = makeJpeg({ create: '2020:01:02 03:04:05', offsetDigitized: '+02:00' })
  assert.equal(iso(await extractCaptureDate(onlyCreate)), '2020-01-02T01:04:05.000Z')
  const both = makeJpeg({
    dto: '2023:05:14 12:00:00', offsetOriginal: '+00:00',
    create: '1999:01:01 00:00:00', offsetDigitized: '+00:00',
  })
  assert.equal(iso(await extractCaptureDate(both)), '2023-05-14T12:00:00.000Z')
})

test('IFD0 ModifyDate alone is not a capture date', async () => {
  assert.equal(await extractCaptureDate(makeJpeg({ modify: '2024:06:01 10:00:00' })), null)
})

test('rejects zero, impossible, and far-future stamps', async () => {
  for (const dto of [
    '0000:00:00 00:00:00', '2023:00:14 12:00:00', '2023:13:14 12:00:00',
    '2023:02:30 12:00:00', '2023:02:29 12:00:00', '2023:05:14 24:00:00',
    '2023:05:14 12:00:60', '1899:12:31 23:59:59', 'not-a-date   12:00:00',
  ]) {
    assert.equal(await extractCaptureDate(makeJpeg({ dto })), null, dto)
  }
  const future = new Date(Date.now() + 2 * 365 * 24 * 60 * 60 * 1000)
  const pad = (n: number) => String(n).padStart(2, '0')
  const dto = `${future.getUTCFullYear()}:${pad(future.getUTCMonth() + 1)}:${pad(future.getUTCDate())} `
    + `${pad(future.getUTCHours())}:${pad(future.getUTCMinutes())}:${pad(future.getUTCSeconds())}`
  assert.equal(await extractCaptureDate(makeJpeg({ dto })), null)
  // A leap day in a leap year is real.
  assert.equal(iso(await extractCaptureDate(makeJpeg({ dto: '2024:02:29 12:00:00' }))), '2024-02-29T12:00:00.000Z')
})

test('GPS data neither breaks extraction nor leaks into the result', async () => {
  const buf = makeJpeg({ dto: '2023:05:14 12:00:00', offsetOriginal: '+00:00', gps: true })
  const result = await extractCaptureDate(buf)
  assert.equal(iso(result), '2023-05-14T12:00:00.000Z')
  assert.equal((result as any)?.latitude, undefined)
})

test('missing or malformed bytes yield null, never a throw', async () => {
  assert.equal(await extractCaptureDate(Buffer.alloc(0)), null)
  assert.equal(await extractCaptureDate(Buffer.from('definitely not an image')), null)
  const good = makeJpeg({ dto: '2023:05:14 12:00:00' })
  assert.equal(await extractCaptureDate(good.subarray(0, 20)), null)
  const png = await sharp({ create: { width: 4, height: 4, channels: 3, background: 'red' } }).png().toBuffer()
  assert.equal(await extractCaptureDate(png), null)
})

// --- Persistence -------------------------------------------------------------

test('valid EXIF sets capturedAt and galleryAt, marks indexed, preserves updatedAt', async () => {
  const row = addRow({ id: 'file-1' })
  const before = Date.now()
  await recordCaptureDate(makeFile() as any, makeJpeg({ dto: '2023:05:14 12:00:00', offsetOriginal: '+05:30' }))
  assert.equal(iso(row.capturedAt), '2023-05-14T06:30:00.000Z')
  assert.equal(iso(row.galleryAt), '2023-05-14T06:30:00.000Z')
  assert.ok(row.mediaIndexedAt && row.mediaIndexedAt.getTime() >= before && row.mediaIndexedAt.getTime() <= Date.now())
  assert.equal(row.updatedAt.getTime(), UPDATED.getTime())
  assert.equal(db.calls.length, 1)
  assert.deepEqual(
    { id: db.calls[0].where.id, userId: db.calls[0].where.userId, status: db.calls[0].where.status, mediaIndexedAt: db.calls[0].where.mediaIndexedAt },
    { id: 'file-1', userId: 'owner', status: 'active', mediaIndexedAt: null },
  )
  assert.equal(db.calls[0].data.updatedAt.getTime(), UPDATED.getTime())
})

test('no usable EXIF keeps galleryAt at creation and still marks indexed', async () => {
  const row = addRow({ id: 'file-1' })
  await recordCaptureDate(makeFile() as any, makeJpeg({ modify: '2024:06:01 10:00:00' }))
  assert.equal(row.capturedAt, null)
  assert.equal(row.galleryAt.getTime(), CREATED.getTime())
  assert.ok(row.mediaIndexedAt)
  assert.equal(row.updatedAt.getTime(), UPDATED.getTime())
  assert.equal(db.calls[0].data.capturedAt, undefined)
})

test('garbage and empty input index with the creation-time fallback', async () => {
  const row = addRow({ id: 'file-1' })
  await recordCaptureDate(makeFile() as any, Buffer.from('garbage'))
  assert.equal(row.capturedAt, null)
  assert.equal(row.galleryAt.getTime(), CREATED.getTime())
  assert.ok(row.mediaIndexedAt)
})

test('already-indexed files are skipped without touching the database', async () => {
  const indexedAt = new Date('2026-01-12T00:00:00.000Z')
  const row = addRow({ id: 'file-1', mediaIndexedAt: indexedAt })
  await recordCaptureDate(makeFile({ mediaIndexedAt: indexedAt }) as any, makeJpeg({ dto: '2023:05:14 12:00:00' }))
  assert.equal(db.calls.length, 0)
  assert.equal(row.capturedAt, null)
})

test('a second indexing pass cannot overwrite the first', async () => {
  const row = addRow({ id: 'file-1' })
  const staleSnapshot = makeFile()
  await recordCaptureDate(staleSnapshot as any, makeJpeg({ dto: '2023:05:14 12:00:00', offsetOriginal: '+00:00' }))
  const firstGalleryAt = row.galleryAt.getTime()
  const firstIndexedAt = row.mediaIndexedAt?.getTime()
  // A concurrent caller with the same pre-write snapshot retries; the
  // mediaIndexedAt-null guard makes its write a no-op.
  await recordCaptureDate(staleSnapshot as any, makeJpeg({ dto: '1999:01:01 00:00:00', offsetOriginal: '+00:00' }))
  assert.equal(row.galleryAt.getTime(), firstGalleryAt)
  assert.equal(row.mediaIndexedAt?.getTime(), firstIndexedAt)
  assert.equal(db.calls.length, 2)
})

test('stale updatedAt snapshot loses the optimistic race and writes nothing', async () => {
  const row = addRow({ id: 'file-1', updatedAt: new Date('2026-01-11T10:00:00.000Z') })
  await recordCaptureDate(makeFile() as any, makeJpeg({ dto: '2023:05:14 12:00:00' }))
  assert.equal(row.capturedAt, null)
  assert.equal(row.mediaIndexedAt, null)
})

test('owner and status guards leave foreign or trashed rows untouched', async () => {
  const foreign = addRow({ id: 'file-1', userId: 'someone-else' })
  await recordCaptureDate(makeFile() as any, makeJpeg({ dto: '2023:05:14 12:00:00' }))
  assert.equal(foreign.capturedAt, null)
  assert.equal(foreign.mediaIndexedAt, null)

  reset()
  const trashed = addRow({ id: 'file-1', status: 'deleted' })
  await recordCaptureDate(makeFile() as any, makeJpeg({ dto: '2023:05:14 12:00:00' }))
  assert.equal(trashed.capturedAt, null)
  assert.equal(trashed.mediaIndexedAt, null)
})

test('non-image files are never indexed', async () => {
  const row = addRow({ id: 'file-1', mimeType: 'video/mp4' })
  await recordCaptureDate(makeFile({ mimeType: 'video/mp4' }) as any, makeJpeg({ dto: '2023:05:14 12:00:00' }))
  assert.equal(db.calls.length, 0)
  assert.equal(row.mediaIndexedAt, null)
})

test('database failures are swallowed and leave the row retryable', async () => {
  const row = addRow({ id: 'file-1' })
  db.fail = true
  await assert.doesNotReject(recordCaptureDate(makeFile() as any, makeJpeg({ dto: '2023:05:14 12:00:00' })))
  assert.equal(row.mediaIndexedAt, null)
  db.fail = false
  await recordCaptureDate(makeFile() as any, makeJpeg({ dto: '2023:05:14 12:00:00' }))
  assert.ok(row.mediaIndexedAt)
})

test('missing file fields short-circuit without a database call', async () => {
  await assert.doesNotReject(recordCaptureDate(null as any, Buffer.alloc(0)))
  await assert.doesNotReject(recordCaptureDate({} as any, Buffer.alloc(0)))
  assert.equal(db.calls.length, 0)
})
