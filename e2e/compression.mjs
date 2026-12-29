import assert from 'node:assert/strict'
import { crc32, deflateSync } from 'node:zlib'
import { setTimeout as delay } from 'node:timers/promises'
import { downloadDirect } from './direct-storage.mjs'

function png() {
  const chunk = (tag, body) => {
    const buffer = Buffer.alloc(body.length + 12)
    buffer.writeUInt32BE(body.length)
    buffer.write(tag, 4)
    body.copy(buffer, 8)
    buffer.writeUInt32BE(crc32(buffer.subarray(4, -4)), buffer.length - 4)
    return buffer
  }
  const header = Buffer.alloc(13)
  header.writeUInt32BE(512, 0)
  header.writeUInt32BE(256, 4)
  header[8] = 8
  header[9] = 2
  const rows = Buffer.alloc(256 * (1 + 512 * 3))
  for (let y = 0; y < 256; y++) for (let x = 0; x < 512; x++) {
    rows[y * (1 + 512 * 3) + 1 + x * 3] = x < 256 ? 200 : 40
  }
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header),
    chunk('IDAT', deflateSync(rows, { level: 0 })), chunk('IEND', Buffer.alloc(0))])
}

export async function checkCompression({ origin, page, upload, owner, other, request }) {
  await page.goto(origin + '/all-files')
  const original = png()
  await upload('compress.png', 'image/png', original)
  await page.getByRole('button', { name: 'Open compress.png menu' }).waitFor()
  const source = (await request('/files', owner)).files.find(f => f.name === 'compress.png')
  const initial = await request('/compression', owner)
  assert.equal(initial.policy.automatic, false)
  assert.equal(initial.policy.mode, 'review')
  assert.equal(initial.jobs.length, 0)
  const queued = await fetch(origin + '/api/compression/jobs', { method: 'POST',
    headers: { Authorization: `Bearer ${owner}`, 'Content-Type': 'application/json' },
    body: JSON.stringify({ fileIds: [source.id], folderIds: [], expectedMode: 'review' }) })
  assert.equal((await queued.json()).queued, 1)
  let job
  for (let i = 0; i < 60; i++) {
    job = (await request('/compression', owner)).jobs.find(j => j.fileId === source.id)
    if (job && ['review','failed','skipped'].includes(job.status)) break
    await delay(1000)
  }
  assert.equal(job?.status, 'review', `compression ${job?.status} ${job?.errorCode}`)
  assert.equal((await request('/compression', other)).jobs.length, 0)
  const download = () => downloadDirect(`${origin}/api/files/${source.id}/download`, owner)
  assert.deepEqual(Buffer.from(await (await download()).arrayBuffer()), original)
  await page.goto(origin + '/settings#compression-review')
  await page.getByRole('button', { name: 'Review compress.png', exact: true }).click()
  for (const label of ['Original', 'Compressed']) {
    const img = page.getByAltText(`${label}: compress.png`, { exact: true })
    assert.equal(await img.evaluate(async el => { await el.decode(); return el.naturalWidth }), 512)
  }
  await page.getByRole('button', { name: 'Replace original', exact: true }).click()
  await page.getByRole('button', { name: 'Replace permanently', exact: true }).click()
  await page.getByRole('dialog').waitFor({ state: 'hidden' })
  const updated = (await request('/files', owner)).files.find(f => f.id === source.id)
  assert.equal(updated.name, 'compress.avif')
  assert.notEqual(updated.thumbnailVersion, source.thumbnailVersion)
  const output = Buffer.from(await (await download()).arrayBuffer())
  assert.equal(output.toString('ascii', 4, 12), 'ftypavif')
  assert.ok(output.length * 100 <= original.length * 95)
  console.log('OK: isolated S3 compression, private review, explicit replacement and preserved File ID')
}
