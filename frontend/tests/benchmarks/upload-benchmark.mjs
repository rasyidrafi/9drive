import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'

if (!process.argv.includes('--run')) {
  console.log('Use --run to execute the offline upload benchmark.')
  process.exit(0)
}
const { createUploadActions, setAuthSession } = await import('../upload-test-bundle.mjs')
const storage = new Map()
Object.defineProperty(globalThis, 'localStorage', { value: {
  getItem: key => storage.get(key) ?? null,
  setItem: (key, value) => storage.set(key, String(value)),
  removeItem: key => storage.delete(key),
} })
setAuthSession({ accessToken: 'offline', sessionId: 'offline', user: { id: 'benchmark' } })
const MiB = 1024 ** 2
const photos = Array.from({ length: 6 }, (_, i) => new File([new Uint8Array(1.5 * MiB)], `${i}.jpg`, { type: 'image/jpeg' }))
const movie = new File([new Uint8Array(Math.round(16.34 * MiB))], 'video.mov', { type: 'video/quicktime' })

async function measure(label, files, serial = false) {
  let active = 0, peak = 0, parts = 0, commits = 0, progress
  const sessions = new Map()
  globalThis.fetch = async (url, options) => {
    if (url.endsWith('/init')) {
      const size = Number(JSON.parse(options.body).sizeBytes)
      const sessionId = String(sessions.size)
      sessions.set(sessionId, { size, offset: 0 })
      await delay(25)
      return Response.json({ sessionId, provider: 's3', partSize: size > 16 * MiB ? 8 * MiB : undefined })
    }
    assert.equal(options.method, 'PUT')
    const session = sessions.get(url.split('/').pop())
    const end = session.offset + options.body.size
    assert.equal(options.headers.get('Content-Range'), `bytes ${session.offset}-${end - 1}/${session.size}`)
    peak = Math.max(peak, ++active)
    parts++
    await delay(25 + 1000 * options.body.size / (12.5 * MiB))
    active--
    session.offset = end
    return Response.json({ status: end === session.size ? 'completed' : 'uploading', offset: end })
  }
  const queue = createUploadActions(snapshot => { progress = snapshot }, () => commits++)
  const identities = await Promise.all(files.map(async file => ({
    sha256: createHash('sha256').update(new Uint8Array(await file.arrayBuffer())).digest('hex'),
    allowDuplicate: true,
  })))
  const start = performance.now()
  if (serial) {
    for (const [index, file] of files.entries()) {
      await queue.uploadFiles({ files: [file], identities: [identities[index]], folderId: null })
    }
  } else await queue.uploadFiles({ files, identities, folderId: null })
  const ms = Math.round(performance.now() - start)
  assert.equal(progress.status, 'done')
  assert.equal(commits, files.length)
  assert.equal(sessions.size, files.length)
  for (const { offset, size } of sessions.values()) assert.equal(offset, size)
  return { label, ms, peak, parts }
}
console.table([
  await measure('16.34 MiB MOV', [movie]),
  await measure('6 photos, serial', photos, true),
  await measure('6 photos, queued', photos),
])
