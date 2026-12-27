import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { adminFiltersFor } from '../src/modules/settings/navigation.ts'
import {
  BUILTIN_PROCESSING_WORKER_ID,
  MAX_PROCESSING_WORKER_NAME_LENGTH,
  formatProcessingFactValue,
  formatProcessingTasks,
  parseProcessingRegistryResponse,
  processingDashboardWorkers,
  processingFactEntries,
  processingRegistryPath,
  processingRoutingPath,
  processingTaskAccessSummary,
  processingTaskDescription,
  processingTaskLabel,
  processingTaskLabels,
  processingTasks,
  processingWorkerOnline,
  processingWorkerRevokePath,
  processingWorkersPath,
  validateProcessingWorkerDraft,
} from '../src/modules/settings/processing-workers.ts'
import {
  buildProcessingRoutingPayload,
  createDefaultProcessingRouting,
  isProcessingRoutingDirty,
  parseProcessingRoutingResponse,
  processingRoutingChoices,
  processingRoutingModes,
  processingRoutingWorkerOptions,
  validateProcessingRoutingDraft,
  withProcessingRoutingMode,
  withProcessingRoutingWorker,
} from '../src/modules/settings/processing-workers-routing.ts'
import {
  isProcessingJobActive,
  parseProcessingOverviewResponse,
  processingActiveJobs,
  processingFailedJobs,
  processingJobElapsedSeconds,
  processingJobProgressPercent,
  processingJobStatusLabel,
  processingStatsRows,
  processingStatsTotals,
} from '../src/modules/settings/processing-workers-activity.ts'

const here = new URL('.', import.meta.url)
const read = (name) => readFileSync(fileURLToPath(new URL(name, here)), 'utf8')
const settingsSource = (name) => read(`../src/modules/settings/${name}`)
const timestamp = '2026-01-01T00:00:00.000Z'

const workerRow = (overrides = {}) => ({
  id: 'worker-1',
  name: 'Home GPU',
  status: 'active',
  managed: false,
  createdAt: timestamp,
  lastSeenAt: timestamp,
  media: null,
  compression: null,
  ai: null,
  processing: {
    grants: ['video.rendition'],
    advertisedTasks: ['video.rendition'],
    online: true,
    heartbeatAt: timestamp,
    concurrency: 2,
    resources: { cpu: 8 },
    capabilities: { encoders: ['libsvtav1'] },
  },
  ...overrides,
})

test('processing tasks expose labels, access explanations and safe formatters', () => {
  assert.deepEqual([...processingTasks], [
    'image.rendition',
    'video.rendition',
    'video.frame',
    'ai.preview',
    'people.thumbnail',
    'people.grouping',
  ])
  assert.deepEqual(Object.keys(processingTaskLabels), [...processingTasks])
  for (const task of processingTasks) {
    assert.ok(processingTaskLabel(task))
    assert.ok(processingTaskDescription(task))
  }
  assert.equal(processingTaskLabel('custom.task'), 'custom.task')
  assert.equal(processingTaskLabel('constructor'), 'constructor')
  assert.equal(processingTaskDescription('unknown'), '')
  assert.equal(
    formatProcessingTasks(['image.rendition', 'people.grouping']),
    'Image renditions, People merge proposals',
  )
  assert.equal(formatProcessingTasks([]), 'No processing tasks')
  assert.equal(processingTaskAccessSummary(['image.rendition']), 'original media')
  assert.equal(processingTaskAccessSummary(['people.grouping']), 'face data')
  assert.equal(
    processingTaskAccessSummary(['image.rendition', 'people.thumbnail']),
    'original media and face data',
  )
  assert.equal(processingTaskAccessSummary(['unknown']), '')
  assert.equal(BUILTIN_PROCESSING_WORKER_ID, 'builtin')
})

