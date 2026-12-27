import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { runTrashBatch } from '../src/lib/trash-batch.ts'

test('restore removes only acknowledged IDs and leaves failed or skipped files unresolved', async () => {
  const result = await runTrashBatch(['restored', 'failed', 'skipped'], async () => ({
    restoredIds: ['restored', 'not-requested'], failed: [{ fileId: 'failed' }],
  }))
  assert.deepEqual(result, { removedIds: ['restored'], succeeded: 1, failed: 1, unconfirmed: 1 })
})

test('permanent delete preserves known failures while removing successes', async () => {
  const result = await runTrashBatch(['a', 'b', 'c'], async () => ({
    deleted: 2, failed: [{ fileId: 'b' }],
  }))
  assert.deepEqual(result, { removedIds: ['a', 'c'], succeeded: 2, failed: 1, unconfirmed: 0 })
})

test('permanent delete never guesses which files changed if the server silently skipped one', async () => {
  const result = await runTrashBatch(['a', 'b', 'c'], async () => ({
    deleted: 1, failed: [{ fileId: 'b' }],
  }))
  assert.deepEqual(result, { removedIds: [], succeeded: 1, failed: 1, unconfirmed: 1 })
})

test('bulk operations deduplicate IDs, respect the API limit, and stop after an uncertain response', async () => {
  const ids = Array.from({ length: 205 }, (_, index) => `file-${index}`)
  const chunks = []
  const result = await runTrashBatch([...ids, ids[0]], async (chunk) => {
    chunks.push(chunk)
    if (chunks.length === 2) throw new Error('Connection lost')
    return { deleted: chunk.length, failed: [] }
  })
  assert.deepEqual(chunks, [ids.slice(0, 100), ids.slice(100, 200)])
  assert.deepEqual(result, { removedIds: ids.slice(0, 100), succeeded: 100, failed: 0, unconfirmed: 105 })
})

test('a confirmed provider failure does not skip later batches on other storage', async () => {
  const ids = Array.from({ length: 101 }, (_, index) => String(index))
  const result = await runTrashBatch(ids, async chunk => {
    if (chunk.length === 100) throw Object.assign(new Error('batch failed'), { failedIds: chunk })
    return { deleted: 1, failed: [] }
  })
  assert.deepEqual(result, { removedIds: ['100'], succeeded: 1, failed: 100, unconfirmed: 0 })
})

test('a pending delete gates subsequent requests, including when its acknowledgement is lost', async () => {
  const ids = Array.from({ length: 201 }, (_, index) => String(index))
  const first = Promise.withResolvers()
  const submitted = []
  const result = runTrashBatch(ids, chunk => {
    submitted.push(chunk)
    return first.promise
  })
  await new Promise(resolve => setImmediate(resolve))
  assert.deepEqual(submitted, [ids.slice(0, 100)])
  first.reject(new Error('Lost acknowledgement'))
  assert.deepEqual(await result, { removedIds: [], succeeded: 0, failed: 0, unconfirmed: ids.length })
  assert.equal(submitted.length, 1)
})
