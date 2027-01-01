import assert from 'node:assert/strict'
import { mkdirSync, readFileSync, rmSync } from 'node:fs'
import { afterAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'
import {
  MEDIA_CHANGED_EVENT,
  buildAutomationPatch,
  buildRoutingPatch,
  failedMediaJobCount,
  faceThumbnailsPath,
  formatMediaDate,
  formatMediaFormats,
  isAutomationDirty,
  isRoutingDirty,
  jobCountEntries,
  jobStatusLabel,
  mediaJobsPath,
  mediaTaskLabels,
  mediaTasks,
  mediaWorkerActionLabel,
  mediaWorkerActions,
  mediaWorkerStatusLabels,
  routingChoices,
  routingModes,
  validateMediaWorkerDraft,
} from '../src/modules/settings/media.ts'

const entry = 'media-settings-test-entry'
const bundleDir = fileURLToPath(new URL('.media-settings-test-bundle', import.meta.url))
rmSync(bundleDir, { recursive: true, force: true })
mkdirSync(bundleDir, { recursive: true })
afterAll(() => rmSync(bundleDir, { recursive: true, force: true }))

const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)), '@people-extension': fileURLToPath(new URL('../src/people-extension.ts', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId: (id) => id === entry ? `\0${entry}` : null,
    load: (id) => id === `\0${entry}` ? `export * from '@/modules/settings/media-settings'` : null,
  }],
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
const { MediaWorkers, MediaProcessing, MediaJobs } = await import(bundleFile)
const { createElement, Fragment } = await import('react')
const { MemoryRouter } = await import('react-router')
const withRouter = (el) => createElement(MemoryRouter, null, el)
const { renderToString } = await import('react-dom/server')

const here = new URL('.', import.meta.url)
const read = (name) => readFileSync(fileURLToPath(new URL(name, here)), 'utf8')
const source = read('../src/modules/settings/media-settings.tsx')
const css = read('../src/modules/settings/media-settings.css')

test('media tasks cover only image and video thumbnails', () => {
  assert.deepEqual([...mediaTasks], ['image.thumbnail', 'video.thumbnail'])
  assert.deepEqual(Object.keys(mediaTaskLabels), [...mediaTasks])
  assert.equal(MEDIA_CHANGED_EVENT, '9drive:media-changed')
})

test('routing exposes only external mode and explains waiting', () => {
  assert.deepEqual([...routingModes], ['external-only'])
  assert.deepEqual(routingChoices.map((choice) => choice.value), [...routingModes])
  for (const choice of routingChoices) assert.ok(choice.label && choice.description)
  assert.match(routingChoices.find((choice) => choice.value === 'external-only').description, /wait/i)
})

test('worker enrollment validates explicit per-task approval and bounds', () => {
  const valid = { name: '  Home worker  ', tasks: ['video.thumbnail', 'image.thumbnail'], maxConcurrency: '4' }
  assert.deepEqual(validateMediaWorkerDraft(valid), {
    name: 'Home worker', tasks: ['image.thumbnail', 'video.thumbnail'], maxConcurrency: 4,
  })
  for (const draft of [
    { ...valid, name: '   ' },
    { ...valid, name: 'x'.repeat(81) },
    { ...valid, tasks: [] },
    { ...valid, maxConcurrency: '' },
    { ...valid, maxConcurrency: '0' },
    { ...valid, maxConcurrency: '9' },
    { ...valid, maxConcurrency: '2.5' },
  ]) assert.equal(typeof validateMediaWorkerDraft(draft), 'string')
})