test('registry parser normalizes built-in and external processing workers without leaking unknown tasks', () => {
  const registry = parseProcessingRegistryResponse({
    builtin: {
      media: { online: true },
      compression: { online: false },
      processing: {
        online: true,
        heartbeatAt: timestamp,
        concurrency: 2,
        advertisedTasks: ['image.rendition'],
        resources: { cpu: 4 },
        capabilities: { encoders: ['av1'] },
      },
    },
    workers: [
      workerRow({
        processing: {
          grants: [
            'video.rendition',
            'people.grouping',
            'bogus',
            'video.rendition',
            42,
          ],
          advertisedTasks: ['video.rendition', 'image.rendition', 7],
          online: true,
          heartbeatAt: timestamp,
          concurrency: 4,
          resources: { cpu: 8, memory: '16 GiB' },
          capabilities: { encoders: ['libsvtav1'] },
        },
      }),
      workerRow({
        id: 'media-worker',
        name: 'Thumbnail worker',
        offline: true,
        processing: null,
      }),
      { id: '', name: 'Bad' },
    ],
  })
  assert.ok(registry)
  assert.equal(registry.builtin.processing.online, true)
  assert.equal(registry.builtin.processing.concurrency, 2)
  assert.deepEqual(registry.builtin.processing.grants, ['image.rendition'])
  assert.deepEqual(registry.builtin.processing.advertisedTasks, ['image.rendition'])
  assert.equal(registry.workers.length, 2)
  const worker = registry.workers[0]
  assert.deepEqual(worker.processing.grants, ['video.rendition', 'people.grouping'])
  assert.deepEqual(worker.processing.advertisedTasks, [
    'video.rendition',
    'image.rendition',
  ])
  assert.equal(worker.processing.concurrency, 4)
  assert.deepEqual(worker.processing.resources, { cpu: 8, memory: '16 GiB' })
  assert.deepEqual(worker.processing.capabilities, { encoders: ['libsvtav1'] })
  assert.equal(registry.workers[1].processing, null)
  assert.equal(processingWorkerOnline(registry.workers[0]), true)
  assert.equal(
    processingWorkerOnline({ status: 'paused', processing: worker.processing }),
    false,
  )
  const display = processingDashboardWorkers(registry)
  assert.equal(display.builtin.online, true)
  assert.deepEqual(
    display.external.map((item) => item.id),
    ['worker-1'],
  )
  assert.equal(parseProcessingRegistryResponse({ workers: 'bad' }), null)
  assert.equal(parseProcessingRegistryResponse(null), null)
})

test('registry readiness preserves task diagnostics and rejects malformed data', () => {
  const readiness = { mode: 'hybrid', tasks: [
    { task: 'ai.preview', ready: false, reason: 'Missing external grant' },
    { task: 'image.classification', ready: true, reason: null },
  ] }
  assert.deepEqual(parseProcessingRegistryResponse({ workers: [], readiness }).readiness, readiness)
  assert.equal(parseProcessingRegistryResponse({ workers: [] }).readiness, null)
  assert.equal(parseProcessingRegistryResponse({ workers: [], readiness: { ...readiness, mode: 'other' } }).readiness, null)
  assert.equal(parseProcessingRegistryResponse({ workers: [], readiness: { ...readiness, tasks: [{ task: 'ai.preview', ready: 'yes', reason: null }] } }).readiness, null)
})

test('overview parser applies built-in-only defaults and keeps valid jobs and stats', () => {
  const overview = parseProcessingOverviewResponse({
    tasks: ['image.rendition', 'video.frame', 'image.rendition'],
    routing: {
      'image.rendition': { mode: 'automatic' },
      'people.grouping': { mode: 'specific', workerId: 'worker-1' },
    },
    jobs: [
      {
        id: 'job-running',
        task: 'video.frame',
        status: 'running',
        workerId: 'worker-1',
        createdAt: timestamp,
        startedAt: timestamp,
        completedAt: null,
        progressPercent: 42,
        etaSeconds: 90,
        errorCode: null,
      },
      {
        id: 'job-failed',
        task: 'image.rendition',
        status: 'failed',
        workerId: 'builtin',
        createdAt: timestamp,
        startedAt: timestamp,
        completedAt: '2026-01-01T00:02:00.000Z',
        progressPercent: 150,
        etaSeconds: -1,
        errorCode: 'MODEL_TIMEOUT',
      },
      { id: '', task: 'video.frame', status: 'running' },
    ],
    stats: [
      { task: 'video.frame', completed: 3, failed: 1, averageSeconds: 12.5 },
      { task: 'extra.task', completed: 1, failed: 0, averageSeconds: null },
    ],
  })
  assert.ok(overview)
  assert.deepEqual(overview.tasks, ['image.rendition', 'video.frame'])
  assert.equal(overview.routing['image.rendition'].mode, 'automatic')
  assert.equal(overview.routing['video.rendition'].mode, 'builtin-only')
  assert.equal(overview.routing['people.grouping'].mode, 'specific')
  assert.equal(overview.routing['people.grouping'].workerId, 'worker-1')
  assert.equal(overview.jobs.length, 2)
  assert.equal(overview.jobs[0].progressPercent, 42)
  assert.equal(overview.jobs[0].etaSeconds, 90)
  assert.equal(overview.jobs[1].progressPercent, null)
  assert.equal(overview.jobs[1].etaSeconds, null)
  assert.equal(overview.jobs[1].errorCode, 'MODEL_TIMEOUT')
  assert.equal(overview.stats.length, 2)
  assert.equal(parseProcessingOverviewResponse(null), null)
  assert.equal(
    parseProcessingOverviewResponse({
      tasks: [],
      jobs: [],
      stats: [],
      routing: { 'image.rendition': { mode: 'invalid' } },
    }),
    null,
  )
  assert.equal(
    parseProcessingOverviewResponse({ tasks: [], jobs: 'bad', stats: [], routing: {} }),
    null,
  )
})

