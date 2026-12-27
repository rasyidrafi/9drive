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
  Object.fromEntries(taskOrder.map((task) => [task, { mode: 'automatic' }]))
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
    'image.caption': { mode: 'prefer-builtin' },
  }
  const payload = buildAiRoutingPayload(draft)
  assert.deepEqual(payload['image.ocr'], { mode: 'specific', workerId: 'ocr-box' })
  assert.deepEqual(payload['image.caption'], { mode: 'prefer-builtin' })
  assert.deepEqual(payload['face.analysis'], { mode: 'automatic' })
  assert.deepEqual(buildAiRoutingPayload({ ...automatic(), 'image.ocr': { mode: 'specific', workerId: ' ' } })['image.ocr'], { mode: 'specific' })
})

test('AI specific worker options follow task capability, status and built-in exclusion', () => {
  const workers = [
    worker('builtin-ocr', [{ task: 'image.ocr' }]),
    worker('ocr-box', [{ task: 'image.ocr' }]),
    worker('paused-ocr', [{ task: 'image.ocr' }], 'paused'),
    worker('caption-box', [{ task: 'image.caption' }]),
    worker('revoked-ocr', [{ task: 'image.ocr' }], 'revoked'),
  ]
  const options = aiRoutingWorkerOptions({
    workers,
    task: 'image.ocr',
    builtinWorkerIds: ['builtin-ocr'],
  })
  assert.deepEqual(options.map((option) => option.id), ['ocr-box', 'paused-ocr'])
  const missing = aiRoutingWorkerOptions({
    workers,
    task: 'image.ocr',
    selectedWorkerId: 'gone',
    builtinWorkerIds: ['builtin-ocr'],
  })
  assert.deepEqual(missing.at(-1), { id: 'gone', name: 'gone (unavailable)', unavailable: true })
})

test('AI routing validation requires a compatible specific worker and edits tasks by mode', () => {
  const workers = [
    worker('builtin-ocr', [{ task: 'image.ocr' }]),
    worker('ocr-box', [{ task: 'image.ocr' }]),
  ]
  const builtinWorkerIds = ['builtin-ocr']
  let draft = withAiRoutingMode({ draft: automatic(), task: 'image.ocr', mode: 'specific' })
  assert.match(validateAiRoutingDraft({ draft, workers, builtinWorkerIds }), /Choose a worker/)
  draft = withAiRoutingWorker({ draft, task: 'image.ocr', workerId: 'builtin-ocr' })
  assert.match(validateAiRoutingDraft({ draft, workers, builtinWorkerIds }), /available worker/)
  draft = withAiRoutingWorker({ draft, task: 'image.ocr', workerId: 'ocr-box' })
  draft = withAiRoutingMode({ draft, task: 'image.ocr', mode: 'prefer-external' })
  assert.deepEqual(validateAiRoutingDraft({ draft, workers, builtinWorkerIds }), {
    ...automatic(),
    'image.ocr': { mode: 'prefer-external' },
  })
})
