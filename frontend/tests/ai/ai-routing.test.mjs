import assert from 'node:assert/strict'
import { test } from 'bun:test'
import {
  aiRoutingWorkerOptions,
  buildAiRoutingPayload,
  parseAiRoutingResponse,
  validateAiRoutingDraft,
  withAiRoutingMode,
  withAiRoutingWorker,
} from '../../src/modules/ai/settings-ml-routing.ts'

const taskOrder = [
  'image.classification',
  'image.embedding',
  'image.object_detection',
  'image.ocr',
  'image.caption',
  'face.analysis',
]
const automatic = () =>
  Object.fromEntries(taskOrder.map((task) => [task, { mode: 'external-only' }]))
const worker = (id, grants, status = 'active') => ({
  id,
  name: id,
  status,
  maxConcurrency: 1,
  grants,
  online: true,
  lastSeenAt: null,
  createdAt: '',
  enrollmentExpiresAt: null,
})

test('AI routing parses all canonical tasks and rejects malformed rules', () => {
  const routing = {
    ...automatic(),
    'image.ocr': { mode: 'specific', workerId: ' ocr-box ' },
    'image.caption': { mode: 'external-only' },
  }
  assert.deepEqual(parseAiRoutingResponse({ routing, tasks: taskOrder }), {
    ...automatic(),
    'image.ocr': { mode: 'specific', workerId: 'ocr-box' },
    'image.caption': { mode: 'external-only' },
  })
  assert.equal(parseAiRoutingResponse({}), null)
  assert.equal(parseAiRoutingResponse({ routing: { ...automatic(), 'image.ocr': { mode: 'specific' } } }), null)
  assert.equal(parseAiRoutingResponse({ routing: { ...automatic(), 'image.ocr': { mode: 'bad' } } }), null)
})

test('AI routing payload normalizes drafts and specific workers', () => {
  const draft = {
    ...automatic(),
    'image.ocr': { mode: 'specific', workerId: ' ocr-box ' },
    'image.caption': { mode: 'external-only' },
  }
  const payload = buildAiRoutingPayload(draft)
  assert.deepEqual(payload['image.ocr'], { mode: 'specific', workerId: 'ocr-box' })
  assert.deepEqual(payload['image.caption'], { mode: 'external-only' })
  assert.deepEqual(payload['face.analysis'], { mode: 'external-only' })
  assert.deepEqual(buildAiRoutingPayload({ ...automatic(), 'image.ocr': { mode: 'specific', workerId: ' ' } })['image.ocr'], { mode: 'specific' })
})

test('AI specific worker options follow task capability and status', () => {
  const workers = [
    worker('ocr-box', [{ task: 'image.ocr' }]),
    worker('paused-ocr', [{ task: 'image.ocr' }], 'paused'),
    worker('caption-box', [{ task: 'image.caption' }]),
    worker('revoked-ocr', [{ task: 'image.ocr' }], 'revoked'),
  ]
  const options = aiRoutingWorkerOptions({
    workers,
    task: 'image.ocr',
  })
  assert.deepEqual(options.map((option) => option.id), ['ocr-box', 'paused-ocr'])
  const missing = aiRoutingWorkerOptions({
    workers,
    task: 'image.ocr',
    selectedWorkerId: 'gone',
  })
  assert.deepEqual(missing.at(-1), { id: 'gone', name: 'gone (unavailable)', unavailable: true })
})

test('AI routing validation requires a compatible specific worker and edits tasks by mode', () => {
  const workers = [
    worker('ocr-box', [{ task: 'image.ocr' }]),
  ]
  let draft = withAiRoutingMode({ draft: automatic(), task: 'image.ocr', mode: 'specific' })
  assert.match(validateAiRoutingDraft({ draft, workers }), /Choose a worker/)
  draft = withAiRoutingWorker({ draft, task: 'image.ocr', workerId: 'missing' })
  assert.match(validateAiRoutingDraft({ draft, workers }), /available worker/)
  draft = withAiRoutingWorker({ draft, task: 'image.ocr', workerId: 'ocr-box' })
  draft = withAiRoutingMode({ draft, task: 'image.ocr', mode: 'external-only' })
  assert.deepEqual(validateAiRoutingDraft({ draft, workers }), {
    ...automatic(),
    'image.ocr': { mode: 'external-only' },
  })
})