test('policy patches include only changed non-backfill fields', () => {
  const saved = { imageEnabled: true, videoEnabled: true, imageRouting: 'prefer-external', videoRouting: 'prefer-external', backfillActive: true }
  assert.deepEqual(buildRoutingPatch({ imageRouting: 'external-only', videoRouting: 'prefer-external' }, saved), { imageRouting: 'external-only' })
  assert.deepEqual(buildRoutingPatch({ imageRouting: 'prefer-external', videoRouting: 'built-in-only' }, saved), { videoRouting: 'built-in-only' })
  assert.deepEqual(buildAutomationPatch({ imageEnabled: false, videoEnabled: true }, saved), { imageEnabled: false })
  assert.deepEqual(buildAutomationPatch({ imageEnabled: true, videoEnabled: false }, saved), { videoEnabled: false })
  assert.deepEqual(buildRoutingPatch({ imageRouting: 'prefer-external', videoRouting: 'prefer-external' }, saved), {})
  assert.equal(JSON.stringify(buildRoutingPatch({ imageRouting: 'any', videoRouting: 'any' }, saved)).includes('backfillActive'), false)
  assert.equal(isRoutingDirty({ imageRouting: 'any', videoRouting: 'any' }, saved), true)
  assert.equal(isRoutingDirty({ imageRouting: 'prefer-external', videoRouting: 'prefer-external' }, saved), false)
  assert.equal(isAutomationDirty({ imageEnabled: true, videoEnabled: true }, saved), false)
  assert.equal(isAutomationDirty({ imageEnabled: true, videoEnabled: false }, saved), true)
})

test('worker lifecycle and job management formatting stay media-specific', () => {
  assert.deepEqual(mediaWorkerActions('active'), ['paused', 'revoked'])
  assert.deepEqual(mediaWorkerActions('paused'), ['active', 'revoked'])
  assert.deepEqual(mediaWorkerActions('revoked'), [])
  assert.equal(mediaWorkerStatusLabels.active, 'Active')
  assert.equal(mediaWorkerActionLabel('paused'), 'Pause')
  assert.equal(mediaWorkerActionLabel('active'), 'Resume')
  assert.equal(mediaWorkerActionLabel('revoked'), 'Revoke')
  assert.equal(jobStatusLabel('queued'), 'Queued')
  assert.equal(jobStatusLabel('custom'), 'custom')
  assert.deepEqual(jobCountEntries({ failed: 2, other: 1, queued: 3 }).map((entry) => entry.status), ['queued', 'failed', 'other'])
  assert.equal(failedMediaJobCount({ counts: { failed: 4 }, jobs: [] }), 4)
  assert.equal(failedMediaJobCount({ counts: { failed: 0 }, jobs: [{ status: 'failed' }] }), 0)
  assert.equal(failedMediaJobCount({ counts: {}, jobs: [{ status: 'failed' }, { status: 'completed' }] }), 1)
  assert.equal(formatMediaFormats(['image/jpeg', 'image/webp']), 'image/jpeg, image/webp')
  assert.equal(formatMediaFormats([]), 'None reported')
  assert.equal(formatMediaDate(null), '—')
  assert.equal(formatMediaDate('not-a-date'), '—')
  assert.match(formatMediaDate('2026-01-02T03:04:05.000Z'), /2026/)
})