test('routing defaults to built-in only and specific rules only accept external workers', () => {
  assert.deepEqual([...processingRoutingModes], [
    'automatic',
    'prefer-builtin',
    'prefer-external',
    'builtin-only',
    'external-only',
    'specific',
  ])
  assert.equal(processingRoutingChoices.length, 6)
  const defaults = createDefaultProcessingRouting()
  for (const task of processingTasks) assert.equal(defaults[task].mode, 'builtin-only')
  assert.deepEqual(
    parseProcessingRoutingResponse({
      routing: { 'image.rendition': { mode: 'automatic', workerId: 'ignored' } },
    })['image.rendition'],
    { mode: 'automatic' },
  )
  assert.equal(
    parseProcessingRoutingResponse({
      routing: { 'image.rendition': { mode: 'specific' } },
    }),
    null,
  )
  const registry = parseProcessingRegistryResponse({
    builtin: { processing: null },
    workers: [
      workerRow({
        id: 'image-box',
        name: 'Image box',
        processing: {
          grants: ['image.rendition'],
          advertisedTasks: ['image.rendition'],
          online: true,
          heartbeatAt: timestamp,
          concurrency: 1,
          resources: null,
          capabilities: null,
        },
      }),
      workerRow({
        id: 'video-box',
        name: 'Video box',
        processing: {
          grants: ['video.rendition'],
          advertisedTasks: ['video.rendition'],
          online: true,
          heartbeatAt: timestamp,
          concurrency: 1,
          resources: null,
          capabilities: null,
        },
      }),
      workerRow({
        id: 'revoked-box',
        name: 'Revoked box',
        status: 'revoked',
        processing: {
          grants: ['image.rendition'],
          advertisedTasks: ['image.rendition'],
          online: false,
          heartbeatAt: timestamp,
          concurrency: 1,
          resources: null,
          capabilities: null,
        },
      }),
    ],
  })
  assert.ok(registry)
  const workers = registry.workers
  assert.deepEqual(
    processingRoutingWorkerOptions({ workers, task: 'image.rendition' }).map(
      (option) => option.id,
    ),
    ['image-box'],
  )
  const unavailable = processingRoutingWorkerOptions({
    workers,
    task: 'image.rendition',
    selectedWorkerId: 'missing-box',
  })
  assert.equal(unavailable.some((option) => option.unavailable), true)
  assert.equal(
    processingRoutingWorkerOptions({
      workers,
      task: 'image.rendition',
      selectedWorkerId: 'builtin',
    }).some((option) => option.id === 'builtin' && option.unavailable),
    true,
  )

  let draft = withProcessingRoutingMode({
    draft: createDefaultProcessingRouting(),
    task: 'image.rendition',
    mode: 'specific',
  })
  assert.match(
    validateProcessingRoutingDraft({ draft, workers }),
    /Choose an external worker for Image renditions/,
  )
  draft = withProcessingRoutingWorker({
    draft,
    task: 'image.rendition',
    workerId: 'builtin',
  })
  assert.match(
    validateProcessingRoutingDraft({ draft, workers }),
    /Choose an external worker for Image renditions/,
  )
  draft = withProcessingRoutingWorker({
    draft,
    task: 'image.rendition',
    workerId: 'video-box',
  })
  assert.match(
    validateProcessingRoutingDraft({ draft, workers }),
    /Choose an available external worker for Image renditions/,
  )
  draft = withProcessingRoutingWorker({
    draft,
    task: 'image.rendition',
    workerId: 'image-box',
  })
  const saved = validateProcessingRoutingDraft({ draft, workers })
  assert.equal(typeof saved, 'object')
  assert.deepEqual(saved['image.rendition'], {
    mode: 'specific',
    workerId: 'image-box',
  })
  assert.equal(saved['video.rendition'].mode, 'builtin-only')
  assert.equal(isProcessingRoutingDirty(saved, createDefaultProcessingRouting()), true)
  assert.equal(isProcessingRoutingDirty(saved, saved), false)
  assert.deepEqual(
    buildProcessingRoutingPayload({
      ...saved,
      'video.rendition': { mode: 'automatic', workerId: 'stale' },
    })['video.rendition'],
    { mode: 'automatic' },
  )
})

