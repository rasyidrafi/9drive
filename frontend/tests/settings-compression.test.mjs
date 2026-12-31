import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { afterAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import {
  BUILTIN_COMPRESSION_WORKER_ID,
  compressionAvailabilityLabel,
  compressionListPath,
  compressionSavings,
  compressionStatusLabel,
  compressionStatusLabels,
  compressionStatuses,
  compressionTaskLabel,
  compressionTaskLabels,
  compressionTasks,
  compressionWorkerActionLabels,
  compressionWorkerActions,
  compressionWorkersForTask,
  formatCompressionDate,
  formatCompressionTasks,
  isPolicyDirty,
  mergeCompressionJobs,
  policyDraft,
  validateCompressionWorkerDraft,
  validatePolicyDraft,
} from '../src/modules/settings/compression.ts'

const entry = 'settings-compression-test-entry'
const reviewStub = '\0compression-review-stub'
const bundleDir = fileURLToPath(new URL('.settings-compression-test-bundle', import.meta.url))
rmSync(bundleDir, { recursive: true, force: true })
mkdirSync(bundleDir, { recursive: true })
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }))

const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [
    {
      name: 'compression-review-stub',
      enforce: 'pre',
      resolveId: (id, importer) => id === './compression-review' &&
        importer?.replace(/\\/g, '/').endsWith('/src/modules/settings/compression-history-dialogs.tsx')
        ? reviewStub
        : null,
      load: (id) => id === reviewStub ? `export function CompressionReview() { return null }` : null,
    },
    {
      name: entry,
      resolveId: (id) => id === entry ? `\0${entry}` : null,
      load: (id) => id === `\0${entry}` ? `export * from '@/modules/settings/compression-settings'` : null,
    },
  ],
  build: {
    write: true,
    outDir: bundleDir,
    emptyOutDir: true,
    ssr: true,
    rollupOptions: {
      input: entry,
      external: ['react', 'react-dom', 'react-dom/server', 'react-dom/server.edge'],
    },
    lib: { entry, formats: ['es'], fileName: entry },
  },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const bundleFile = fileURLToPath(new URL(`${output.find((item) => item.type === 'chunk').fileName}`, `file://${bundleDir}/`))
const { CompressionJobsAdmin, CompressionSettings, CompressionWorkersAdmin } = await import(bundleFile)
const { createElement, Fragment } = await import('react')
const { MemoryRouter } = await import('react-router')
const withRouter = (el) => createElement(MemoryRouter, null, el)
const { renderToString } = await import('react-dom/server')

const here = new URL('.', import.meta.url)
const read = (name) => readFileSync(fileURLToPath(new URL(name, here)), 'utf8')
const settingsSource = name => read(`../src/modules/settings/compression-${name}`)
const ownerSource = settingsSource('settings.tsx')
const workerSources = ['admin.tsx', 'list.tsx', 'lifecycle.ts', 'registration.tsx', 'registration-state.ts', 'revoke.tsx']
  .map(name => settingsSource(`workers-${name}`)).join('\n')
const source = [ownerSource, workerSources, ...[
  'settings-overview.ts', 'settings-loading.tsx', 'policy-panel.tsx', 'policy-editor.ts',
  'history-bulk.ts', 'history-dialogs.tsx', 'history-queue.tsx', 'history-section.tsx',
  'jobs-admin.tsx', 'jobs-list.tsx', 'jobs-retry.ts',
].map(settingsSource)].join('\n')
const settingsPage = read('../src/pages/SettingsPage.tsx')
const css = read('../src/modules/settings/compression-settings.css')

test('compression tasks and statuses follow the owner API', () => {
  assert.deepEqual([...compressionTasks], ['image.compress', 'video.compress'])
  assert.deepEqual(Object.keys(compressionTaskLabels), [...compressionTasks])
  assert.deepEqual([...compressionStatuses], [
    'queued', 'waiting', 'leased', 'validating', 'review', 'completed',
    'skipped', 'discarded', 'expired', 'failed',
  ])
  for (const status of compressionStatuses) {
    assert.ok(compressionStatusLabel(status))
    assert.ok(compressionStatusLabels[status])
  }
  assert.equal(compressionStatusLabel('custom'), 'custom')
  assert.equal(compressionStatusLabel('__proto__'), '__proto__')
  assert.match(compressionStatusLabel('waiting'), /waiting for worker/i)
  assert.equal(compressionTaskLabel('image.compress'), 'Image compression')
  assert.equal(compressionTaskLabel('custom.task'), 'custom.task')
  assert.equal(compressionTaskLabel('constructor'), 'constructor')
  assert.equal(formatCompressionTasks(['image.compress', 'video.compress']), 'Image compression, Video compression')
  assert.equal(formatCompressionTasks([]), 'No compression tasks')
  assert.equal(BUILTIN_COMPRESSION_WORKER_ID, 'builtin')
})

