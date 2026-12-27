// Run in a network-isolated worker image. No app, database or storage is available.
import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import { randomBytes } from 'node:crypto'
import { once } from 'node:events'
import { createServer } from 'node:http'

const target = process.argv[2]
const family = target === 'thumbnail' ? 'media' : target
assert.ok(['media', 'compression', 'processing'].includes(family))
if (family === 'processing') {
  assert.equal(process.getuid(), 10001)
  // Heartbeat and claim load the engine but do not read its grouping catalog.
  const { loadProfileCatalog } = await import('./src/modules/ai/profile-catalog.ts')
  await loadProfileCatalog()
}
const token = randomBytes(32).toString('hex')
const prefix = `/worker/v2/${family}`
const ready = Promise.withResolvers()
const seen = new Set()
const server = createServer(async (request, response) => {
  try {
    assert.ok(request.headers.authorization === `Bearer ${token}`)
    assert.equal(request.method, 'POST')
    assert.ok([`${prefix}/heartbeat`, `${prefix}/claim`].includes(request.url))
    let raw = ''
    for await (const chunk of request) raw += chunk
    if (request.url.endsWith('/heartbeat')) {
      const { protocolVersion, capabilities } = JSON.parse(raw)
      assert.equal(protocolVersion, 2)
      assert.ok(capabilities.concurrency > 0)
      assert.ok((capabilities.formats ?? capabilities.tasks).length > 0)
      response.writeHead(family === 'media' ? 204 : 200, { 'Content-Type': 'application/json' }).end('{}')
    } else {
      response.writeHead(200, { 'Content-Type': 'application/json' }).end('{"job":null}')
    }
    seen.add(request.url)
    if (seen.size === 2) ready.resolve()
  } catch (error) {
    response.writeHead(400).end()
    ready.reject(error)
  }
})
server.listen(0, '127.0.0.1')
await once(server, 'listening')
const base = `http://127.0.0.1:${server.address().port}${prefix}`
const config = {
  media: { MEDIA_API_URL: base, MEDIA_WORKER_TOKEN: token },
  compression: { COMPRESSION_API_URL: base, COMPRESSION_WORKER_TOKEN: token },
  processing: { WORKER_URL: base, WORKER_TOKEN: token, WORKER_TASKS: 'image.rendition,video.rendition,video.frame,ai.preview,people.thumbnail,people.grouping' },
}
const worker = spawn(process.execPath, [`src/scripts/${family}-worker.ts`], {
  env: { PATH: process.env.PATH, HOME: '/tmp', TMPDIR: '/tmp', ...config[family] }, stdio: 'inherit',
})
const exited = once(worker, 'exit')
const deadline = setTimeout(() => { worker.kill('SIGKILL'); ready.reject(new Error('Worker startup timed out')) }, 20000)
try {
  await Promise.race([ready.promise, exited.then(() => { throw new Error('Worker exited before polling') })])
  worker.kill('SIGTERM')
  const [code] = await exited
  assert.equal(code, 0)
  console.log(`${target}: native v2 heartbeat, polling and shutdown OK`)
} finally {
  clearTimeout(deadline)
  if (worker.exitCode === null) worker.kill('SIGKILL')
  server.closeAllConnections()
  server.close()
}
