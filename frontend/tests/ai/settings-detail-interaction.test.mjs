import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, MemoryRouter, AdminExtension, SettingsAdministration
let root, container, calls, policy
let restoreThumbnailSession
const tasks = ['image.classification', 'image.embedding', 'image.object_detection', 'image.ocr', 'image.caption', 'face.analysis']
const modelNames = ['Classifier', 'Embedding', 'Detector', 'OCR', 'Captioner', 'Face model']
const faceModel = { modelId: 'nine-drive/yunet-edgeface-s-gamma', modelRevision: 'yunet23mar-edgeface-s-gamma-v2' }
const profile = (id, task, fields) => ({ id, task, label: id, dimension: 512, approved: true, disposition: 'available',
  peoplePolicy: task === 'face.analysis' ? 'matcher-a' : null, video: task === 'face.analysis', scopeEpoch: 4,
  retainIndex: true, queued: 0, results: 5, clusters: 2, indexed: 3, ...fields })
const catalog = [profile('embedding-a', 'image.embedding', { modelId: 'model/1', modelRevision: 'v1' }),
  profile('embedding-b', 'image.embedding', { modelId: 'model/1', modelRevision: 'v2' }), profile('face-a', 'face.analysis', faceModel)]

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document, HTMLElement: dom.window.HTMLElement,
    localStorage: dom.window.localStorage, IS_REACT_ACT_ENVIRONMENT: true })
  dom.window.HTMLDialogElement.prototype.showModal = function () { this.setAttribute('open', '') }
  dom.window.HTMLDialogElement.prototype.close = function () { this.removeAttribute('open') }
  globalThis.IntersectionObserver = class { observe() {} unobserve() {} disconnect() {} }
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ MemoryRouter } = await import('react-router'))
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: [{ find: '@admin-extension', replacement: fileURLToPath(new URL('../../src/modules/ai/settings-machine-learning.tsx', import.meta.url)) }, { find: '@people-extension', replacement: fileURLToPath(new URL('../../src/people-extension.ts', import.meta.url)) }, { find: '@', replacement: fileURLToPath(new URL('../../src', import.meta.url)) }] },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ AdminExtension } = await vite.ssrLoadModule('/src/modules/ai/settings-machine-learning.tsx'))
  ;({ SettingsAdministration } = await vite.ssrLoadModule('/src/modules/settings/administration.tsx'))
})
afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined; container?.remove()
  restoreThumbnailSession?.()
  restoreThumbnailSession = undefined
})
afterAll(async () => { await vite?.close(); dom?.window.close() })

test('AI results reserve a row per visible section and announce loading without visible text', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const panel = document.createElement('div')
  panel.innerHTML = renderToStaticMarkup(createElement(FileImageTasks, { fileId: 'pending' }))
  const announcement = panel.querySelector('[role="status"] .sr-only')
  assert.equal(announcement?.textContent, 'Loading AI results…')
  announcement.remove()
  assert.equal(panel.textContent.trim(), '')
  assert.equal(panel.querySelectorAll('.skeleton > [aria-hidden="true"] > div').length, tasks.length)
})

async function render(panel, jobs = [], options = {}) {
  calls = []
  const local = tasks.map((task, i) => ({ task, modelName: modelNames[i], ...(task === 'face.analysis' ? faceModel : { modelId: `model/${i}`, modelRevision: 'v1' }), enabled: true, online: true, workerId: `worker-${i}` }))
  policy = { policyVersion: 8, consent: true, faceConsent: false, videoFaceEnabled: false, videoFaceConsent: false,
    tasks: local.map((worker, i) => ({ task: worker.task, enabled: i !== 5,
      ...(i === 1 ? { profileId: 'embedding-a' } : i === 5 ? { profileId: null } : {}) })) }
  options.preparePolicy?.(policy)
  globalThis.fetch = async (input, request = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    const path = url.pathname + url.search
    const body = request.body ? JSON.parse(request.body) : undefined
    calls.push({ path, method: request.method || 'GET', body })
    if (options.beforeRead && !request.method && url.pathname.startsWith('/system/ai/')) await options.beforeRead()
    const indexResponse = options.indexFetch?.(url.pathname, request.method || 'GET', body)
    if (indexResponse) return indexResponse
    if (url.pathname.endsWith('/system/ai/routing') && options.routing) return Response.json({ routing: request.method === 'PATCH' ? body.routing : options.routing })
    if (url.pathname.endsWith('/system/ai/workers')) return Response.json({ workers: url.searchParams.has('external') ? (options.externalWorkers || []) : (options.workers || []) })
    if (url.pathname.endsWith('/system/ai/policy')) {
      if (request.method === 'PUT') {
        if (options.beforePolicySave) await options.beforePolicySave()
        policy = { ...policy, ...body, policyVersion: body.policyVersion + 1, videoFaceEnabled: policy.videoFaceEnabled }
      }
      return Response.json(policy)
    }
    if (url.pathname.endsWith('/system/ai/profiles')) return Response.json({ profiles: options.profiles ?? catalog })
    if (url.pathname.includes('/system/ai/profiles/') && url.pathname.endsWith('/status') && options.profileStatus) return options.profileStatus(url.pathname, request.signal)
    if (url.pathname.endsWith('/erase-preview')) return Response.json({ token: 'synthetic-erase', results: 5, clusters: 2, queued: 1, leased: 2 })
    if (url.pathname.endsWith('/erase') || url.pathname.includes('/system/ai/profiles/')) return Response.json({})
    if (path === '/gallery?kind=video&limit=20') return Response.json({ files: [{ id: 'v1', name: 'clip.mp4', galleryAt: '2026-01-01T00:00:00Z' }] })
    if (url.pathname.endsWith('/system/ai/jobs')) return Response.json(request.method === 'POST' ? { queued: 1 } : { jobs, counts: {} })
    if (options.disableIndex && (url.pathname.endsWith('/system/ai/vector/status') || url.pathname.endsWith('/system/ai/people/status'))) return new Response('{}', { status: 404 })
    if (url.pathname.endsWith('/system/ai/vector/status')) return Response.json(options.vectorStatus ?? { healthy: true, indexed: 10, pending: 1, failed: 0, points: 10, lastSyncAt: null, policy: { image: false, face: false } })
    if (url.pathname.endsWith('/system/ai/people/status')) return Response.json({ enabled: false, indexing: true, revision: 1, pending: 0, pendingIndex: 0, failed: 0, processed: 4, review: 0, lastSyncAt: null, workerAvailable: true, healthy: true, canUndo: false, undoConflict: null, history: [], mergeQuestions: [] })
    if (url.pathname.endsWith('/system/ai/backfill') && options.backfill) return options.backfill(body)
    if (url.pathname.endsWith('/system/ai/jobs/face-job/reprocess')) return Response.json({ queued: 1 })
    return new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [options.path || '/settings'] }, createElement(AdminExtension, { panel }))))
  await act(async () => {})
}
const button = text => [...container.querySelectorAll('button')].find(node => node.textContent.trim() === text)
const detectionHeader = () => [...container.querySelectorAll('button[aria-expanded]')]
  .find(node => node.textContent.startsWith('Face & object detection'))
async function choose(select, value) {
  await act(async () => { select.value = value; select.dispatchEvent(new window.Event('change', { bubbles: true })) })
}

const embeddingPicker = row => row.querySelector('.ai-embedding-profile-trigger')
const profileNote = row => row.querySelector('.ai-profile-picker-note')
const embeddingOptions = trigger => document.getElementById(trigger.getAttribute('aria-controls'))
const embeddingOption = (trigger, label) => [...embeddingOptions(trigger).querySelectorAll('button')]
  .find(option => option.textContent.startsWith(label))
async function chooseEmbedding(row, label) {
  const trigger = embeddingPicker(row)
  if (embeddingOptions(trigger).hidden) await act(async () => trigger.click())
  await act(async () => embeddingOption(trigger, label).click())
}

test('worker registration prefills the pinned face pipeline without opting the owner in', async () => {
  const { RegisterWorker } = await vite.ssrLoadModule('/src/modules/ai/settings-ml-register.tsx')
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(RegisterWorker, { profiles: catalog, onClose() {}, onRegistered() {}, onUnconfirmed() {} })))
  const select = container.querySelector('form select')
  await choose(select, 'face.analysis')
  const profileField = () => container.querySelectorAll('form select')[1]
  assert.equal(profileField().value, 'face-a')
  assert.equal(container.querySelector('input[type="checkbox"]').checked, false)
  assert.equal(container.querySelector('button[type="submit"]').disabled, true)
  await choose(select, 'image.embedding')
  assert.deepEqual([...profileField().options].map(option => option.value), ['', 'embedding-a', 'embedding-b'])
})

test('pagehide scrubs a revealed worker token before the dialog close commits', async () => {
  const { RegisterWorker } = await vite.ssrLoadModule('/src/modules/ai/settings-ml-register.tsx')
  const token = 'mock-enrollment-token'
  globalThis.fetch = async () => Response.json({
    enrollmentToken: token, worker: { enrollmentExpiresAt: new Date(Date.now() + 60_000).toISOString() },
  })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  function onClose() { root.render(null) }
  await act(async () => root.render(createElement(RegisterWorker, { profiles: catalog, onClose, onRegistered() {}, onUnconfirmed() {} })))
  const form = container.querySelector('form')
  const name = form.querySelector('input')
  await act(async () => {
    Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set.call(name, 'Test worker')
    name.dispatchEvent(new window.Event('input', { bubbles: true }))
  })
  await choose(form.querySelector('select'), 'image.ocr')
  await act(async () => form.dispatchEvent(new window.Event('submit', { bubbles: true, cancelable: true })))
  await act(async () => button('Reveal token').click())
  const input = container.querySelector('input[readonly]')
  assert.equal(input.value, token)
  await act(async () => {
    window.dispatchEvent(new window.Event('pagehide'))
    assert.equal(input.value, '')
    assert.equal(input.defaultValue, '')
  })
  assert.doesNotMatch(container.innerHTML, /mock-enrollment-token/)
  assert.ok(container.querySelector('dialog') === null)
})

test('AI worker settings use external workers without built-in endpoints', async () => {
  await render('workers-ai')
  assert.ok(container.querySelector('#builtin-workers-title') === null)
  assert.doesNotMatch(container.textContent, /Built-in workers|Cloud models & schedule/)
  assert.ok(calls.every(call => !call.path.includes('/builtins')))
  assert.match(container.textContent, /External AI workers/)
})

test('AI routing offers only external routes and saves a selected registered worker', async () => {
  const routing = Object.fromEntries(tasks.map(task => [task, { mode: 'external-only' }]))
  const external = { id: 'ocr-box', name: 'OCR worker', status: 'active', online: true, lastSeenAt: null, enrollmentExpiresAt: null, maxConcurrency: 1, grants: [{ task: 'image.ocr' }] }
  await render('workers-ai', [], { routing, externalWorkers: [external] })
  const mode = container.querySelector('#ai-image-ocr-routing')
  assert.ok(mode)
  assert.deepEqual([...mode.options].map(option => option.value), ['external-only', 'specific'])
  await choose(mode, 'specific')
  await choose(container.querySelector('#ai-image-ocr-worker'), 'ocr-box')
  await act(async () => button('Save routing').click())
  const patch = calls.find(call => call.path === '/system/ai/routing' && call.method === 'PATCH')
  assert.deepEqual(patch.body.routing['image.ocr'], { mode: 'specific', workerId: 'ocr-box' })
  assert.ok(calls.every(call => !call.path.includes('/builtins')))
})