test('settings UI uses documented endpoints, typed responses and explicit one-time approval', () => {
  for (const expected of [
    "apiFetch<MediaOverview>('/system/media/overview'",
    "cache: 'no-store'",
    "apiFetch<void>('/system/media/policy', { method: 'PATCH'",
    "apiFetch<void>('/system/media/backfill', { method: 'POST', body: JSON.stringify({}) })",
    "apiFetch<void>('/system/media/retry', { method: 'POST', body: JSON.stringify({ jobId }) })",
    "apiFetch<MediaWorkerRegistration>('/system/media/workers'",
    '`/system/media/workers/${encodeURIComponent(worker.id)}`',
    "method: 'PATCH'",
    'validateMediaWorkerDraft',
    'Approve and register',
    'one-time token',
  ]) assert.ok(source.includes(expected), `expected ${expected}`)
  assert.match(source, /apiFetch<MediaWorkerRegistration>\('\/system\/media\/workers', \{[\s\S]*?cache: 'no-store'/)
  assert.equal(source.includes('/modules/ai'), false)
  assert.equal(source.includes('localStorage'), false)
  assert.equal(source.includes('sessionStorage'), false)
  assert.equal(/token=/.test(source), false)
  assert.equal(source.includes('normalizeMedia'), false)
})

test('MediaWorkers owns thumbnail routing while the parent owns the Workers heading', () => {
  const workers = source.slice(source.indexOf('export function MediaWorkers'), source.indexOf('export function MediaJobs'))
  assert.doesNotMatch(workers, /<h3\b/)
  assert.doesNotMatch(workers, />\s*Media workers\s*</)
  assert.match(workers, /Thumbnail routing/)
  assert.match(workers, /filteredHash\('jobs', 'thumbnails'\)/)
  const jobs = source.slice(source.indexOf('export function MediaJobs'), source.indexOf('export function MediaProcessing'))
  assert.match(jobs, /<SettingsSectionHeader title="Recent jobs" wrap \/>/)
  assert.match(jobs, /Retry failed jobs/)
  assert.match(jobs, /filteredHash\('workers', 'thumbnails'\)/)
  const processing = source.slice(source.indexOf('export function MediaProcessing'))
  assert.doesNotMatch(processing, /<h3 id="media-processing-title">Media processing<\/h3>/)
  assert.doesNotMatch(processing, /filteredHash\('(workers|jobs)', 'thumbnails'\)/)
})

test('CSS is scoped to .settings-media and uses Folio tokens', () => {
  assert.match(css, /\.settings-media\s*\{/)
  assert.doesNotMatch(css, /(^|\n)\s*(body|html|button|select|input|dialog|\*)\s*[{:,]/)
  assert.match(css, /var\(--surface\)/)
  assert.match(css, /var\(--ink\)/)
  assert.match(css, /var\(--line\)/)
  assert.match(css, /@media \(max-width: 760px\)/)
})

test('history paths carry page, status and task filters', () => {
  assert.equal(mediaJobsPath(), '/system/media/jobs?page=1')
  assert.equal(mediaJobsPath({ page: 2, status: 'failed' }), '/system/media/jobs?status=failed&page=2')
  assert.equal(mediaJobsPath({ page: 3, task: 'video.thumbnail' }), '/system/media/jobs?task=video.thumbnail&page=3')
  assert.equal(mediaJobsPath({ status: '', task: '' }), '/system/media/jobs?page=1')
  assert.equal(faceThumbnailsPath(), '/system/media/face-thumbnails?page=1')
  assert.equal(faceThumbnailsPath({ page: 3 }), '/system/media/face-thumbnails?page=3')
})

test('thumbnails subtabs render History with type and status filters, pager and face section', () => {
  const html = renderToString(createElement(MemoryRouter, { initialEntries: ['/settings#processing-history'] }, createElement(MediaProcessing)))
  assert.match(html, /<nav aria-label="Thumbnails" class="settings-subtabs">/)
  assert.match(html, /href="\/settings#processing"/)
  assert.match(html, /href="\/settings#processing-history"/)
  assert.match(html, /aria-current="page"[^>]*>History/)
  assert.match(html, /Thumbnail history/)
  assert.match(html, /All types/)
  assert.match(html, /All statuses/)
  assert.match(html, /aria-label="Thumbnail history pages" aria-busy="true"/)
  assert.match(html, /class="sr-only">Loading thumbnail history…<\/span>/)
  assert.doesNotMatch(html, /Loading page \d/)
  assert.match(html, /Face thumbnails/)
  assert.doesNotMatch(html, /Loading face thumbnails/)
  assert.match(html, /Thumbnail history view/)
})

test('thumbnail history hides job counts while retaining failed-job retry counts', () => {
  const history = readFileSync(new URL('../src/modules/settings/media-settings-history.tsx', import.meta.url), 'utf8')
  assert.doesNotMatch(history, /SettingsJobCounts|HistoryCounts/)
  assert.match(history, /data\?\.counts\.failed/)
})

test('all three media panels render without props; Workers adds no second top-level heading', () => {
  const workersHtml = renderToString(withRouter(createElement(MediaWorkers)))
  const processingHtml = renderToString(withRouter(createElement(MediaProcessing)))
  const jobsHtml = renderToString(withRouter(createElement(MediaJobs)))
  assert.match(workersHtml, /Loading media workers/)
  assert.doesNotMatch(workersHtml, /<h3\b/)
  assert.match(processingHtml, /Automatic thumbnail generation/)
  assert.equal((source.match(/role="switch" className="policy-switch"/g) ?? []).length, 2)
  assert.match(processingHtml, /Automatic thumbnail generation/)
  assert.doesNotMatch(processingHtml, /<h3[^>]*>Media processing<\/h3>/)
  assert.match(jobsHtml, /Recent jobs/)
  assert.match(jobsHtml, /Refresh/)
})
