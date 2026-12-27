// Piped to `bun run -` from the backend image's /app, with no host mounts.
import assert from 'node:assert/strict'
import { app } from './src/app.ts'
import { signAccessToken } from './src/utils/jwt.ts'
import { prisma } from './src/config/prisma.ts'
import { encodeGalleryCursor } from './src/modules/gallery/gallery.routes.ts'

const owner = '11111111-1111-4111-8111-111111111111'
const token = signAccessToken({ sub: owner, sid: 'bench-session' })
const server = app.listen(0, '127.0.0.1')
await new Promise(resolve => server.once('listening', resolve))
const base = `http://127.0.0.1:${server.address().port}/gallery`
async function page(query) {
  const response = await fetch(`${base}?${new URLSearchParams(query)}`, { headers: { Authorization: `Bearer ${token}` } })
  assert.equal(response.status, 200)
  return response.json()
}
async function measure(label, query) {
  const times = []
  let result
  for (let i = 0; i < 5; i++) {
    const start = performance.now()
    result = await page(query)
    times.push(performance.now() - start)
  }
  console.log(`${label}: median ${times.sort((a,b) => a-b)[2].toFixed(1)} ms (${result.files.length} rows)`)
  return result
}
try {
  assert.equal((await fetch(base)).status, 401)
  const expected = await prisma.$queryRaw`SELECT id, gallery_at AS galleryAt FROM files
    WHERE user_id = ${owner} AND status = 'active' AND (mime_type LIKE 'image/%' OR mime_type LIKE 'video/%')
    ORDER BY gallery_at DESC, id DESC`
  assert.ok(expected.length >= 100000)
  for (const order of ['desc', 'asc']) {
    if (order === 'asc') expected.reverse()
    const params = { order, limit: '100' }
    await measure(`${order} first`, params)
    const deep = await measure(`${order} last 100`, { ...params, cursor: encodeGalleryCursor(expected.at(-101)) })
    assert.deepEqual(deep.files.map(f => f.id), expected.slice(-100).map(f => f.id))
    assert.equal(deep.nextCursor, null)
    let cursor, count = 0
    do {
      const result = await page(cursor ? { ...params, cursor } : params)
      assert.ok(result.files.length)
      for (const file of result.files) assert.equal(file.id, expected[count++]?.id)
      cursor = result.nextCursor
    } while (cursor)
    assert.equal(count, expected.length)
    console.log(`${order}: ${count} items match independent SQL in exact order`)
  }
  for (const query of [{ starred: '1' }, { albumId: 'bench-album' }, { q: 'beach' }, { q: '2026-01-15' }, { kind: 'video' }]) {
    assert.ok((await measure(JSON.stringify(query), query)).files.length)
  }
  for (const query of [{ albumId: 'foreign-album' }, { albumId: 'missing' }, { q: '%' }]) {
    assert.deepEqual((await page(query)).files, [])
  }
} finally {
  server.close()
  await prisma.$disconnect()
}