test('video retries require deployment, a face task and explicit biometric authorization', async () => {
  const job = { id: 'video-job', resultId: null, isVideo: true, fileId: 'video', task: 'face.analysis', status: 'failed', attempt: 1,
    modelId: 'model/5', modelRevision: 'v1', updatedAt: '2026-01-01T00:00:00Z' }
  await render('jobs-ai', [job, { ...job, id: 'invalid', task: 'image.caption' }], { preparePolicy: value => { value.videoFaceEnabled = true } })
  assert.equal([...container.querySelectorAll('button')].filter(node => node.textContent === 'Retry job').length, 1)
  await act(async () => button('Retry job').click())
  const dialog = container.querySelector('dialog')
  assert.match(dialog.textContent, /sampled video frames/)
  const retry = [...dialog.querySelectorAll('button')].find(node => node.textContent === 'Retry job')
  assert.equal(retry.disabled, true)
  await act(async () => dialog.querySelector('input').click())
  await act(async () => retry.click())
  assert.deepEqual(calls.find(call => call.path.endsWith('/video-job/retry')).body, { faceConsent: true, videoFaceConsent: true })
})

test('AI job diagnostics and face reprocessing preserve both explicit consents', async () => {
  await render('jobs-ai', [{ id: 'face-job', fileId: 'file-1', task: 'face.analysis', status: 'completed', attempt: 1,
    modelId: 'model/5', modelRevision: 'v1', profileId: 'face-a', resultId: 'published-face', taxonomyVersion: 0, errorCode: null, updatedAt: '2026-01-01T00:00:00Z', published: null, delay: null }])
  const row = container.querySelector('.settings-job-row details')
  assert.ok(row && !row.open)
  assert.match(row.querySelector('summary').textContent, /Image.*Face analysis.*Completed/)
  assert.match(row.querySelector('.settings-job-details').textContent, /Image ID file-1.*Model model\/5.*Revision v1.*Attempts: 1/)
  row.open = true
  await act(async () => button('Reprocess job').click())
  const dialog = container.querySelector('dialog')
  assert.ok(dialog)
  const confirm = [...dialog.querySelectorAll('button')].find(item => item.textContent.trim() === 'Reprocess job')
  assert.equal(confirm.disabled, true)
  const [general, replace, face] = dialog.querySelectorAll('input[type="checkbox"]')
  await act(async () => general.click())
  assert.equal(confirm.disabled, true)
  await act(async () => face.click())
  assert.equal(confirm.disabled, true)
  await act(async () => replace.click())
  assert.equal(confirm.disabled, false)
  await act(async () => confirm.click())
  assert.deepEqual(calls.find(call => call.path === '/system/ai/jobs/face-job/reprocess')?.body, { consent: true, faceConsent: true, expectedResultId: 'published-face', confirmReplace: true })
})

test('AI feature rows disclose model and worker details independently of switches', async () => {
  const worker = { id: 'worker-0', name: 'External classifier', status: 'active', online: true,
    grants: [{ task: 'image.classification', modelId: 'model/0', modelRevision: 'v1' }] }
  await render('processing-ai', [], { workers: [worker,
    { ...worker, id: 'paused', status: 'paused', name: 'Paused worker', online: true },
    { ...worker, id: 'external', name: 'External detector', online: false, grants: [{ task: 'image.object_detection' }] },
  ] })
  const grid = container.querySelector('.ai-policy-grid')
  assert.doesNotMatch(container.textContent, /Task details & worker availability/)
  const [classification, detection, ocr] = grid.querySelectorAll('button[aria-expanded]')
  const toggle = grid.querySelector('input[role=switch]')
  const details = document.getElementById(classification.getAttribute('aria-controls'))
  assert.match(classification.textContent, /Label images by category/)
  assert.match(classification.textContent, /1 online/)
  assert.match(detection.textContent, /0 reported models.*1 worker.*0 online/)
  assert.match(ocr.textContent, /0 workers/)
  assert.ok(details.hidden)
  await act(async () => classification.click())
  assert.ok(!details.hidden && toggle.checked)
  assert.match(details.textContent, /model\/0/)
  assert.match(details.textContent, /2 workers/)
  assert.match(details.textContent, /External classifier.*Online/)
  assert.match(details.textContent, /Paused/)
  assert.doesNotMatch(details.textContent, /External detector/)
  assert.equal(button('Save automatic processing').disabled, true)
  await act(async () => toggle.click())
  assert.ok(!details.hidden && !toggle.checked)
  assert.match(details.textContent, /Automatic processing is off/)
  await act(async () => detection.click())
  assert.ok(!details.hidden && !toggle.checked)
  assert.equal(detection.getAttribute('aria-expanded'), 'true')
  assert.match(document.getElementById(detection.getAttribute('aria-controls')).textContent, /External detector.*Offline/)
  await act(async () => detection.click())
  assert.equal(detection.getAttribute('aria-expanded'), 'false')
  assert.equal(classification.getAttribute('aria-expanded'), 'true')
  assert.ok(!details.hidden)
})

test('enabled AI features warn below the title only when no worker is registered', async () => {
  await render('processing-ai', [], { workers: [] })
  const rows = container.querySelectorAll('.ai-policy-grid .ai-feature-row')
  assert.equal(rows.length, 4)
  for (const row of rows) {
    const warning = () => row.querySelector('.storage-meta .text-danger')
    assert.match(warning().textContent, /No worker registered/)
    await act(async () => row.querySelector('[role="switch"]').click())
    assert.ok(warning() === null)
    await act(async () => row.querySelector('[role="switch"]').click())
    assert.ok(warning())
  }
})

test('all four model-agnostic features group workers by exact model and revision in a scroll region', async () => {
  const openTasks = tasks.filter(task => task !== 'image.embedding' && task !== 'face.analysis')
  const grant = (task, modelRevision) => ({ task, modelId: 'example/model', modelRevision })
  const primary = openTasks.map(task => grant(task, 'v1'))
  const workers = [
    { id: 'primary', name: 'Multi-model worker', status: 'active', online: true, grants: [...primary, ...openTasks.map(task => grant(task, 'v2'))] },
    { id: 'secondary', name: 'Same-model worker', status: 'paused', online: false, grants: primary },
    { id: 'unreported', name: 'Unreported worker', status: 'active', online: true, grants: openTasks.map(task => ({ task, modelId: '', modelRevision: '' })) },
  ]
  await render('processing-ai', [], { workers })
  for (const task of openTasks) {
    const details = document.getElementById(`ml-workers-${task}`)
    const header = container.querySelector(`button[aria-controls="${details.id}"]`)
    assert.match(header.textContent, /2 models.*3 workers.*2 online/)
    await act(async () => header.click())
    const region = details.querySelector('[role="region"]')
    assert.ok(region.classList.contains('ai-feature-model-scroll'))
    assert.equal(region.tabIndex, 0)
    const groups = [...region.querySelector('.ai-feature-model-grid').children]
    assert.equal(groups.length, 3)
    assert.match(groups[0].textContent, /example\/model.*2 workers.*v1.*Same-model worker.*Paused/)
    assert.match(groups[1].textContent, /example\/model.*1 worker.*v2/)
    assert.match(groups[2].textContent, /Model not reported.*Unreported worker/)
  }
})

for (const videoEnabled of [false, true]) test(`automatic face analysis uses the switch without a separate consent checkbox (video enabled: ${videoEnabled})`, async () => {
  await render('processing-ai', [], { preparePolicy: value => { value.videoFaceEnabled = videoEnabled } })
  const grid = container.querySelector('.ai-policy-grid')
  assert.equal(grid.children.length, 4)
  assert.equal(grid.querySelectorAll('select').length, 0)
  assert.equal(grid.querySelectorAll('button[aria-expanded=false]').length, 4)
  assert.match(grid.textContent, /Image classification/)
  assert.match(grid.textContent, /Object detection/)
  const embed = container.querySelector('input[role="switch"][aria-label="Image embedding"]')
  const face = container.querySelector('input[role="switch"][aria-label="Face analysis"]')
  const embedRow = embed.closest('li'), faceRow = face.closest('li')
  const embedToggle = embedRow.querySelector('button[aria-expanded]')
  assert.match(embedToggle.textContent, /Image embedding/)
  assert.equal(face.checked, false)
  assert.ok(face.closest('[hidden]') && embed.closest('[hidden]'))
  assert.match(faceRow.querySelector('button[aria-expanded]').textContent, /Off/)
  assert.match(embedToggle.textContent, /On/)
  assert.equal(button('Save automatic processing').disabled, true)
  await act(async () => embedToggle.click())
  assert.match(embeddingPicker(embedRow).textContent, /embedding-a/)
  await act(async () => faceRow.querySelector('button[aria-expanded]').click())
  assert.ok(face.closest('[hidden]') === null)
  await act(async () => face.click())
  assert.match(faceRow.querySelector('button[aria-expanded]').textContent, /On/)
  assert.ok(faceRow.querySelector('select, input[maxlength="96"]') === null)
  const faceModelCard = faceRow.querySelector('[role="region"][aria-label="Face analysis models and workers"]')
  assert.ok(faceModelCard)
  const modelDetails = faceModelCard.querySelector('p[title]')
  assert.equal(modelDetails.title, `${faceModel.modelId} · ${faceModel.modelRevision} · 512 dimensions`)
  assert.equal(modelDetails.querySelector('.truncate').textContent, `${faceModel.modelId} · ${faceModel.modelRevision}`)
  assert.equal(modelDetails.querySelector('.shrink-0').textContent.trim(), '· 512 dimensions')
  assert.equal(faceRow.querySelectorAll('input[type="checkbox"]').length, 1)
  assert.equal(faceRow.textContent.includes('sampled video frames'), videoEnabled)
  await act(async () => button('Save automatic processing').click())
  const save = calls.find(call => call.path === '/system/ai/policy' && call.method === 'PUT')
  assert.equal('faceConsent' in save.body, false)
  assert.equal('videoFaceConsent' in save.body, false)
  assert.equal('videoFaceEnabled' in save.body, false)
  assert.equal(save.body.policyVersion, 8)
  assert.deepEqual(save.body.tasks.find(row => row.task === 'face.analysis'), { task: 'face.analysis', enabled: true, profileId: 'face-a' })
  assert.ok(button('Generate missing'))
  assert.equal(button('Queue one file'), undefined)
})