test('policy draft validates positive whole MiB thresholds and full policy writes', () => {
  const saved = { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review' }
  assert.deepEqual(policyDraft(saved), { automatic: false, imageMiB: '5', videoMiB: '100', mode: 'review' })
  assert.deepEqual(
    validatePolicyDraft({ automatic: true, imageMiB: ' 12 ', videoMiB: '250', mode: 'replace' }),
    { automatic: true, imageMiB: 12, videoMiB: 250, mode: 'replace' },
  )
  for (const draft of [
    { automatic: true, imageMiB: '', videoMiB: '100', mode: 'review' },
    { automatic: true, imageMiB: '0', videoMiB: '100', mode: 'review' },
    { automatic: true, imageMiB: '-5', videoMiB: '100', mode: 'review' },
    { automatic: true, imageMiB: '5.5', videoMiB: '100', mode: 'review' },
    { automatic: true, imageMiB: '5', videoMiB: '0', mode: 'review' },
    { automatic: true, imageMiB: '5', videoMiB: '100', mode: 'keep' },
    { automatic: true, imageMiB: '999999999999999999999', videoMiB: '100', mode: 'review' },
  ]) {
    assert.equal(typeof validatePolicyDraft(draft), 'string')
  }
  assert.equal(isPolicyDirty(policyDraft(saved), saved), false)
  assert.equal(isPolicyDirty({ ...policyDraft(saved), automatic: true }, saved), true)
  assert.equal(isPolicyDirty({ ...policyDraft(saved), imageMiB: '6' }, saved), true)
  assert.equal(isPolicyDirty({ ...policyDraft(saved), videoMiB: '101' }, saved), true)
  assert.equal(isPolicyDirty({ ...policyDraft(saved), mode: 'replace' }, saved), true)
  assert.equal(isPolicyDirty({ ...policyDraft(saved), imageMiB: '05' }, saved), false)
})

test('cursor pagination paths and merged pages never duplicate jobs', () => {
  assert.equal(compressionListPath(), '/compression')
  assert.equal(compressionListPath({ status: 'review' }), '/compression?status=review')
  assert.equal(
    compressionListPath({ cursor: 'next cursor', status: 'review' }),
    '/compression?cursor=next+cursor&status=review',
  )
  assert.equal(compressionListPath({ cursor: null, status: '' }), '/compression')
  assert.equal(compressionListPath({ page: 1 }), '/compression?page=1')
  assert.equal(compressionListPath({ page: 2, status: 'failed' }), '/compression?status=failed&page=2')
  assert.equal(compressionListPath({ task: 'video.compress' }), '/compression?task=video.compress')
  assert.equal(
    compressionListPath({ page: 2, status: 'failed', task: 'image.compress' }),
    '/compression?status=failed&task=image.compress&page=2',
  )
  const first = { id: 'a' }
  const second = { id: 'b' }
  assert.deepEqual(mergeCompressionJobs([first], [first, second]), [first, second])
  assert.deepEqual(mergeCompressionJobs([first], [second]), [first, second])
})

test('worker enrollment validates task grants and worker lifecycle controls', () => {
  assert.deepEqual(
    validateCompressionWorkerDraft({ name: '  Home encoder  ', tasks: ['video.compress', 'image.compress'] }),
    { name: 'Home encoder', tasks: ['image.compress', 'video.compress'] },
  )
  for (const draft of [
    { name: '   ', tasks: ['image.compress'] },
    { name: 'x'.repeat(81), tasks: ['image.compress'] },
    { name: 'Worker', tasks: [] },
    { name: 'Worker', tasks: ['image.thumbnail'] },
  ]) {
    assert.equal(typeof validateCompressionWorkerDraft(draft), 'string')
  }
  assert.deepEqual(compressionWorkerActions({ id: 'builtin', paused: false }), [])
  assert.deepEqual(compressionWorkerActions({ id: 'builtin', paused: true }), [])
  assert.deepEqual(compressionWorkerActions({ id: 'w1', paused: false }), ['pause', 'revoke'])
  assert.deepEqual(compressionWorkerActions({ id: 'w1', paused: true }), ['resume', 'revoke'])
  assert.equal(compressionWorkerActionLabels.pause, 'Pause')
  assert.equal(compressionWorkerActionLabels.resume, 'Resume')
  assert.equal(compressionWorkerActionLabels.revoke, 'Revoke')
})

test('task availability reflects online external unpaused workers', () => {
  const workers = [
    { id: 'builtin', name: 'Built-in', tasks: ['image.compress'], online: true, paused: false },
    { id: 'external', name: 'External', tasks: ['image.compress', 'video.compress'], online: true, paused: false },
    { id: 'paused', name: 'Paused', tasks: ['video.compress'], online: true, paused: true },
    { id: 'offline', name: 'Offline', tasks: ['video.compress'], online: false, paused: false },
  ]
  assert.equal(compressionWorkersForTask(workers, 'image.compress').length, 1)
  assert.deepEqual(compressionWorkersForTask(workers, 'video.compress').map((worker) => worker.id), ['external'])
  assert.equal(compressionAvailabilityLabel(workers, 'image.compress'), '1 external online')
  assert.equal(compressionAvailabilityLabel(workers, 'video.compress'), '1 external online')
  assert.equal(compressionAvailabilityLabel([workers[0]], 'video.compress'), 'Waiting for worker')
  assert.equal(compressionAvailabilityLabel([workers[0]], 'image.compress'), 'Waiting for worker')
})

test('savings use integer byte math and dates fail safely', () => {
  assert.deepEqual(compressionSavings('1000', '850'), { bytes: 150n, percent: '15%' })
  assert.deepEqual(compressionSavings('2000', '1990'), { bytes: 10n, percent: '0.5%' })
  assert.equal(compressionSavings('1000', null), null)
  assert.equal(compressionSavings('0', '0'), null)
  assert.equal(compressionSavings('bad', '1'), null)
  assert.equal(compressionSavings('1000', 'bad'), null)
  assert.equal(formatCompressionDate(null), '—')
  assert.equal(formatCompressionDate('not-a-date'), '—')
  assert.match(formatCompressionDate('2026-01-02T03:04:05.000Z'), /2026/)
})

test('settings page uses documented /compression endpoints and mounts the review component', () => {
  for (const expected of [
    "apiFetch<CompressionOverview>(compressionListPath(",
    "cache: 'no-store'",
    "'/compression/policy'",
    "method: 'PATCH'",
    "/compression/jobs/${encodeURIComponent(id)}/${action}",
    "/compression/jobs/${encodeURIComponent(job.id)}/retry",
    "'/compression/workers'",
    "/compression/workers/${encodeURIComponent(worker.id)}/${action}",
    "from './compression-review'",
    'CompressionReview',
    'onClose={closeReview}',
    'onChanged={reviewChanged}',
    'Load more',
    'Keep original selected',
    'Replace selected',
    'Replace originals',
    'Save compression settings',
    'Register worker',
    'Select all',
    'permanently deletes originals',
  ]) assert.ok(source.includes(expected), `expected ${expected}`)
  assert.equal(source.includes('/api/compression'), false)
  assert.equal(source.includes('localStorage'), false)
  assert.equal(source.includes('sessionStorage'), false)
  assert.equal(source.includes('/modules/ai'), false)
  assert.equal(/\?token=/.test(source), false)
  assert.match(source, /apiFetch<\{ token: string \}>\('\/compression\/workers', \{[\s\S]*?cache: 'no-store'/)
  for (const field of ['id', 'fileId', 'name', 'mimeType', 'outputMime', 'originalBytes', 'outputBytes', 'expiresAt']) {
    assert.match(source, new RegExp(`${field}: reviewJob\\.${field}`))
  }
})

test('settings navigation exposes Compression to owners and gates worker admin controls', () => {
  assert.match(settingsPage, /\{ id: 'compression', label: 'Processing', icon: Images \}/)
  assert.match(settingsPage, /resolveSettingsSection\(hash/)
  assert.match(settingsPage, /<ProcessingPanel tab="compression"/)
  assert.doesNotMatch(ownerSource, /Register worker|CompressionRegistration/)
  assert.match(ownerSource, /export \{ CompressionWorkersAdmin \} from '\.\/compression-workers-admin'/)
  assert.match(workerSources, /export function CompressionWorkersAdmin[\s\S]*?Register worker/)
  assert.match(workerSources, /compressionWorkerActions\(worker\)/)
  assert.doesNotMatch(ownerSource, /Manage workers|View jobs/)
})

test('CSS is scoped to .settings-compression and uses Folio tokens', () => {
  assert.match(css, /\.settings-compression\s*\{/)
  assert.match(css, /\.compression-owner-history \.settings-compression-history-filters \{ display: flex;[^}]*justify-content: flex-end/)
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|button|select|input|dialog|\*)\s*[{:,]/)
  assert.match(css, /var\(--surface\)/)
  assert.match(css, /var\(--ink\)/)
  assert.match(css, /var\(--line\)/)
  assert.match(css, /@media \(max-width: 760px\)/)
})

test('compression page renders its loading shell without props', () => {
  const html = renderToString(withRouter(createElement(CompressionSettings)))
  assert.match(html, /aria-label="Compression"/)
  assert.match(html, /settings-subtabs/)
  assert.match(html, /Loading compression settings/)
  assert.match(html, /class="storage-stack settings-compression"/)
  const adminHtml = renderToString(withRouter(createElement(CompressionSettings, { isAdmin: true })))
  assert.match(adminHtml, /aria-label="Compression"/)
  const workersHtml = renderToString(withRouter(createElement(CompressionWorkersAdmin)))
  assert.match(workersHtml, /Loading compression workers/)
  assert.match(workersHtml, /Register worker/)
  const jobsHtml = renderToString(withRouter(createElement(CompressionJobsAdmin)))
  assert.match(jobsHtml, /Loading compression jobs/)
})
