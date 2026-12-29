import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

let vite
let CompressionJobDetails, CompressionJobRow
let model

beforeAll(async () => {
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  model = await vite.ssrLoadModule('/src/modules/settings/compression-job-model.ts')
  ;({ CompressionJobDetails, CompressionJobRow } = await vite.ssrLoadModule('/src/modules/settings/compression-job-presentation.tsx'))
})

afterAll(() => vite?.close())

const job = {
  id: 'job-1',
  fileId: 'file-1',
  name: 'Holiday clip.mp4',
  task: 'video.compress',
  status: 'review',
  mimeType: 'video/mp4',
  outputMime: 'video/webm',
  originalBytes: '1000',
  outputBytes: '500',
  expiresAt: '2026-01-08T12:00:00.000Z',
  errorCode: null,
  createdAt: '2025-01-01T00:00:00.000Z',
}

function renderJob(overrides = {}) {
  return renderToStaticMarkup(createElement(CompressionJobDetails, { job: { ...job, ...overrides } }))
}

test('skipped jobs explain stable normalization details and preserve legacy fallback', () => {
  for (const [code, text] of [
    ['INVALID_CONTAINER', 'container is invalid'],
    ['RECOVERY_FAILED', 'could not be recovered'],
    ['DECODE_FAILED', 'could not be decoded'],
    ['RESOURCE_LIMIT_EXCEEDED', 'resource limit'],
    ['INSUFFICIENT_DISK_SPACE', 'enough disk space'],
    ['NORMALIZATION_FAILED', 'decoded or converted safely'],
    ['INPUT_SIZE', '10 GiB video limit'],
    ['UNKNOWN_LEGACY_CODE', 'could not safely compress'],
  ]) {
    assert.ok(renderJob({ status: 'skipped', errorCode: code }).includes(text), code)
  }
})

test('exhausted recovery is presented as failed for terminal jobs without mislabeling active retries', () => {
  for (const status of ['skipped', 'failed']) {
    const html = renderToStaticMarkup(createElement(CompressionJobRow, { job: { ...job, status, errorCode: 'RECOVERY_EXHAUSTED' } }))
    assert.match(html, /Recovery failed/)
    assert.match(html, /Automatic recovery could not verify a usable image or video/)
    assert.match(html, /The original is unchanged/)
    assert.doesNotMatch(html, />Skipped</)
  }
  const active = renderToStaticMarkup(createElement(CompressionJobRow, { job: { ...job, status: 'leased', errorCode: 'RECOVERY_EXHAUSTED' } }))
  assert.doesNotMatch(active, /Recovery failed/)
  const skipped = renderToStaticMarkup(createElement(CompressionJobRow, { job: { ...job, status: 'skipped', errorCode: 'INPUT_SIZE' } }))
  assert.match(skipped, />Skipped</)
})

test('job details show API timestamps and compute elapsed processing only from processing timestamps', () => {
  const html = renderJob({
    queuedAt: '2026-01-02T09:59:00.000Z',
    startedAt: '2026-01-02T10:00:00.000Z',
    processingFinishedAt: '2026-01-02T10:01:30.000Z',
    completedAt: '2026-01-02T10:05:00.000Z',
  })
  for (const iso of [
    '2026-01-02T09:59:00.000Z',
    '2026-01-02T10:00:00.000Z',
    '2026-01-02T10:01:30.000Z',
    '2026-01-02T10:05:00.000Z',
  ]) {
    assert.ok(html.includes(`dateTime="${iso}"`), `expected timestamp ${iso}`)
  }
  assert.match(html, /<dt>Queued<\/dt>/)
  assert.match(html, /<dt>Started<\/dt>/)
  assert.match(html, /<dt>Processing finished<\/dt>/)
  assert.match(html, /<dt>Completed<\/dt>/)
  assert.match(html, /<dt>Elapsed<\/dt><dd>1m 30s<\/dd>/)
})

test('elapsed processing uses explicit now only for active jobs and never falls back to createdAt', () => {
  const now = Date.parse('2026-01-02T10:02:05.000Z')
  assert.equal(model.compressionJobElapsedSeconds({
    status: 'leased',
    startedAt: '2026-01-02T10:00:00.000Z',
    processingFinishedAt: null,
  }, now), 125)
  assert.equal(model.compressionJobElapsedSeconds({
    status: 'completed',
    startedAt: '2026-01-02T10:00:00.000Z',
    processingFinishedAt: null,
  }, now), null)
  assert.equal(model.compressionJobElapsedSeconds({
    status: 'leased',
    startedAt: null,
    processingFinishedAt: null,
  }, now), null)
  assert.equal(model.compressionJobElapsedSeconds({
    status: 'completed',
    startedAt: '2026-01-02T10:00:00.000Z',
    processingFinishedAt: '2026-01-02T09:59:00.000Z',
  }, now), null)
  const legacy = renderJob({ status: 'completed', completedAt: '2026-01-02T10:05:00.000Z' })
  assert.doesNotMatch(legacy, /<dt>Elapsed<\/dt>/)
  assert.match(legacy, /<dt>Started<\/dt><dd>—<\/dd>/)
  assert.match(legacy, /<dt>Queued<\/dt><dd>—<\/dd>/)
})