test('face profile dropdown distinguishes an external profile from an analysis-only profile without workers', async () => {
  const alternative = profile('SFace', 'face.analysis', { modelId: 'opencv-zoo/yunet-sface', modelRevision: 'v1' })
  await render('processing-ai', [], {
    profiles: [...catalog, { ...alternative, peoplePolicy: null, video: false }],
    workers: [{ id: 'worker-5', name: 'Local face', status: 'active', online: true, grants: [{ task: 'face.analysis', ...faceModel }] }],
  })
  const faceSwitch = container.querySelector('input[role="switch"][aria-label="Face analysis"]')
  const row = faceSwitch.closest('li')
  await act(async () => row.querySelector('button[aria-expanded]').click())
  assert.match(profileNote(row).textContent, /Applies to new uploads\. Existing albums and results stay available\. Earlier uploads keep their original profile\./)
  await act(async () => faceSwitch.click())
  assert.match(profileNote(row).textContent, /Applies to new uploads\. Existing albums and results stay available\. Earlier uploads keep their original profile\./)
  const trigger = embeddingPicker(row)
  assert.equal(trigger.dataset.variant, 'sm')
  assert.equal(trigger.dataset.width, 'full')
  assert.equal(trigger.querySelector('.folio-dropdown-value').textContent, trigger.title)
  const label = document.getElementById(trigger.getAttribute('aria-labelledby').split(' ')[0])
  const note = profileNote(row)
  assert.equal(label.textContent, 'Default profile')
  assert.ok(label.nextElementSibling === note)
  assert.ok(label.parentElement.nextElementSibling === trigger.parentElement)
  assert.equal(trigger.getAttribute('aria-describedby'), note.id)
  await act(async () => trigger.click())
  const selectedOption = embeddingOption(trigger, 'face-a')
  assert.match(selectedOption.textContent, /1 worker registered/)
  assert.deepEqual([...selectedOption.querySelectorAll('.folio-dropdown-value')].map(span => span.textContent), ['face-a', faceModel.modelRevision])
  assert.equal(selectedOption.title, `face-a · ${faceModel.modelRevision}`)
  assert.match(embeddingOption(trigger, 'SFace').textContent, /Analysis only.*No workers/)
  await chooseEmbedding(row, 'face-a')
  assert.match(profileNote(row).textContent, /Applies to new uploads\. Existing albums and results stay available\. Earlier uploads keep their original profile\./)
  await chooseEmbedding(row, 'SFace')
  assert.match(trigger.textContent, /SFace/)
  assert.match(row.textContent, /do not appear in People/)
  assert.match(profileNote(row).textContent, /No worker registered\. Automatic processing won’t run\./)
  assert.equal(profileNote(row).getAttribute('role'), 'alert')
  assert.ok(row.querySelector('button[aria-expanded] .text-danger') === null)
})

test('embedding disclosure matches exact catalog grants when switching default', async () => {
  const grant = { task: 'image.embedding', modelId: 'model/1', modelRevision: 'v1' }
  const worker = { id: 'worker-1', name: 'Local encoder', status: 'active', online: true, grants: [grant] }
  const other = { ...worker, id: 'other', name: 'Other revision', grants: [{ ...grant, modelRevision: 'v2' }] }
  await render('processing-ai', [], {
    profiles: [...catalog, profile('embedding-c', 'image.embedding', { modelId: 'model/1', modelRevision: 'v3' })],
    workers: [worker, other, { ...other, id: 'paused', status: 'paused', online: false },
      { ...worker, id: 'revoked', status: 'revoked' }],
  })
  const toggle = container.querySelector('input[role="switch"][aria-label="Image embedding"]')
  const row = toggle.closest('li')
  const header = row.querySelector('button[aria-expanded]')
  const details = document.getElementById(header.getAttribute('aria-controls'))
  assert.ok(details.hidden)
  await act(async () => header.click())
  assert.ok(!details.hidden && toggle.checked)
  assert.match(header.textContent, /1 online/)
  const modelCard = details.querySelector('[role="region"][aria-label="Image embedding models and workers"]')
  assert.ok(modelCard)
  assert.match(modelCard.textContent, /1 worker/)
  assert.match(modelCard.textContent, /Local encoderOnline/)
  assert.doesNotMatch(modelCard.textContent, /Other revision/)
  assert.match(modelCard.textContent, /model\/1 · v1/)
  const trigger = embeddingPicker(row)
  const options = embeddingOptions(trigger)
  assert.ok(options.hidden)
  await act(async () => trigger.click())
  assert.ok(!options.hidden)
  assert.match(embeddingOption(trigger, 'embedding-a').textContent, /1 worker registered/)
  assert.match(embeddingOption(trigger, 'embedding-b').textContent, /2 workers registered/)
  assert.doesNotMatch(embeddingOption(trigger, 'embedding-b').textContent, /Built-in/)
  assert.match(embeddingOption(trigger, 'embedding-c').textContent, /No workers/)
  const option = embeddingOption(trigger, 'embedding-b')
  await act(async () => {
    option.focus()
    option.dispatchEvent(new window.KeyboardEvent('keydown', { key: 'Escape', bubbles: true }))
  })
  assert.ok(options.hidden)
  assert.ok(document.activeElement === trigger)
  const fields = () => [...details.querySelectorAll('input:not([role="switch"])')]
  assert.equal(fields().length, 0)
  await chooseEmbedding(row, 'embedding-b')
  assert.equal(fields().length, 0)
  assert.match(details.textContent, /Other revision/)
  assert.doesNotMatch(details.textContent, /Local encoder/)
  await act(async () => button('Save automatic processing').click())
  const saved = calls.find(call => call.path === '/system/ai/policy' && call.method === 'PUT').body
  assert.deepEqual(saved.tasks.find(task => task.task === 'image.embedding'), { task: grant.task, enabled: true, profileId: 'embedding-b' })
  await chooseEmbedding(row, 'embedding-a')
  assert.equal(fields().length, 0)
  assert.match(header.textContent, /1 online/)
  await chooseEmbedding(row, 'embedding-c')
  assert.match(modelCard.textContent, /0 workers/)
  assert.match(modelCard.textContent, /No worker is registered for this model and revision/)
  assert.match(profileNote(row).textContent, /No worker registered\. Automatic processing won’t run\./)
  assert.equal(profileNote(row).getAttribute('role'), 'alert')
  assert.doesNotMatch(row.textContent, /Applies to new uploads\. Existing albums/)
  assert.ok(header.querySelector('.text-danger') === null)
})

test('turning off embedding preserves its stored profile', async () => {
  await render('processing-ai')
  const embedding = container.querySelector('input[role="switch"][aria-label="Image embedding"]')
  await act(async () => embedding.click())
  const row = embedding.closest('li')
  await act(async () => row.querySelector('button[aria-expanded]').click())
  assert.equal(embedding.checked, false)
  assert.ok(!row.querySelector('input[maxlength="96"]'))
  assert.match(embeddingPicker(row).textContent, /embedding-a/)
  await act(async () => button('Save automatic processing').click())
  const saved = calls.find(call => call.path === '/system/ai/policy' && call.method === 'PUT').body
  assert.deepEqual(saved.tasks.find(task => task.task === 'image.embedding'), { task: 'image.embedding', enabled: false, profileId: 'embedding-a' })
})

test('a refreshed version cannot silently rebase an edited upload default', async () => {
  await render('processing-ai')
  const embedding = container.querySelector('input[role="switch"][aria-label="Image embedding"]')
  const row = embedding.closest('li')
  await act(async () => row.querySelector('button[aria-expanded]').click())
  await chooseEmbedding(row, 'embedding-b')
  policy.policyVersion += 1
  await act(async () => button('Refresh').click())
  assert.match(container.textContent, /saved settings changed while you were editing/)
  assert.equal(button('Save automatic processing').disabled, true)
  await act(async () => button('Reset changes').click())
  assert.match(embeddingPicker(row).textContent, /embedding-a/)
  assert.equal(calls.some(call => call.path === '/system/ai/policy' && call.method === 'PUT'), false)
})

test('legacy opted-out policies stay off until an individual feature is enabled and saved', async () => {
  await render('processing-ai', [], { preparePolicy: value => { value.consent = false } })
  assert.doesNotMatch(container.textContent, /I allow automatic image processing for new uploads/)
  const face = container.querySelector('input[role="switch"][aria-label="Face analysis"]')
  const embed = container.querySelector('input[role="switch"][aria-label="Image embedding"]')
  assert.ok(!face.disabled && !embed.disabled && !face.checked && !embed.checked)
  const save = button('Save automatic processing')
  const reset = button('Reset changes')
  assert.ok(save.disabled && reset.disabled)
  const row = embed.closest('li')
  await act(async () => row.querySelector('button[aria-expanded]').click())
  assert.equal(embeddingPicker(row).disabled, false)
  assert.match(profileNote(row).textContent, /Applies to new uploads\. Existing albums and results stay available\. Earlier uploads keep their original profile\./)
  assert.equal(profileNote(row).hasAttribute('role'), false)
  assert.equal(row.querySelectorAll('.ai-profile-picker-note').length, 1)
  await act(async () => embed.click())
  assert.ok(!save.disabled && !reset.disabled)
  await act(async () => reset.click())
  assert.ok(!embed.checked && save.disabled && reset.disabled)
  await act(async () => embed.click())
  assert.equal(calls.some(call => call.path === '/system/ai/policy' && call.method === 'PUT'), false)
  await act(async () => save.click())
  assert.ok(save.disabled && reset.disabled)
  const saved = calls.find(call => call.path === '/system/ai/policy' && call.method === 'PUT').body
  assert.equal('consent' in saved, false)
  assert.deepEqual(saved.tasks.filter(task => task.enabled).map(task => task.task), ['image.embedding'])
  assert.equal('faceConsent' in saved, false)
})

test('automatic processing save keeps its label and shows a spinner while saving', async () => {
  let finish
  await render('processing-ai', [], { beforePolicySave: () => new Promise(resolve => { finish = resolve }) })
  await act(async () => container.querySelector('[role="switch"][aria-label="Image classification"]').click())
  const save = button('Save automatic processing')
  assert.equal(save.disabled, false)
  await act(async () => save.click())
  assert.equal(save.disabled, true)
  assert.equal(save.getAttribute('aria-busy'), 'true')
  assert.equal(save.querySelector('.opacity-0').textContent, 'Save automatic processing')
  assert.ok(save.querySelector('svg.animate-spin[aria-hidden="true"]'))
  await act(async () => finish())
  assert.equal(save.hasAttribute('aria-busy'), false)
  assert.equal(save.textContent, 'Save automatic processing')
})

test('AI subtabs separate settings from profile results, with library tasks inside Settings', async () => {
  await render('processing-ai')
  const nav = container.querySelector('nav[aria-label="AI features"]')
  const active = () => nav.querySelector('[aria-current="page"]').textContent.trim()
  const go = async name => {
    const link = [...nav.querySelectorAll('a')].find(node => node.textContent.trim() === name)
    await act(async () => link.click())
    assert.equal(active(), name)
  }
  const visible = node => Boolean(node && !node.closest('[hidden]'))
  const settings = () => visible(button('Save automatic processing'))
  const backfill = () => visible(button('Generate missing'))
  const profiles = () => visible(container.querySelector('#ml-profiles-title'))
  const initialRequestCount = calls.length
  assert.ok([...nav.querySelectorAll('a')].every(link => link.textContent.trim() !== 'Tasks'))
  assert.equal(active(), 'Settings')
  assert.deepEqual([settings(), backfill(), profiles()], [true, true, false])
  await go('Profile results')
  assert.deepEqual([settings(), backfill(), profiles()], [false, false, true])
  await go('Settings')
  assert.deepEqual([settings(), backfill(), profiles()], [true, true, false])
  assert.equal(calls.length, initialRequestCount)
})

test('AI processing subtabs show layout-matched skeletons until their data loads', async () => {
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  await render('processing-ai', [], { path: '/settings#processing-ai', beforeRead: () => pending })
  const visible = selector => [...container.querySelectorAll(selector)].find(node => !node.closest('[hidden]'))
  const go = async (name) => {
    const tab = [...container.querySelectorAll('nav[aria-label="AI features"] a')].find(link => link.textContent === name)
    await act(async () => tab.click())
  }
  assert.equal(visible('.skeleton').querySelectorAll('.ai-feature-row').length, 6)
  assert.equal(visible('.skeleton').querySelectorAll('.settings-form-actions .skeleton-bone').length, 2)
  assert.equal(visible('#ml-backfill-title').textContent, 'Existing library')
  assert.equal(container.querySelectorAll('#ml-queue .skeleton-bone').length, 2)
  assert.ok(!visible('#ml-backfill-content select'))
  await go('Profile results')
  assert.equal(visible('.skeleton').querySelectorAll('ul').length, 2)
  assert.equal(visible('.skeleton').querySelectorAll('button').length, 0)
  await act(async () => finish())
  assert.ok(!visible('.skeleton'))
  assert.ok(visible('button[aria-label^="embedding-a ·"]'))
  await go('Settings')
  assert.ok(!visible('.skeleton'))
  assert.ok(visible('#ml-backfill-content select'))
  assert.equal(container.querySelectorAll('form .ai-feature-row').length, 6)
})

