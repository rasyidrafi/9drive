import assert from 'node:assert/strict'
import { readFile } from 'node:fs/promises'
import { test } from 'node:test'

test('worker OpenAPI has resolvable references and describes every processing task', async () => {
  const source = await readFile('../contracts/worker/v2/openapi.json', 'utf8')
  const doc = JSON.parse(source)
  for (const [, path] of source.matchAll(/"\$ref"\s*:\s*"#\/([^" ]+)"/g)) {
    const target = path.split('/').reduce((node, key) => node?.[key], doc)
    assert.ok(target, `Unresolved OpenAPI reference: ${path}`)
  }
  const { ProcessingTask, ProcessingJob } = doc.components.schemas
  const completion = doc.components.schemas.ProcessingCompleteRequest.properties.result
  assert.equal(completion.type, 'object')
  assert.equal(completion.additionalProperties, true)
  assert.match(completion.description, /after completion/)
  assert.deepEqual(completion.examples, [
    { state: 'ready', image: 'image.webp' },
    { state: 'original' },
    { state: 'ready', poster: 'poster.webp', hls: 'master.m3u8' },
    { thumbnail: 'thumbnail.webp', poster: 'poster.webp' },
    { frames: [{ file: 'frame-0.webp', timestampMs: 0 }] },
    {},
  ])
  const variants = ProcessingJob.oneOf.map((entry: { properties: { task: { const: string } } }) => entry.properties.task.const)
  assert.deepEqual(variants.sort(), [...ProcessingTask.enum].sort())
  for (const family of ['media', 'compression', 'processing', 'ai']) {
    for (const action of ['heartbeat', 'claim']) assert.ok(doc.paths[`/api/worker/v2/${family}/${action}`].post)
  }
})