test('registration validation requires explicit sensitive grant confirmation', () => {
  assert.deepEqual(
    validateProcessingWorkerDraft({
      name: '  GPU box  ',
      tasks: ['people.grouping', 'image.rendition', 'unknown', 'image.rendition'],
      trusted: true,
    }),
    {
      name: 'GPU box',
      tasks: ['image.rendition', 'people.grouping'],
      trusted: true,
    },
  )
  for (const draft of [
    { name: '   ', tasks: ['image.rendition'], trusted: true },
    { name: 'x'.repeat(MAX_PROCESSING_WORKER_NAME_LENGTH + 1), tasks: ['image.rendition'], trusted: true },
    { name: 'Worker', tasks: [], trusted: true },
    { name: 'Worker', tasks: ['unknown'], trusted: true },
  ]) {
    assert.equal(typeof validateProcessingWorkerDraft(draft), 'string')
  }
  const unconfirmedOriginal = validateProcessingWorkerDraft({
    name: 'Worker',
    tasks: ['video.rendition'],
    trusted: false,
  })
  assert.match(String(unconfirmedOriginal), /sensitive original media/)
  const unconfirmedFace = validateProcessingWorkerDraft({
    name: 'Worker',
    tasks: ['people.thumbnail'],
    trusted: false,
  })
  assert.match(String(unconfirmedFace), /sensitive face data/)
  const unconfirmedBoth = validateProcessingWorkerDraft({
    name: 'Worker',
    tasks: ['video.frame', 'people.grouping'],
    trusted: false,
  })
  assert.match(String(unconfirmedBoth), /sensitive original media and face data/)
  assert.equal(processingRegistryPath, '/system/workers')
  assert.equal(processingWorkersPath, '/system/workers/processing')
  assert.equal(processingRoutingPath, '/system/workers/processing/routing')
  assert.equal(
    processingWorkerRevokePath('worker/one'),
    '/system/workers/processing/worker%2Fone/revoke',
  )
})

test('resource and capability facts are bounded and render scalar and structured values safely', () => {
  assert.equal(formatProcessingFactValue(true), 'Yes')
  assert.equal(formatProcessingFactValue(false), 'No')
  assert.equal(formatProcessingFactValue(null), '—')
  assert.equal(formatProcessingFactValue(' trimmed '), 'trimmed')
  assert.equal(formatProcessingFactValue(['cuda', 'av1']), 'cuda, av1')
  assert.equal(formatProcessingFactValue([]), 'None')
  assert.equal(formatProcessingFactValue({ encoders: ['av1'] }), '{"encoders":["av1"]}')
  const long = formatProcessingFactValue('x'.repeat(500))
  assert.ok(long.length <= 160)
  const entries = processingFactEntries({
    cpu: 8,
    gpu: true,
    encoders: ['libsvtav1', 'av1_nvenc'],
    nested: { device: 'cuda' },
    empty: null,
    missing: undefined,
  })
  const byKey = Object.fromEntries(entries.map((fact) => [fact.key, fact.value]))
  assert.equal(byKey.cpu, '8')
  assert.equal(byKey.gpu, 'Yes')
  assert.equal(byKey.encoders, 'libsvtav1, av1_nvenc')
  assert.match(byKey.nested, /cuda/)
  assert.equal(byKey.empty, '—')
  assert.equal(byKey.missing, '—')
  assert.equal(processingFactEntries(null).length, 0)
  const many = Object.fromEntries(
    Array.from({ length: 30 }, (_item, index) => [`key-${index}`, index]),
  )
  assert.equal(processingFactEntries(many).length, 24)
})