test('archive and erase disclose distinct impact and only confirm the selected profile', async () => {
  await render('processing-ai', [], { path: '/settings#processing-ai-profiles' })
  const row = container.querySelector('button[aria-label^="embedding-b ·"]')
  const historical = row.closest('li')
  const action = text => [...historical.querySelectorAll('button')].find(item => item.textContent === text)
  assert.equal(action('Archive profile'), undefined)
  await act(async () => row.click())
  await act(async () => action('Archive profile').click())
  let dialog = container.querySelector('dialog')
  assert.match(dialog.textContent, /even if you restore it later/)
  const confirm = (title) => [...dialog.querySelectorAll('button')].find(item => item.textContent === title)
  await act(async () => confirm('Archive profile').click())
  assert.deepEqual(calls.find(call => call.path.endsWith('/profiles/embedding-b') && call.method === 'PUT').body,
    { scopeEpoch: 4, disposition: 'archived', retainIndex: true })
  await act(async () => action('Erase results').click())
  dialog = container.querySelector('dialog')
  assert.match(dialog.textContent, /5 results, 2 clusters, 1 queued jobs and 2 running jobs/)
  assert.doesNotMatch(dialog.textContent, /synthetic-erase/)
  assert.equal(calls.filter(call => call.path.endsWith('/erase')).length, 0)
  await act(async () => confirm('Erase results').click())
  assert.deepEqual(calls.find(call => call.path.endsWith('/profiles/embedding-b/erase')).body, { token: 'synthetic-erase' })
})

test('profile diagnostics load only on demand, abort when collapsed, and show separate workload counts', async () => {
  const diagnostics = { registered: 4, online: 2, routable: 1, queued: 2, leased: 3, failed: 4,
    activeFiles: 5, activeResults: 5, pendingIndex: 2, failedIndex: 1, cleanup: 6, faces: 7, identities: 3,
    peopleEnabled: true, blockedReason: 'routing_blocked' }
  const profileA = { ...catalog[0], queued: 5 }
  let firstSignal
  let resolveFirst
  await render('processing-ai', [], { path: '/settings#processing-ai-profiles', profiles: [profileA, catalog[1]], profileStatus: (path, signal) => {
    assert.equal(path, '/system/ai/profiles/embedding-a/status')
    if (!firstSignal) {
      firstSignal = signal
      return new Promise(resolve => { resolveFirst = resolve })
    }
    return Response.json({ ...profileA, diagnostics })
  } })
  const requests = () => calls.filter(call => call.path.includes('/profiles/') && call.path.endsWith('/status'))
  assert.equal(requests().length, 0)
  const row = container.querySelector('button[aria-label^="embedding-a ·"]')
  const card = row.closest('li')
  assert.equal(row.getAttribute('aria-expanded'), 'false')
  await act(async () => row.click())
  assert.match(card.textContent, /Queued or running5/)
  assert.equal(requests().length, 0)
  const disclosure = card.querySelector('button[aria-expanded="false"]')
  await act(async () => disclosure.click())
  const panel = document.getElementById(disclosure.getAttribute('aria-controls'))
  assert.match(panel.textContent, /Checking profile diagnostics/)
  assert.equal(requests()[0].path, '/system/ai/profiles/embedding-a/status')
  assert.equal(firstSignal.aborted, false)
  const requestCount = calls.length
  const nav = container.querySelector('nav[aria-label="AI features"]')
  await act(async () => nav.querySelector('a[href$="#processing-ai-profiles"]').click())
  assert.equal(calls.length, requestCount)
  assert.equal(firstSignal.aborted, false)
  assert.equal(disclosure.getAttribute('aria-expanded'), 'true')
  await act(async () => row.click())
  assert.equal(firstSignal.aborted, true)
  await act(async () => { resolveFirst(Response.json({ ...profileA, diagnostics })); await Promise.resolve() })
  assert.ok(document.getElementById(panel.id) === null)
  await act(async () => row.click())
  assert.equal(requests().length, 1)
  const reopened = card.querySelector('button[aria-expanded="false"]')
  await act(async () => reopened.click())
  const details = document.getElementById(reopened.getAttribute('aria-controls'))
  assert.equal(details.hidden, false)
  assert.match(details.textContent, /Registered4Online2Routable1/)
  assert.match(details.textContent, /Queued2Running3Failed4/)
  assert.match(details.textContent, /Pending2Failed1Awaiting cleanup6/)
  assert.match(details.textContent, /People grouping enabledFaces7Identities3/)
  assert.match(details.textContent, /Blocked: Current routing rules do not allow an available matching worker/)
  assert.deepEqual(requests().map(call => call.path), Array(2).fill('/system/ai/profiles/embedding-a/status'))
})

test('Existing library only offers the saved default profile even when another profile has an online worker', async () => {
  const faceGrant = { task: 'face.analysis', ...faceModel }
  const worker = { id: 'worker-5', name: 'Local face model', status: 'active', online: true, grants: [faceGrant] }
  const alternative = { ...catalog.find(row => row.id === 'face-a'), id: 'face-b', label: 'Alternative face profile', modelRevision: 'v2' }
  await render('processing-ai', [], { path: '/settings#processing-ai-tasks', profiles: [...catalog, alternative], workers: [worker,
    { ...worker, id: 'offline-face', online: false },
    { ...worker, id: 'online-alternative', grants: [{ ...faceGrant, modelRevision: 'v2' }] },
  ], preparePolicy: value => { value.tasks.find(row => row.task === 'face.analysis').profileId = 'face-a' } })
  const panel = container.querySelector('#ml-backfill-content')
  await choose(panel.querySelector('select'), 'face.analysis')
  const status = panel.querySelector('[role="status"]')
  assert.equal(status.textContent, '1 online')
  assert.equal(status.dataset.online, 'true')
  assert.ok(panel.querySelector('.storage-actions').children[0] === status)
  assert.equal(panel.querySelectorAll('select').length, 1)
  assert.match(panel.textContent, /Default profileface-a/)
  assert.doesNotMatch(panel.textContent, /Alternative face profile/)
})

test('the legacy queue deep link opens Existing library without starting a run', async () => {
  await render('processing-ai', [], { path: '/settings#ml-queue' })
  assert.ok(button('Generate missing'))
  assert.equal(document.activeElement.id, 'ml-backfill-title')
  assert.equal(calls.some(call => call.path === '/system/ai/backfill'), false)
})

test('existing-library runs require confirmation and keep progress when changing tabs', async () => {
  let finish
  const worker = { id: 'worker-0', name: 'Worker', status: 'active', online: true, grants: [{ task: 'image.classification' }] }
  await render('processing-ai', [], { path: '/settings#processing-ai-tasks', workers: [worker], backfill: () => new Promise(resolve => { finish = resolve }) })
  await choose(container.querySelector('#ml-backfill-content select'), 'image.classification')
  await act(async () => button('Generate missing').click())
  assert.match(container.querySelector('dialog').textContent, /never originals/)
  assert.equal(calls.some(call => call.path === '/system/ai/backfill'), false)
  await act(async () => button('Cancel').click())
  assert.equal(calls.some(call => call.path === '/system/ai/backfill'), false)
  await act(async () => button('Generate missing').click())
  await act(async () => button('Confirm and queue').click())
  assert.ok(finish)
  assert.match(container.querySelector('#ml-queue').textContent, /Queueing in batches/)
  const switchTab = hash => act(async () => container.querySelector(`nav[aria-label="AI features"] a[href$="${hash}"]`).click())
  await switchTab('#processing-ai-profiles')
  await act(async () => { finish(Response.json({ queued: 2, nextCursor: null })); await Promise.resolve() })
  await switchTab('#processing-ai')
  assert.match(container.querySelector('#ml-queue').textContent, /Library scan complete.*2 jobs added/)
  assert.equal(calls.filter(call => call.path === '/system/ai/backfill').length, 1)
})

test('visited settings sections and processing tabs do not reload on return', async () => {
  await render('workers-ai')
  await act(async () => root.unmount())
  container.remove()
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  const onGoogleAvailability = () => {}
  const show = active => act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/settings#processing'] },
    createElement(SettingsAdministration, { active, onGoogleAvailability }))))
  const switchTab = async (group, name) => {
    const links = container.querySelectorAll(`nav[aria-label="${group}"] a`)
    await act(async () => [...links].find(link => link.textContent.trim() === name).click())
  }
  calls.length = 0
  await show('processing')
  assert.ok(!calls.some(call => call.path.startsWith('/compression') || call.path.startsWith('/system/ai/')))
  await switchTab('Processing', 'Compression')
  await switchTab('Processing', 'AI features')
  await switchTab('Processing', 'Index & people')
  await show('workers')
  await switchTab('Worker types', 'Compression')
  await switchTab('Worker types', 'AI')
  await show('jobs')
  await switchTab('Job types', 'Compression')
  await show('system-health')
  await show('system-update')
  calls.length = 0
  await show('system-health')
  await show('system-update')
  await show('workers')
  await switchTab('Worker types', 'AI')
  await switchTab('Worker types', 'Compression')
  await show('jobs')
  await show('processing')
  for (const name of ['Thumbnails', 'Compression', 'AI features', 'Index & people']) await switchTab('Processing', name)
  assert.deepEqual(calls.map(call => call.path), [])
})

test('each active admin tab has one title Refresh bound only to its own panel', async () => {
  await render('workers-ai') // install the mocked endpoints
  await act(async () => root.unmount()); root = undefined; container.remove()
  const cases = [
    ['processing', '#processing-thumbnails', ['/system/media/overview']],
    ['processing', '#processing-ai', ['/system/ai/policy', '/system/ai/profiles', '/system/ai/workers', '/system/ai/workers?external=true']],
    ['workers', '#workers-thumbnails', ['/system/media/overview']],
    ['workers', '#workers-compression', ['/compression']],
    ['workers', '#workers-ai', ['/system/ai/workers', '/system/ai/workers?external=true']],
    ['jobs', '#jobs-thumbnails', ['/system/media/overview']],
    ['jobs', '#jobs-compression', ['/compression']],
    ['jobs', '#jobs-ai', ['/system/ai/jobs']],
  ]
  for (const [active, hash, expected] of cases) {
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    await act(async () => root.render(createElement(MemoryRouter, { initialEntries: [`/settings${hash}`] },
      createElement(SettingsAdministration, { active, onGoogleAvailability() {} }))))
    await act(async () => {})
    const header = container.querySelector('.processing-view .settings-detail-header')
    const buttons = [...header.querySelectorAll('button')].filter(item => item.textContent.trim() === 'Refresh')
    assert.equal(buttons.length, 1, hash)
    assert.equal(buttons[0].disabled, false, hash)
    assert.equal([...container.querySelectorAll('button')].filter(item => item.textContent.trim() === 'Refresh' && !item.closest('[hidden]')).length, 1, hash)
    if (active === 'jobs') {
      const recent = [...container.querySelectorAll('.settings-section-header h4')].find(title => title.textContent === 'Recent jobs')
      assert.ok(recent, `${hash} should have the shared Recent jobs heading`)
    }
    calls.length = 0
    await act(async () => buttons[0].click())
    assert.deepEqual(calls.map(call => call.path).sort(), expected.toSorted(), hash)
    await act(async () => root.unmount()); root = undefined; container.remove()
  }
})