test('progress and ETA render only from valid API fields', () => {
  const active = renderJob({
    status: 'leased',
    progressPercent: 42,
    etaSeconds: 90,
  })
  assert.match(active, /role="progressbar"/)
  assert.match(active, /aria-label="Compression progress"/)
  assert.match(active, /aria-valuemin="0"/)
  assert.match(active, /aria-valuemax="100"/)
  assert.match(active, /aria-valuenow="42"/)
  assert.match(active, /aria-valuetext="42%"/)
  assert.match(active, /width:42%/)
  assert.match(active, /ETA ~1m 30s left/)

  const zero = renderJob({ progressPercent: 0 })
  assert.match(zero, /aria-valuenow="0"/)
  assert.match(zero, /aria-valuetext="0%"/)
  assert.doesNotMatch(zero, /ETA/)

  const progressOnly = renderJob({ progressPercent: 40 })
  assert.match(progressOnly, /role="progressbar"/)
  assert.doesNotMatch(progressOnly, /ETA|Remaining/)

  const etaOnly = renderJob({ progressPercent: null, etaSeconds: 39 })
  assert.doesNotMatch(etaOnly, /role="progressbar"/)
  assert.match(etaOnly, /ETA ~39s left/)

  for (const invalid of [
    { progressPercent: -1 },
    { progressPercent: 101 },
    { progressPercent: Number.NaN },
    { progressPercent: null, etaSeconds: -1 },
    { progressPercent: null, etaSeconds: Number.NaN },
  ]) {
    const html = renderJob(invalid)
    assert.doesNotMatch(html, /role="progressbar"/)
    assert.doesNotMatch(html, /ETA|Remaining/)
  }
  assert.equal(model.compressionJobProgressSummary({ progressPercent: 42, etaSeconds: 39 }), '42% · ETA ~39s left')
  assert.equal(model.compressionJobProgressSummary({ progressPercent: null, etaSeconds: null }), '')
})

test('live elapsed time ticks only while leased and cleans up its timer', async () => {
  const { JSDOM } = await import('jsdom')
  const { CompressionJobDetails, COMPRESSION_ELAPSED_TICK_MS } = await vite.ssrLoadModule('/src/modules/settings/compression-job-presentation.tsx')
  const dom = new JSDOM('<!doctype html><html><body><div id="root"></div></body></html>', { url: 'https://9drive.test/' })
  const previous = { window: globalThis.window, document: globalThis.document, HTMLElement: globalThis.HTMLElement, IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT }
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    HTMLElement: dom.window.HTMLElement,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  const { act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const container = dom.window.document.getElementById('root')
  const root = createRoot(container)
  const startedAt = '2026-01-02T10:00:00.000Z'
  const now = Date.parse(startedAt) + COMPRESSION_ELAPSED_TICK_MS
  const originalNow = Date.now
  Date.now = () => now
  try {
    await act(async () => root.render(createElement(CompressionJobDetails, {
      job: { ...job, status: 'leased', startedAt, processingFinishedAt: null },
    })))
    assert.match(container.textContent, /Elapsed1s/)
    Date.now = () => now + COMPRESSION_ELAPSED_TICK_MS
    await act(async () => { await new Promise(resolve => dom.window.setTimeout(resolve, COMPRESSION_ELAPSED_TICK_MS + 20)) })
    assert.match(container.textContent, /Elapsed2s/)
    await act(async () => root.render(createElement(CompressionJobDetails, {
      job: { ...job, status: 'completed', startedAt, processingFinishedAt: '2026-01-02T10:00:03.000Z' },
    })))
    assert.match(container.textContent, /Elapsed3s/)
  } finally {
    await act(async () => root.unmount())
    Date.now = originalNow
    Object.assign(globalThis, previous)
    dom.window.close()
  }
})

test('compression stage and transfer details distinguish stage ETA from job completion', () => {
  const transfer = renderJob({ status: 'leased', stage: 'download', originalBytes: '1024', transferredBytes: '512',
    bytesPerSecond: 128, progressPercent: 50, etaSeconds: 4 })
  assert.match(transfer, /Downloading original/)
  assert.match(transfer, /512 B of 1\.00 KB · 128 B\/s/)
  assert.match(transfer, /Stage ETA ~4s left/)
  const remux = renderJob({ status: 'leased', stage: 'remuxing', originalBytes: '1024', outputBytes: null,
    transferredBytes: '512', bytesPerSecond: 128, progressPercent: 50, etaSeconds: 4 })
  assert.match(remux, /Remuxing/)
  assert.match(remux, /512 B of 1\.00 KB · 128 B\/s/)
  assert.match(remux, /Stage ETA ~4s left/)
  const hashing = renderJob({ status: 'leased', stage: 'hashing' })
  assert.match(hashing, /Checking output/)
  assert.doesNotMatch(hashing, /progressbar|ETA/)
})