test('activity helpers summarize performance and track active and failed jobs', () => {
  const jobs = [
    {
      id: 'running',
      task: 'video.frame',
      status: 'running',
      workerId: 'worker-1',
      createdAt: timestamp,
      startedAt: timestamp,
      completedAt: null,
      progressPercent: 42,
      etaSeconds: 90,
      errorCode: null,
    },
    {
      id: 'failed',
      task: 'image.rendition',
      status: 'failed',
      workerId: 'builtin',
      createdAt: timestamp,
      startedAt: timestamp,
      completedAt: '2026-01-01T00:02:00.000Z',
      progressPercent: null,
      etaSeconds: null,
      errorCode: 'MODEL_TIMEOUT',
    },
    {
      id: 'done',
      task: 'image.rendition',
      status: 'completed',
      workerId: 'builtin',
      createdAt: timestamp,
      startedAt: timestamp,
      completedAt: timestamp,
      progressPercent: 100,
      etaSeconds: 0,
      errorCode: null,
    },
  ]
  assert.equal(isProcessingJobActive(jobs[0]), true)
  assert.equal(isProcessingJobActive(jobs[2]), false)
  assert.deepEqual(processingActiveJobs(jobs).map((job) => job.id), ['running'])
  assert.deepEqual(processingFailedJobs(jobs).map((job) => job.id), ['failed'])
  assert.equal(processingJobStatusLabel('running'), 'Running')
  assert.equal(processingJobStatusLabel('custom'), 'custom')
  assert.equal(processingJobProgressPercent({ progressPercent: 42 }), 42)
  assert.equal(processingJobProgressPercent({ progressPercent: 101 }), null)
  assert.equal(
    processingJobElapsedSeconds(jobs[0], Date.parse(timestamp) + 5_000),
    5,
  )
  assert.equal(processingJobElapsedSeconds(jobs[1]), 120)
  assert.equal(processingJobElapsedSeconds(jobs[2]), 0)
  const stats = [
    { task: 'video.frame', completed: 3, failed: 1, averageSeconds: 12.5 },
    { task: 'extra.task', completed: 1, failed: 0, averageSeconds: null },
  ]
  const rows = processingStatsRows(stats)
  assert.equal(rows.length, 7)
  const image = rows.find((row) => row.task === 'image.rendition')
  assert.deepEqual(image, {
    task: 'image.rendition',
    completed: 0,
    failed: 0,
    averageSeconds: null,
  })
  assert.deepEqual(processingStatsTotals(stats), { completed: 4, failed: 1 })
})

test('navigation adds Workers all tab without changing default or Jobs filters', () => {
  assert.deepEqual([...adminFiltersFor(true)], ['thumbnails', 'compression', 'ai'])
  assert.deepEqual([...adminFiltersFor(false)], ['thumbnails', 'compression'])
  assert.deepEqual([...adminFiltersFor(true, { includeAll: true })], [
    'all',
    'thumbnails',
    'compression',
    'ai',
  ])
  assert.deepEqual([...adminFiltersFor(false, { includeAll: true })], [
    'all',
    'thumbnails',
    'compression',
  ])
})

test('settings integration mounts the dashboard in Workers all and uses documented endpoints', () => {
  const dashboard = settingsSource('processing-workers-dashboard.tsx')
  const model = settingsSource('processing-workers.ts')
  const state = settingsSource('processing-workers-state.ts')
  const registration = settingsSource('processing-workers-registration.tsx')
  const routingPanel = settingsSource('processing-workers-routing-panel.tsx')
  const jobs = settingsSource('processing-workers-jobs.tsx')
  const list = settingsSource('processing-workers-list.tsx')
  const administration = settingsSource('administration.tsx')
  const source = [dashboard, model, state, registration, routingPanel, jobs, list].join('\n')

  assert.match(administration, /ProcessingWorkersDashboard/)
  assert.match(administration, /active && filter === 'all'/)
  assert.match(administration, /adminFiltersFor\(aiAvailable, \{ includeAll: true \}\)/)
  assert.ok(source.includes("'/system/workers'"))
  assert.ok(source.includes("'/system/workers/processing'"))
  assert.ok(source.includes("cache: 'no-store'"))
  assert.ok(source.includes("method: 'POST'"))
  assert.ok(source.includes("method: 'PATCH'"))
  assert.ok(source.includes('trusted: true'))
  assert.ok(source.includes('processingWorkerRevokePath'))
  assert.ok(source.includes('visibilitychange'))
  assert.ok(source.includes('controller.abort()'))
  assert.ok(source.includes('Processing routing'))
  assert.ok(source.includes('Resources &amp; capabilities'))
  assert.ok(source.includes('ETA'))
  assert.equal(source.includes('/api/'), false)
  assert.equal(source.includes('localStorage'), false)
  assert.equal(source.includes('sessionStorage'), false)
  assert.equal(/\?token=/.test(source), false)

  const css = settingsSource('processing-workers.css')
  assert.match(css, /\.settings-processing-workers\s*\{/)
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|button|select|input|dialog|\*)\s*[{:,]/)
  assert.match(css, /var\(--surface\)/)
  assert.match(css, /var\(--ink\)/)
  assert.match(css, /var\(--line\)/)
  assert.match(css, /@media \(max-width: 760px\)/)
})