test('Processing uses the same content and section header layout across primary tabs', async () => {
  await render('workers-ai')
  await act(async () => root.unmount()); root = undefined; container.remove()
  container = document.body.appendChild(document.createElement('div')); root = createRoot(container)
  const originalFetch = globalThis.fetch
  globalThis.fetch = async (input, request) => {
    const { pathname } = new URL(String(input), 'https://9drive.test')
    if (pathname === '/system/media/overview') return Response.json({ policy: {}, outputBytes: 0 })
    if (pathname === '/compression') return Response.json({ policy: { automatic: false, imageMiB: 5, videoMiB: 100, mode: 'review' }, jobs: [], savedBytes: '0', savedImageBytes: '0', savedVideoBytes: '0' })
    return originalFetch(input, request)
  }
  try {
    await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/settings#processing'] },
      createElement(SettingsAdministration, { active: 'processing', onGoogleAvailability() {} }))))
    const tabs = container.querySelector('nav[aria-label="Processing"]')
    const cases = [
      ['Thumbnails', 'Automatic thumbnail generation', ['Thumbnails']],
      ['Compression', 'New uploads & imports', ['Compression']],
      ['AI features', 'AI features', ['AI features']],
      ['Index & people', 'Similarity indexing', []],
    ]
    for (const [tab, title, subtabs] of cases) {
      await act(async () => [...tabs.querySelectorAll('a')].find(link => link.textContent === tab).click())
      const [content, ...others] = [...container.querySelectorAll('.processing-tab-content')].filter(node => !node.hidden)
      assert.equal(others.length, 0, tab)
      const visible = selector => [...content.querySelectorAll(selector)].filter(node => !node.closest('[hidden], [style*="display: none"]'))
      const [header] = visible('.settings-section-header')
      assert.equal(header.querySelector('h4').textContent, title)
      assert.ok(header.classList.contains('h-[34px]'))
      if (tab === 'Thumbnails' || tab === 'Index & people') {
        const row = header.nextElementSibling.querySelector('.policy-row.policy-row-flat')
        assert.ok(row, `${tab} should start with the shared flat policy row directly below the heading`)
      }
      assert.deepEqual(visible('.settings-subtabs').map(nav => nav.getAttribute('aria-label')), subtabs, tab)
    }
  } finally {
    globalThis.fetch = originalFetch
  }
})

test('Index & people refreshes both statuses from one header button and keeps explicit indexing consent', async () => {
  await render('workers-ai')
  await act(async () => root.unmount()); root = undefined; container.remove()
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/settings#processing-index'] },
    createElement(SettingsAdministration, { active: 'processing', onGoogleAvailability() {} }))))
  await act(async () => {})
  const buttons = container.querySelectorAll('.processing-view .settings-detail-header button')
  assert.equal(buttons.length, 1)
  const [refresh] = buttons
  assert.equal(refresh.textContent.trim(), 'Refresh')
  assert.ok(!button('Refresh index status') && !button('Refresh People status'))
  const title = container.querySelector('#ml-vector-title')
  assert.ok(title.parentElement.classList.contains('settings-section-header'))
  const indexSection = title.closest('section')
  assert.equal(indexSection.querySelectorAll('input[role="switch"]').length, 2)
  assert.match(indexSection.textContent, /I allow indexing of image embeddings/)
  assert.match(indexSection.textContent, /I consent to indexing biometric face vectors/)
  assert.match(indexSection.querySelector('fieldset + .settings-policy-note summary').textContent, /Index online/)
  const originalFetch = globalThis.fetch
  let finish
  const pending = new Promise(resolve => { finish = resolve })
  globalThis.fetch = async (input, request) => {
    const response = await originalFetch(input, request)
    if (String(input).endsWith('/system/ai/people/status')) await pending
    return response
  }
  calls.length = 0
  await act(async () => refresh.click())
  assert.deepEqual(calls.map(call => call.path).sort(), ['/system/ai/people/status', '/system/ai/vector/status'])
  assert.equal(refresh.disabled, true)
  assert.equal(refresh.getAttribute('aria-busy'), 'true')
  await act(async () => finish())
  assert.equal(refresh.disabled, false)
  globalThis.fetch = originalFetch
})

test('indexing choices keep matching profiles with each consent and expose failed and unlisted profiles', async () => {
  const scope = (profileId, state, failed = 0) => ({ profileId, state, retainIndex: true, pending: 0, indexed: 0, failed, cleanupPending: 0 })
  await render('processing-index', [], { path: '/settings#processing-index', vectorStatus: {
    healthy: true, indexed: 0, pending: 0, failed: 2, points: 0, lastSyncAt: null, policy: { image: false, face: true },
    profiles: [scope('embedding-a', 'failed', 2), scope('face-a', 'ready'), scope('unknown', 'retained')],
  } })
  const index = container.querySelector('section[aria-labelledby="ml-vector-title"]')
  const [image, face] = index.querySelectorAll('fieldset > div')
  const imageSwitch = image.querySelector('input[role="switch"]')
  const faceSwitch = face.querySelector('input[role="switch"]')
  const label = control => document.getElementById(control.getAttribute('aria-labelledby')).textContent
  assert.equal(label(imageSwitch), 'Similar photos')
  assert.equal(label(faceSwitch), 'Face matching')
  assert.equal(imageSwitch.checked, false)
  assert.equal(faceSwitch.checked, true)
  assert.match(document.getElementById(faceSwitch.getAttribute('aria-describedby')).textContent, /I consent to indexing biometric face vectors/)
  assert.match(index.textContent, /Other profile detailsUnlisted profile/)
  const imageDisclosure = image.querySelector('button[aria-expanded]')
  const faceDisclosure = face.querySelector('button[aria-expanded]')
  const panel = control => document.getElementById(control.getAttribute('aria-controls'))
  assert.match(imageDisclosure.textContent, /Index needs attention/)
  assert.doesNotMatch(imageDisclosure.textContent, /Find photos that look alike/)
  assert.match(faceDisclosure.textContent, /Uses biometric face data to group faces in People/)
  assert.equal(panel(imageDisclosure).hidden, true)
  assert.equal(panel(faceDisclosure).hidden, true)
  await act(async () => imageDisclosure.click())
  assert.equal(panel(imageDisclosure).hidden, false)
  assert.match(panel(imageDisclosure).textContent, /embedding-a.*Indexed0Pending0Failed2Awaiting cleanup0/)
  assert.equal(imageSwitch.checked, false)
  await act(async () => faceDisclosure.click())
  assert.match(panel(faceDisclosure).textContent, /face-a/)
  assert.equal(faceSwitch.checked, true)
  assert.equal(button('Retry index').disabled, false)
  const reset = [...index.closest('.settings-index').querySelectorAll('.settings-form-actions button')].find(control => control.textContent === 'Reset changes')
  const save = button('Save changes')
  const indexStatus = [...index.querySelectorAll('summary')].find(summary => summary.textContent.includes('Index online'))
  assert.ok(indexStatus.compareDocumentPosition(reset) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING)
  assert.ok(reset.disabled && save.disabled)
  await act(async () => imageSwitch.click())
  await act(async () => faceSwitch.click())
  assert.equal(imageSwitch.checked, true)
  assert.equal(faceSwitch.checked, false)
  assert.equal(button('Retry index').disabled, true)
  assert.ok(!reset.disabled && !save.disabled)
  await act(async () => reset.click())
  assert.equal(imageSwitch.checked, false)
  assert.equal(faceSwitch.checked, true)
  assert.equal(button('Retry index').disabled, false)
  assert.ok(reset.disabled && save.disabled)
  assert.ok(calls.every(call => call.method === 'GET'))
})

test('an empty missing index is not flagged, but a missing index with results is', async () => {
  const missing = { state: 'missing', retainIndex: true, indexed: 0, pending: 0, failed: 0, cleanupPending: 0 }
  await render('processing-index', [], { path: '/settings#processing-index', vectorStatus: {
    healthy: true, indexed: 2, pending: 0, failed: 0, points: 0, lastSyncAt: null, policy: { image: true, face: true },
    profiles: [{ ...missing, profileId: 'embedding-a' }, { ...missing, profileId: 'face-a', indexed: 2 }],
  } })
  const [image, face] = container.querySelectorAll('section[aria-labelledby="ml-vector-title"] fieldset > div')
  const disclosure = row => row.querySelector('button[aria-expanded]')
  assert.doesNotMatch(disclosure(image).textContent, /Index needs attention/)
  assert.match(disclosure(face).textContent, /Index needs attention/)
  await act(async () => disclosure(image).click())
  await act(async () => disclosure(face).click())
  assert.match(image.textContent, /Nothing to index yet/)
  assert.doesNotMatch(image.textContent, /Retry index/)
  assert.match(face.textContent, /Collection missing/)
  assert.match(face.textContent, /Retry index/)
})

test('one Save below People applies both index choices before enabling grouping', async () => {
  let indexPolicy = { image: false, face: false }
  let enabled = false
  let revision = 1
  await render('processing-index', [], { path: '/settings#processing-index', indexFetch(path, method, body) {
    if (path.endsWith('/vector/status')) return Response.json({ healthy: true, indexed: 0, pending: 0, failed: 0, points: 0, policy: indexPolicy, lastSyncAt: null })
    if (path.endsWith('/people/status')) return Response.json({ enabled, indexing: indexPolicy.face, revision, pending: 0, pendingIndex: 0, failed: 0, processed: 0, review: 0, lastSyncAt: null, workerAvailable: true, healthy: true, canUndo: false, undoConflict: null, history: [], mergeQuestions: [] })
    if (path.endsWith('/vector/policy') && method === 'PUT') {
      indexPolicy = body
      return Response.json(indexPolicy)
    }
    if (path.endsWith('/people/policy') && method === 'PUT') {
      assert.equal(indexPolicy.face, true)
      assert.equal(body.revision, revision)
      enabled = body.enabled
      return Response.json({ revision: ++revision })
    }
  } })
  const settings = container.querySelector('.settings-index')
  const people = settings.querySelector('section[aria-labelledby="ml-people-title"]')
  const [image, face, grouping] = settings.querySelectorAll('input[role="switch"]')
  const save = button('Save changes')
  const reset = [...settings.querySelectorAll('.settings-form-actions button')].find(control => control.textContent === 'Reset changes')
  assert.ok(people.compareDocumentPosition(save) & dom.window.Node.DOCUMENT_POSITION_FOLLOWING)
  assert.ok(reset.disabled && save.disabled && grouping.disabled)
  const disclosure = people.querySelector('.policy-row.policy-row-flat button[aria-expanded]')
  const details = document.getElementById(disclosure.getAttribute('aria-controls'))
  await act(async () => disclosure.click())
  assert.match(details.textContent, /Grouping progress/)
  assert.match(details.textContent, /Delete People data/)
  const stage = () => act(async () => { image.click(); face.click() })
  await stage()
  await act(async () => grouping.click())
  assert.equal(grouping.checked, true)
  assert.ok(!container.querySelector('dialog'))
  await act(async () => reset.click())
  assert.deepEqual([image.checked, face.checked, grouping.checked], [false, false, false])
  assert.ok(reset.disabled && save.disabled)
  await stage()
  await act(async () => grouping.click())
  assert.match(people.textContent, /Use biometric face data/)
  assert.ok(calls.every(call => call.method === 'GET'))
  await act(async () => save.click())
  assert.deepEqual(calls.filter(call => call.method === 'PUT').map(call => [call.path, call.body]), [
    ['/system/ai/vector/policy', { image: true, face: true }],
    ['/system/ai/people/policy', { enabled: true, revision: 1 }],
  ])
  assert.deepEqual([image.checked, face.checked, grouping.checked], [true, true, true])
  assert.ok(button('Manage saved names').parentElement === button('Delete People data').parentElement)
  assert.ok(reset.disabled && save.disabled)
  assert.ok(!container.querySelector('dialog'))
})

