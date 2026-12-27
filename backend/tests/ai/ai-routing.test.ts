import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { test } from 'node:test'
import {
  builtinMayClaim,
  builtinShouldYield,
  DEFAULT_ROUTING,
  defersToBuiltin,
  externalMayClaim,
  localWorkerKey,
  managedLocalGrant,
  mergeRoutingRecord,
  parseRouting,
  permitsWorker,
  resolveRouting,
} from '../../src/modules/ai/routing.js'
import { tasks, type Grant } from '../../src/modules/ai/tasks.js'

const builtin = { id: 'builtin-ocr', builtin: true }
const external = { id: 'external-ocr', builtin: false }
const otherExternal = { id: 'other-ocr', builtin: false }

test('AI routing defaults keep every task automatic', () => {
  assert.deepEqual(resolveRouting({}), DEFAULT_ROUTING)
  assert.deepEqual(Object.keys(DEFAULT_ROUTING).sort(), [...tasks].sort())
  assert.ok(Object.values(DEFAULT_ROUTING).every((rule) => rule.mode === 'automatic'))
  assert.deepEqual(resolveRouting(parseRouting(null)), DEFAULT_ROUTING)
  assert.deepEqual(resolveRouting({ 'image.ocr': { mode: 'builtin-only' } }), {
    ...DEFAULT_ROUTING,
    'image.ocr': { mode: 'builtin-only' },
  })
})

test('stored AI routing ignores malformed rules and non-AI processing tasks', () => {
  const parsed = parseRouting(JSON.stringify({
    'image.ocr': { mode: 'specific', workerId: 'external-ocr' },
    'image.caption': { mode: 'external-only' },
    'image.rendition': { mode: 'specific', workerId: 'processing-worker' },
    'unknown.task': { mode: 'builtin-only' },
  }))
  assert.deepEqual(parsed, {
    'image.ocr': { mode: 'specific', workerId: 'external-ocr' },
    'image.caption': { mode: 'external-only' },
  })
  assert.deepEqual(parseRouting('not json'), {})
  assert.deepEqual(parseRouting(JSON.stringify({ 'image.ocr': { mode: 'specific' } })), {})
  assert.deepEqual(parseRouting(JSON.stringify({
    'image.ocr': { mode: 'specific', workerId: 'x'.repeat(49) },
  })), {})
  assert.deepEqual(parseRouting(JSON.stringify({
    'image.ocr': { mode: 'automatic', workerId: 'external-ocr' },
  })), {})
})

test('AI routing modes gate built-in and external workers without strict fallback', () => {
  assert.ok(permitsWorker({ mode: 'automatic' }, builtin))
  assert.ok(permitsWorker({ mode: 'automatic' }, external))
  assert.ok(!builtinShouldYield({ mode: 'automatic' }))
  assert.ok(!defersToBuiltin({ mode: 'automatic' }))

  assert.ok(permitsWorker({ mode: 'prefer-builtin' }, builtin))
  assert.ok(permitsWorker({ mode: 'prefer-builtin' }, external))
  assert.ok(defersToBuiltin({ mode: 'prefer-builtin' }))
  assert.ok(!builtinShouldYield({ mode: 'prefer-builtin' }))

  assert.ok(permitsWorker({ mode: 'prefer-external' }, builtin))
  assert.ok(permitsWorker({ mode: 'prefer-external' }, external))
  assert.ok(builtinShouldYield({ mode: 'prefer-external' }))
  assert.ok(!defersToBuiltin({ mode: 'prefer-external' }))

  assert.ok(permitsWorker({ mode: 'builtin-only' }, builtin))
  assert.ok(!permitsWorker({ mode: 'builtin-only' }, external))
  assert.ok(!externalMayClaim({ mode: 'builtin-only' }, external.id))
  assert.ok(!builtinShouldYield({ mode: 'builtin-only' }))

  assert.ok(!permitsWorker({ mode: 'external-only' }, builtin))
  assert.ok(permitsWorker({ mode: 'external-only' }, external))
  assert.ok(!builtinMayClaim({ mode: 'external-only' }, builtin.id))

  const specificExternal = { mode: 'specific' as const, workerId: external.id }
  assert.ok(permitsWorker(specificExternal, external))
  assert.ok(!permitsWorker(specificExternal, otherExternal))
  assert.ok(!permitsWorker(specificExternal, builtin))
  assert.ok(externalMayClaim(specificExternal, external.id))
  assert.ok(!externalMayClaim(specificExternal, otherExternal.id))
  assert.ok(!builtinMayClaim(specificExternal, builtin.id))

  const specificBuiltin = { mode: 'specific' as const, workerId: builtin.id }
  assert.ok(permitsWorker(specificBuiltin, builtin))
  assert.ok(!permitsWorker(specificBuiltin, external))
  assert.ok(builtinMayClaim(specificBuiltin, builtin.id))
})

test('managed worker identity is per pinned tuple but per task for open workers', () => {
  const a = { task: 'face.analysis', modelId: 'example/Face', modelRevision: 'A' } satisfies Grant
  const s = { ...a, modelRevision: 'S' }
  const digest = createHash('sha256').update(JSON.stringify([a.task, a.modelId, a.modelRevision])).digest('hex')
  const managedKey = localWorkerKey(a)
  assert.equal(managedKey, `local:${digest}`)
  assert.notEqual(managedKey, localWorkerKey(s))
  assert.notEqual(managedKey, localWorkerKey({ ...a, modelId: a.modelId.toLowerCase() }))
  assert.deepEqual(managedLocalGrant({ managedKey, grants: [a] }), a)
  assert.equal(managedLocalGrant({ managedKey, grants: [s] }), undefined)
  assert.equal(managedLocalGrant({ managedKey, grants: [a, s] }), undefined)
  assert.equal(managedLocalGrant({ managedKey: 'local:face.analysis', grants: [a] }), undefined)
  assert.equal(localWorkerKey({ ...a, task: 'image.ocr' }), 'local:image.ocr')
  assert.equal(localWorkerKey({ ...s, task: 'image.ocr' }), 'local:image.ocr')
})

test('partial AI routing updates preserve other AI and processing task entries', () => {
  const stored = {
    'image.ocr': { mode: 'external-only' },
    'image.rendition': { mode: 'specific', workerId: 'processing-worker' },
    'people.thumbnail': { mode: 'prefer-builtin' },
  }
  const merged = mergeRoutingRecord({
    stored,
    patch: { 'image.caption': { mode: 'builtin-only' } },
  })
  assert.deepEqual(merged.routing['image.ocr'], { mode: 'external-only' })
  assert.deepEqual(merged.routing['image.caption'], { mode: 'builtin-only' })
  assert.deepEqual(merged.routing['face.analysis'], { mode: 'automatic' })
  assert.deepEqual(merged.record['image.rendition'], {
    mode: 'specific',
    workerId: 'processing-worker',
  })
  assert.deepEqual(merged.record['people.thumbnail'], { mode: 'prefer-builtin' })
  assert.deepEqual(merged.record['image.ocr'], { mode: 'external-only' })
  assert.deepEqual(merged.record['image.caption'], { mode: 'builtin-only' })
})