test('a failed indexing write does not submit the staged People enable', async () => {
  await render('processing-index', [], { path: '/settings#processing-index', indexFetch(path, method) {
    if (path.endsWith('/vector/policy') && method === 'PUT') return new Response('{}', { status: 500 })
  } })
  const [, face, grouping] = container.querySelectorAll('.settings-index input[role="switch"]')
  await act(async () => face.click())
  await act(async () => grouping.click())
  await act(async () => button('Save changes').click())
  const writes = calls.filter(call => call.method === 'PUT')
  assert.deepEqual(writes.map(call => call.path), ['/system/ai/vector/policy'])
  assert.match(container.querySelector('.settings-index').textContent, /The People change was not submitted/)
  assert.equal(button('Save changes').disabled, true)
})

test('AI title Refresh waits for every snapshot that its handler reloads', async () => {
  await render('workers-ai')
  await act(async () => root.unmount()); root = undefined; container.remove()
  const originalFetch = globalThis.fetch
  let finish
  globalThis.fetch = async (input, request) => {
    const url = new URL(String(input), 'https://9drive.test')
    if (url.pathname.endsWith('/system/ai/workers') && url.searchParams.has('external')) return new Promise(resolve => { finish = resolve })
    return originalFetch(input, request)
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/settings#workers-ai'] },
    createElement(SettingsAdministration, { active: 'workers', onGoogleAvailability() {} }))))
  await act(async () => {})
  const refresh = container.querySelector('.processing-view .settings-detail-header button')
  assert.ok(finish)
  assert.equal(refresh.disabled, true)
  assert.equal(refresh.getAttribute('aria-busy'), 'true')
  await act(async () => { finish(Response.json({ workers: [] })); await Promise.resolve() })
  assert.equal(refresh.disabled, false)
  globalThis.fetch = originalFetch
})

test('switching tabs detaches hidden Refresh handlers and keeps in-flight disabling scoped', async () => {
  await render('workers-ai')
  await act(async () => root.unmount()); root = undefined; container.remove()
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/settings#workers-thumbnails'] },
    createElement(SettingsAdministration, { active: 'workers', onGoogleAvailability() {} }))))
  await act(async () => {})
  const tabs = container.querySelector('nav[aria-label="Worker types"]')
  const tab = text => [...tabs.querySelectorAll('a')].find(link => link.textContent.trim() === text)
  await act(async () => tab('Compression').click())
  const originalFetch = globalThis.fetch
  let finish, requests = 0
  globalThis.fetch = async (input, request) => {
    if (new URL(String(input), 'https://9drive.test').pathname === '/compression') {
      requests++
      return new Promise(resolve => { finish = resolve })
    }
    return originalFetch(input, request)
  }
  let refresh = container.querySelector('.processing-view .settings-detail-header button')
  await act(async () => refresh.click())
  assert.equal(refresh.disabled, true)
  assert.equal(refresh.getAttribute('aria-busy'), 'true')
  await act(async () => refresh.click())
  assert.equal(requests, 1)
  await act(async () => tab('AI').click())
  refresh = container.querySelector('.processing-view .settings-detail-header button')
  assert.ok(refresh && !refresh.disabled)
  calls.length = 0
  await act(async () => refresh.click())
  assert.deepEqual(calls.map(call => call.path).sort(), ['/system/ai/workers', '/system/ai/workers?external=true'])
  await act(async () => { finish(new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })); await Promise.resolve() })
  assert.equal(container.querySelectorAll('.processing-view .settings-detail-header button').length, 1)
  await act(async () => tab('Compression').click())
  assert.equal(container.querySelector('.processing-view .settings-detail-header button').disabled, false)
  globalThis.fetch = originalFetch
})

for (const video of [false, true]) test(`face library runs require scoped consent (videos: ${video}) and show failures`, async () => {
  let finish
  const worker = { id: 'worker-5', name: 'Face worker', status: 'active', online: true,
    grants: [{ task: 'face.analysis', ...faceModel }] }
  await render('processing-ai', [], { path: '/settings#processing-ai-tasks', workers: [worker], backfill: () => new Promise(resolve => { finish = resolve }),
    preparePolicy: value => {
      value.videoFaceEnabled = video
      value.tasks.find(row => row.task === 'face.analysis').profileId = 'face-a'
    } })
  const panel = container.querySelector('#ml-backfill-content')
  await choose(panel.querySelector('select'), 'face.analysis')
  assert.equal(panel.querySelectorAll('select').length, 1)
  await act(async () => button('Generate missing').click())
  const confirmation = container.querySelector('dialog')
  assert.match(confirmation.textContent, /biometric/)
  assert.equal(confirmation.querySelectorAll('input[type="checkbox"]').length, Number(video))
  if (video) await act(async () => confirmation.querySelector('input').click())
  await act(async () => button('Confirm and queue').click())
  const sent = calls.find(call => call.path === '/system/ai/backfill')
  assert.deepEqual(sent.body, { workerId: 'worker-5', grant: { task: 'face.analysis', ...faceModel }, faceConsent: true, ...(video && { videoFaceConsent: true }) })
  await act(async () => { finish(new Response('{}', { status: 500, headers: { 'Content-Type': 'application/json' } })); await Promise.resolve() })
  assert.equal(panel.hidden, false)
  assert.match(container.querySelector('#ml-queue').textContent, /Could not confirm the next batch/)
})

test('Index & people displays its unavailable state when both services are disabled', async () => {
  await render('processing-index', [], { disableIndex: true })
  const index = container.querySelector('.settings-index')
  assert.equal(index.querySelectorAll('section').length, 0)
  assert.match(index.textContent, /Indexing and people grouping unavailable/)
  assert.equal(index.children.length, 1)
})

test('video details show AI results only when the server enables video analysis', async () => {
  const { useMediaResultsAvailable } = await vite.ssrLoadModule('/src/modules/ai/file-image-task-composition.ts')
  const oldUser = localStorage.getItem('9drive.user')
  const originalFetch = globalThis.fetch
  function Probe() {
    return useMediaResultsAvailable({ mimeType: 'video/mp4' }) ? 'visible' : 'hidden'
  }
  try {
    localStorage.setItem('9drive.user', JSON.stringify({ role: 'admin' }))
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    for (const enabled of [false, true, undefined]) {
      globalThis.fetch = async () => enabled === undefined ? new Response(null, { status: 503 }) : Response.json({ videoFaceEnabled: enabled })
      await act(async () => root.render(createElement(Probe, { key: String(enabled) })))
      assert.equal(container.textContent, enabled ? 'visible' : 'hidden')
    }
  } finally {
    globalThis.fetch = originalFetch
    if (oldUser === null) localStorage.removeItem('9drive.user')
    else localStorage.setItem('9drive.user', oldUser)
  }
})

test('AI details support eligible video formats only for admins', async () => {
  const { supportsMediaResults } = await vite.ssrLoadModule('/src/modules/ai/file-image-task-state.ts')
  const oldUser = localStorage.getItem('9drive.user')
  try {
    localStorage.setItem('9drive.user', JSON.stringify({ role: 'user' }))
    assert.equal(supportsMediaResults({ mimeType: 'video/mp4' }), false)
    localStorage.setItem('9drive.user', JSON.stringify({ role: 'admin' }))
    for (const mimeType of ['video/MP4', 'video/quicktime', 'video/webm', 'image/gif']) {
      assert.equal(supportsMediaResults({ mimeType }), true, mimeType)
    }
    assert.equal(supportsMediaResults({ mimeType: 'video/unsupported', kind: 'video' }), false)
  } finally {
    if (oldUser === null) localStorage.removeItem('9drive.user')
    else localStorage.setItem('9drive.user', oldUser)
  }
})

function detection(box, frames = [{ frameIndex: 0, score: box.score, box: box.box, timestampMs: 0 }]) {
  return { box: { label: 'Face', ...box }, isFace: !box.label, frames }
}

function resultJob(task, output, fields = {}) {
  const id = fields.id ?? task
  const now = '2026-01-01T00:00:00Z'
  const modelId = fields.modelId ?? 'model/current'
  return { id, task, output, modelId, modelRevision: 'v1', status: output ? 'completed' : 'leased', updatedAt: now, isVideo: false,
    profileId: task === 'face.analysis' || task === 'image.embedding' ? id : null,
    resultId: output ? `${id}:result` : null, multiFrame: false,
    published: output ? { modelId, modelRevision: 'v1', completedAt: now, taxonomyVersion: 1 } : null, ...fields }
}

test('published video detections open by default, register markers with boxes hidden, and stay closed after a manual collapse', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const { TimedDetectionsProvider, TimedOverlay, useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  const frame = { frameIndex: 0, timestampMs: 1234, score: 0.9, box: [0.2, 0.3, 0.6, 0.7] }
  const task = 'face.analysis'
  globalThis.fetch = async () => Response.json({ tasks: [{ task, jobs: [
    resultJob(task, { detections: [detection(detectedFace, [frame])] }, { isVideo: true, multiFrame: true }),
  ] }] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let observed
  function Observe() { observed = useTimedDetections(); return null }
  await act(async () => root.render(createElement(TimedDetectionsProvider, { playable: true, video: true },
    createElement(Observe), createElement(TimedOverlay, { timestampMs: frame.timestampMs }), createElement(FileImageTasks, { fileId: 'video' }))))
  const header = detectionHeader()
  assert.equal(header.getAttribute('aria-expanded'), 'true')
  assert.match(header.textContent, /Faces published$/)
  assert.match(container.textContent, /Detected across 1 frame/)
  assert.deepEqual(observed.markers.map(marker => [marker.label, marker.timestampMs]), [['Face', frame.timestampMs]])
  assert.equal(observed.enabled, false)
  assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
  await act(async () => container.querySelector('[aria-label="Show Face at Frame 1 · 1.234 s"]').click())
  assert.equal(observed.seek?.timestampMs, frame.timestampMs)
  assert.equal(observed.enabled, true)
  assert.equal(container.querySelector('[data-testid="timed-overlay"]').textContent, 'Face')
  await act(async () => header.click())
  assert.equal(header.getAttribute('aria-expanded'), 'false')
  assert.deepEqual(observed.markers, [])
  await act(async () => container.querySelector('[aria-label="Refresh results"]').click())
  assert.equal(header.getAttribute('aria-expanded'), 'false')
})

test('OCR and faces share one overlay and classification displays scores without explanatory copy', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const box = [0, 0, 1, 1]
  const outputs = {
    'image.classification': { labels: [{ label: 'Cat', score: 0.43 }] },
    'image.ocr': { text: 'Hello', lines: [{ text: 'Hello', box, score: 0.9 }] },
    'face.analysis': { detections: [detection({ box, score: 0.8 })] },
  }
  let multiFrame = false
  globalThis.fetch = async () => Response.json({ tasks: Object.entries(outputs).map(([task, output]) => ({
    task, jobs: [resultJob(task, output, { multiFrame })],
  })) })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let boxes
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file', onBoxes: value => { boxes = value } })))
  assert.match(container.textContent, /Cat 0\.43/)
  assert.doesNotMatch(container.textContent, /Raw match scores, not detection confidence/)
  await act(async () => button('Show on image').click())
  assert.deepEqual(boxes, [{ label: 'Hello', box, score: 0.9 }])
  const face = detectionHeader()
  await act(async () => face.click())
  await act(async () => container.querySelector('[aria-label="Show Face"]').click())
  assert.deepEqual(boxes.map(({ label, box, score }) => ({ label, box, score })), [{ label: 'Face', box, score: 0.8 }])
  assert.equal(container.querySelectorAll('[aria-pressed=true]').length, 0)
  await act(async () => face.click())
  assert.deepEqual(boxes, [])
  multiFrame = true
  await act(async () => container.querySelector('[aria-label="Refresh results"]').click())
  assert.doesNotMatch(container.textContent, /Boxes are hidden/)
  assert.equal(container.querySelectorAll('button[aria-pressed]').length, 0)
})

const person = { label: 'Person', box: [0.1, 0.1, 0.9, 0.9], score: 0.78 }
const detectedFace = { box: [0.3, 0.2, 0.5, 0.4], score: 0.92 }

test('merged detection header distinguishes published faces from queued objects', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const face = resultJob('face.analysis', { detections: [detection(detectedFace)] })
  const task = 'image.object_detection'
  let object = resultJob(task, null, { status: 'queued' })
  globalThis.fetch = async () => Response.json({ tasks: [
    { task, jobs: [object] },
    { task: face.task, jobs: [face] },
  ] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'animated-image', onBoxes() {} })))
  const header = detectionHeader()
  assert.equal(header.getAttribute('aria-expanded'), 'false')
  assert.match(header.textContent, /Faces published · Objects queued$/)
  await act(async () => header.click())
  assert.match(container.textContent, /Object detection.*Queued/)
  assert.ok(container.querySelector('[aria-label="Show Face"]'))
  object = resultJob(task, { detections: [detection(person)] })
  await act(async () => container.querySelector('[aria-label="Refresh results"]').click())
  assert.match(header.textContent, /Faces published · Objects published$/)
})

test('result details combine published metadata with the attempt without hiding a different rerun model', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const task = 'image.caption'
  const job = resultJob(task, { caption: 'A caption.' }, { status: 'leased', modelId: 'pipeline/new', attempt: 2,
    published: { modelId: 'pipeline/old', modelRevision: 'v1', completedAt: '2026-01-01T00:00:00Z', taxonomyVersion: 1 } })
  globalThis.fetch = async () => Response.json({ tasks: [{ task, jobs: [job] }] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file' })))
  const header = [...container.querySelectorAll('button[aria-expanded]')].find(el => el.textContent.startsWith('Image caption'))
  await act(async () => header.click())
  assert.match(container.textContent, /A caption/)
  assert.match(container.textContent, /Latest attempt: In progress. The previous result is still shown/)
  const details = container.querySelector('details')
  assert.equal(details.querySelector('summary').textContent, 'Result details')
  assert.match(details.textContent, /Published · Model pipeline\/old/)
  assert.match(details.textContent, /In progress · Model pipeline\/new/)
  assert.doesNotMatch(container.textContent, /Attempt: Completed/)
})

test('empty merged detections only claim absence for analyses with published results', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const task = 'image.object_detection'
  globalThis.fetch = async () => Response.json({ tasks: [
    { task, jobs: [resultJob(task, { detections: [] })] },
    { task: 'face.analysis', jobs: [resultJob('face.analysis', null)] },
  ] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file' })))
  const header = detectionHeader()
  await act(async () => header.click())
  assert.match(container.textContent, /No objects detected/)
  assert.doesNotMatch(container.textContent, /No faces/)
  assert.match(container.textContent, /Face analysis.*In progress/)
})

test('merged detections show all profiles and preserve previous results and separate model details', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const task = 'face.analysis'
  const a = resultJob(task, { detections: [detection(detectedFace)] }, { id: 'face-a', modelId: 'pipeline/new', status: 'leased', profileLabel: 'Profile A',
    published: { modelId: 'pipeline/old', modelRevision: 'v1', completedAt: '2026-01-01T00:00:00Z', taxonomyVersion: 1 } })
  const b = resultJob(task, { detections: [detection({ ...detectedFace, score: 0.31 })] }, { id: 'face-b', modelId: 'pipeline/B', profileLabel: 'Profile B' })
  globalThis.fetch = async () => Response.json({ tasks: [
    { task, jobs: [a, b] },
    { task: 'image.object_detection', jobs: [resultJob('image.object_detection', { detections: [detection(person)] })] },
  ] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let boxes
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file', onBoxes: value => { boxes = value } })))
  assert.equal(container.querySelectorAll('section').length, 1)
  const header = detectionHeader()
  assert.match(header.textContent, /Faces published \(job: in progress\) · Objects published$/)
  await act(async () => header.click())
  assert.match(container.textContent, /Face analysis · Profile A: In progress. The previous result is still shown./)
  const shows = [...container.querySelectorAll('[aria-label="Show Face"]')]
  assert.equal(shows.length, 2)
  for (const [index, show] of shows.entries()) {
    await act(async () => show.click())
    assert.equal(boxes[0].score, index === 0 ? 0.92 : 0.31)
  }
  assert.ok(container.querySelector('[aria-label="Show Person"]'))
  const details = [...container.querySelectorAll('details')].find(el => el.querySelector('summary').textContent === 'Result details')
  assert.match(details.textContent, /Profile A.*pipeline\/old.*In progress.*pipeline\/new/)
  assert.match(details.textContent, /Profile B.*pipeline\/B/)
  assert.ok(container.querySelector('select') === null)
  await act(async () => header.click())
  assert.deepEqual(boxes, [])
})

test('similarity uses only the selected image embedding result and clears matches when profiles change', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const task = 'image.embedding'
  const jobs = [resultJob(task, { dimensions: 512 }, { id: 'embedding-a' }), resultJob(task, { dimensions: 768 }, { id: 'embedding-b' })]
  const queries = []
  globalThis.fetch = async (url, options) => {
    if (!String(url).endsWith('/vector/search')) return Response.json({ tasks: [{ task, jobs }] })
    queries.push(JSON.parse(options.body))
    const source = jobs.find(job => job.resultId === queries.at(-1).resultId)
    return Response.json({ profileId: source.profileId, matches: [{ fileId: `match-${source.id}`, resultId: 'match', slot: 0, score: 0.8 }] })
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file' })))
  await act(async () => [...container.querySelectorAll('button')].find(el => el.textContent.includes('Image embedding')).click())
  await act(async () => button('Find similar images').click())
  assert.match(container.querySelector('a').getAttribute('href'), /match-embedding-a/)
  await choose(container.querySelector('select'), 'embedding-b')
  assert.ok(container.querySelector('a') === null)
  assert.equal(queries.length, 1)
  await act(async () => button('Find similar images').click())
  assert.match(container.querySelector('a').getAttribute('href'), /match-embedding-b/)
  assert.deepEqual(queries, jobs.map(job => ({ resultId: job.resultId, slot: 0, limit: 12 })))
})

test('detections disclose chronological observations, count distinct frames and keep low-confidence objects collapsed', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const frame = (frameIndex, score) => ({ frameIndex, score, box: person.box, timestampMs: frameIndex * 750 })
  const detections = [
    detection({ ...person, label: 'Dog', score: 0.96 }, [frame(0, 0.43), frame(1, 0.96), frame(2, 0.94)]),
    detection({ ...person, label: 'Dog', score: 0.63 }, [frame(2, 0.63)]),
    detection({ ...person, label: 'Bike', score: 0.49 }, [frame(0, 0.49), frame(1, 0.38)]),
  ]
  globalThis.fetch = async () => Response.json({ tasks: [
    ['image.object_detection', { detections }],
    ['face.analysis', { detections: [detection(detectedFace, [frame(3, 0.9), frame(0, 0.9)]), detection(detectedFace)] }],
  ].map(([task, output]) => ({ task, jobs: [resultJob(task, output, { multiFrame: true })] })) })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file', onBoxes: () => {} })))
  await act(async () => detectionHeader().click())
  assert.match(container.textContent, /Face · Detected across 2 frames/)
  assert.match(container.textContent, /Object · Detected across 3 frames/)
  const [faces, objects] = [...container.querySelectorAll('details')]
  assert.equal(faces.open, true)
  assert.equal(objects.open, false)
  assert.deepEqual([...faces.querySelectorAll('li p:first-child')].map(node => node.textContent), [
    'Frame 1 · 0.000 s', 'Frame 1 · 0.000 s', 'Frame 4 · 2.250 s',
  ])
  assert.doesNotMatch(objects.textContent, /Bike/)
  assert.match(objects.textContent, /Low-confidence objects \(2\)/)
})

for (const video of [true, false]) {
  test(`${video ? 'video' : 'animation'} Show buttons follow the timeline across interleaved tracks`, async () => {
    const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
    const { TimedDetectionsProvider, useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
    const frame = (frameIndex, timestampMs) => ({ ...detectedFace, frameIndex, timestampMs })
    const detections = [detection(detectedFace, [frame(3, 9000), frame(0, 0)]),
      detection({ ...detectedFace, score: 0.85 }, [frame(2, 5000), frame(1, 2000)])]
    const task = 'face.analysis'
    globalThis.fetch = async () => Response.json({ tasks: [{ task, jobs: [
      resultJob(task, { detections }, { multiFrame: true, isVideo: video }),
    ] }] })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    let observed
    function Observe() { observed = useTimedDetections(); return null }
    await act(async () => root.render(createElement(TimedDetectionsProvider, { playable: true, video },
      createElement(Observe), createElement(FileImageTasks, { fileId: 'file' }))))
    if (!video) await act(async () => detectionHeader().click())
    assert.equal(detectionHeader().getAttribute('aria-expanded'), 'true')
    const times = []
    for (const show of container.querySelectorAll('button[aria-label^="Show Face at"]')) {
      await act(async () => show.click())
      times.push(observed.seek.timestampMs)
    }
    assert.deepEqual(times, [0, 2000, 5000, 9000])
    assert.deepEqual(observed.markers.map(marker => marker.timestampMs), times)
  })
}

test('still face results show the assigned name in the overlay and the crop inline', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const task = 'face.analysis'
  const frame = { ...detectedFace, frameIndex: 0, timestampMs: 0 }
  const named = detection(detectedFace, [{ ...frame, person: { id: 'ada', name: 'Ada' } }])
  const unnamed = detection(detectedFace, [{ ...frame, person: { id: 'unnamed', name: null } }])
  globalThis.fetch = async path => {
    if (path.includes('/thumbnail')) return new Response(null, { status: 404 })
    return Response.json({ tasks: [{ task, jobs: [resultJob(task, { detections: [named, unnamed] })] }] })
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let boxes
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'still', onBoxes: next => { boxes = next } })))
  await act(async () => detectionHeader().click())
  assert.ok(container.querySelector('li :is(img[alt="Ada thumbnail"], [aria-label="Ada thumbnail"])'))
  assert.ok(container.querySelector('li :is(img[alt="Unnamed face thumbnail"], [aria-label="Unnamed face thumbnail"])'))
  assert.doesNotMatch(container.textContent, /Frame 1|Detected across/)
  await act(async () => container.querySelector('[aria-label="Show Ada"]').click())
  assert.deepEqual(boxes.map(box => box.label), ['Ada'])
})

test('animated results merge object and face markers from multiple models and clear them on close', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const { TimedDetectionsProvider, useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  const frame = (box, timestampMs) => ({ box: box.box, score: box.score, frameIndex: timestampMs / 1000, timestampMs })
  const objects = [resultJob('image.object_detection', { detections: [detection(person, [frame(person, 0)])] }, { id: 'object-a', multiFrame: true }),
    resultJob('image.object_detection', { detections: [detection(person, [frame(person, 1000)])] }, { id: 'object-b', multiFrame: true })]
  const faces = [resultJob('face.analysis', { detections: [detection(detectedFace, [{ ...frame(detectedFace, 2000), person: { id: 'ada', name: 'Ada' } }])] }, { id: 'face-a', multiFrame: true })]
  globalThis.fetch = async path => path.includes('/thumbnail') ? new Response(null, { status: 404 }) : Response.json({ tasks: [{ task: 'image.object_detection', jobs: objects }, { task: 'face.analysis', jobs: faces }] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let observed
  function Observe() { observed = useTimedDetections(); return null }
  await act(async () => root.render(createElement(TimedDetectionsProvider, { playable: true, video: false },
    createElement(Observe), createElement(FileImageTasks, { fileId: 'file' }))))
  await act(async () => detectionHeader().click())
  assert.deepEqual(observed.markers.map(marker => [marker.label, marker.timestampMs]), [['Person', 0], ['Person', 1000], ['Ada', 2000]])
  const named = container.querySelector(':is(img[alt="Ada thumbnail"], [aria-label="Ada thumbnail"])').closest('details')
  assert.equal(named.open, true)
  assert.ok([...container.querySelectorAll('details')].filter(el => el.textContent.includes('Show')).some(el => !el.open))
  await act(async () => container.querySelector('[aria-label="Show Ada at Frame 3 · 2.000 s"]').click())
  assert.equal(observed.seek.timestampMs, 2000)
  assert.equal(observed.seek.selected.label, 'Ada')
  await act(async () => detectionHeader().click())
  assert.deepEqual(observed.markers, [])
})

test('playable single-frame results register disclosed markers and Show seeks using frame geometry', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const { TimedDetectionsProvider, TimedOverlay, useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  const frame = { frameIndex: 0, timestampMs: 1234, score: 0.8, box: [0.2, 0.3, 0.6, 0.7] }
  const low = { ...frame, score: 0.2 }
  const task = 'image.object_detection'
  globalThis.fetch = async () => Response.json({ tasks: [{ task, jobs: [
    resultJob(task, { detections: [detection(person, [frame]), detection({ ...person, label: 'Bike', score: 0.2 }, [low])] }),
  ] }] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let observed
  function Observe() { observed = useTimedDetections(); return null }
  let staticBoxes
  await act(async () => root.render(createElement(TimedDetectionsProvider, { playable: true, video: false },
    createElement(Observe), createElement(TimedOverlay, { timestampMs: frame.timestampMs }), createElement(FileImageTasks, { fileId: 'file', onBoxes: value => { staticBoxes = value } }))))
  const expected = { label: 'Person', isFace: false, timestampMs: frame.timestampMs, box: frame.box, score: frame.score }
  assert.equal(detectionHeader().getAttribute('aria-expanded'), 'false')
  assert.deepEqual(observed.markers, [])

  await act(async () => detectionHeader().click())
  assert.match(container.textContent, /Detected across 1 frame/)
  assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
  assert.match(container.textContent, /Frame 1 · 1\.234 s/)
  container.querySelector('details').open = true
  await act(async () => container.querySelector('[aria-label="Show Person at Frame 1 · 1.234 s"]').click())
  assert.equal(observed.seek?.timestampMs, frame.timestampMs)
  assert.equal(observed.enabled, true)
  assert.equal(staticBoxes, undefined)
  assert.doesNotMatch(container.textContent, /Show boxes|Hide boxes/)
  const lowDetails = [...container.querySelectorAll('details')].find(node => node.querySelector('summary')?.textContent.startsWith('Low-confidence'))
  assert.equal(lowDetails.open, false)
  await act(async () => { lowDetails.open = true; lowDetails.dispatchEvent(new document.defaultView.Event('toggle')) })
  assert.deepEqual(observed.markers, [expected, { ...expected, label: 'Bike', score: low.score }])
  assert.equal(container.querySelector('[data-testid="timed-overlay"]').textContent, 'Person')
  await act(async () => detectionHeader().click())
  assert.deepEqual(observed.markers, [])
  await act(async () => root.render(createElement(TimedDetectionsProvider, { playable: true, video: false }, createElement(Observe))))
  assert.deepEqual(observed.markers, [])
})


test('video markers only seek verified faces and never persist across a file switch', async () => {
  const { TimedDetectionsProvider, DetectionMarkers, TimedOverlay, useTimedDetections } =
    await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  const face = { ...detectedFace, label: 'Face', timestampMs: 800, isFace: true }
  const object = { ...person, timestampMs: 100, isFace: false }
  let controls
  function Probe() { controls = useTimedDetections(); return null }
  function player(key, timestampMs) {
    return createElement(TimedDetectionsProvider, { playable: true, video: true, key },
      createElement(Probe), createElement(DetectionMarkers, { durationMs: 1000 }),
      createElement(TimedOverlay, { timestampMs }))
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(player('one', 799)))
  await act(async () => controls.setMarkers([face, object]))
  assert.equal(container.querySelectorAll('button').length, 1)
  assert.ok(container.querySelector('[data-testid="timed-overlay"]') === null)
  await act(async () => controls.show(object))
  assert.equal(controls.seek, null)
  await act(async () => container.querySelector('button').click())
  assert.equal(controls.seek.timestampMs, 800)
  await act(async () => root.render(player('one', 800)))
  assert.equal(container.querySelector('[data-testid="timed-overlay"]').textContent, 'Face')
  await act(async () => root.render(player('two', 800)))
  assert.equal(container.textContent, '')
  assert.equal(controls.seek, null)
  assert.deepEqual(controls.markers, [])
})

test('ignoring and restoring one sampled face preserves other rows and clears stale labels', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const { peopleInvalidatedEvent, watchThumbnailSession } = await vite.ssrLoadModule('/src/lib/thumbnail-session.ts')
  const { setAuthSession, clearAuthSession } = await vite.ssrLoadModule('/src/lib/auth.ts')
  const task = 'face.analysis'
  const requests = []
  const broadcasts = []
  const expectedBroadcasts = [Promise.withResolvers(), Promise.withResolvers()]
  const channels = []
  const pendingResults = []
  const originalBroadcastChannel = Object.getOwnPropertyDescriptor(globalThis, 'BroadcastChannel')
  let stopWatching
  restoreThumbnailSession = () => {
    stopWatching?.()
    clearAuthSession()
    if (originalBroadcastChannel) Object.defineProperty(globalThis, 'BroadcastChannel', originalBroadcastChannel)
    else delete globalThis.BroadcastChannel
  }
  globalThis.BroadcastChannel = class {
    constructor(name) { this.name = name; channels.push(this) }
    postMessage(message) {
      const count = broadcasts.push(message)
      expectedBroadcasts[count - 1]?.resolve(message)
    }
    close() {}
  }
  setAuthSession({ accessToken: 'mock-access', sessionId: 'face-edit-test', user: { id: 'owner' } })
  stopWatching = watchThumbnailSession()
  const receive = message => act(async () => {
    const delivered = new Promise(resolve => window.addEventListener(peopleInvalidatedEvent, resolve, { once: true }))
    channels[0].onmessage({ data: message })
    await delivered
  })
  let ignored = false
  let changed = false
  let revision = 7
  let deferResults = false
  const resultsResponse = (ignoredValue = ignored, revisionValue = revision) => {
    const base = { id: 'track', name: 'Ada', revision: revisionValue, profileId: 'profile', ignored: false }
    const selected = changed ? { ...base, id: 'sample', name: null, ignored: ignoredValue } : base
    const frames = [base, selected].map((person, frameIndex) => ({ ...detectedFace, frameIndex, timestampMs: frameIndex * 1000, person }))
    return Response.json({ tasks: [{ task, jobs: [resultJob(task, { detections: [detection(detectedFace, frames)] }, { multiFrame: true })] }] })
  }
  globalThis.fetch = async (path, options) => {
    if (path.includes('/thumbnail')) return new Response(null, { status: 404 })
    if (path.endsWith('/frame-action')) {
      const input = JSON.parse(options.body)
      requests.push({ id: path.split('/').at(-2), ...input })
      ignored = input.action.type === 'ignore'
      changed = true
      revision++
      return Response.json({ revision })
    }
    const response = resultsResponse()
    if (!deferResults) return response
    return new Promise(resolve => pendingResults.push({ resolve, response }))
  }
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let boxes = []
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file', onBoxes: next => { boxes = next } })))
  await act(async () => detectionHeader().click())
  const row = (index) => container.querySelectorAll('ol li')[index]
  const clickRow = (index, text) => act(async () => [...row(index).querySelectorAll('button')].find(control => control.textContent === text).click())
  await clickRow(1, 'Assign Face')
  assert.match(document.querySelector('dialog').textContent, /Assign faces.*Existing.*New person.*Ignore.*Assign faces/)
  await act(async () => [...document.querySelectorAll('dialog button')].find(control => control.textContent === 'Cancel').click())
  await clickRow(1, 'Show')
  assert.deepEqual(boxes.map(box => box.label), ['Ada'])
  await clickRow(1, 'Ignore face')
  assert.match(document.querySelector('dialog').textContent, /Only this face in the selected frame will be ignored.*Other faces and the original file are unchanged/)
  await act(async () => [...document.querySelectorAll('dialog button')].find(control => control.textContent === 'Ignore face').click())
  assert.match(row(0).textContent, /Ada.*Assign Face/)
  assert.match(row(1).textContent, /Ignored faceRestore/)
  assert.doesNotMatch(row(1).textContent, /Unnamed face/)
  assert.ok(row(1).querySelector('[aria-label="Ignored face"]'))
  assert.deepEqual(boxes, [])
  const ignoredMessage = await expectedBroadcasts[0].promise
  assert.equal(ignoredMessage.type, 'people-sealed')
  assert.equal(broadcasts.length, 1)
  await clickRow(1, 'Restore')
  assert.match(document.querySelector('dialog').textContent, /Only this face in the selected frame will return to Unassigned.*previous assignment will not be restored/)
  assert.equal(requests.length, 1)
  await act(async () => [...document.querySelectorAll('dialog button')].find(control => control.textContent === 'Restore face').click())
  assert.match(row(0).textContent, /Ada/)
  assert.match(row(1).textContent, /Unnamed face.*Assign Face/)
  const restoredMessage = await expectedBroadcasts[1].promise
  assert.equal(restoredMessage.type, 'people-sealed')
  assert.equal(broadcasts.length, 2)
  assert.deepEqual(requests, [
    { id: 'track', revision: 7, frameIndex: 1, action: { type: 'ignore' } },
    { id: 'sample', revision: 8, frameIndex: 1, action: { type: 'restore' } },
  ])
  await clickRow(1, 'Assign Face')
  assert.ok(document.querySelector('dialog'))
  deferResults = true
  await receive(ignoredMessage)
  assert.equal(pendingResults.length, 1)
  assert.ok(document.querySelector('dialog') === null)
  ignored = true
  revision++
  await receive(restoredMessage)
  assert.equal(pendingResults.length, 2)
  await act(async () => pendingResults[1].resolve(pendingResults[1].response))
  assert.match(row(1).textContent, /Ignored faceRestore/)
  await act(async () => pendingResults[0].resolve(pendingResults[0].response))
  assert.match(row(1).textContent, /Ignored faceRestore/)
  assert.deepEqual(requests, [
    { id: 'track', revision: 7, frameIndex: 1, action: { type: 'ignore' } },
    { id: 'sample', revision: 8, frameIndex: 1, action: { type: 'restore' } },
  ])
})
