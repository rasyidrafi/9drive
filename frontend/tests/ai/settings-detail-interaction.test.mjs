import assert from 'node:assert/strict'
import { after, afterEach, before, test } from 'node:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

let dom, vite, createElement, act, createRoot, MemoryRouter, AdminExtension, SettingsAdministration
let root, container, calls, builtins, policy
const tasks = ['image.classification', 'image.embedding', 'image.object_detection', 'image.ocr', 'image.caption', 'face.analysis']
const modelNames = ['Classifier', 'Embedding', 'Detector', 'OCR', 'Captioner', 'Face model']
const faceModel = { modelId: 'nine-drive/yunet-edgeface-s-gamma', modelRevision: 'yunet23mar-edgeface-s-gamma-v1' }

before(async () => {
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
  vite = await createServer({ configFile: false, envFile: false, resolve: { alias: [{ find: '@admin-extension', replacement: fileURLToPath(new URL('../../src/modules/ai/settings-machine-learning.tsx', import.meta.url)) }, { find: '@', replacement: fileURLToPath(new URL('../../src', import.meta.url)) }] },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ AdminExtension } = await vite.ssrLoadModule('/src/modules/ai/settings-machine-learning.tsx'))
  ;({ SettingsAdministration } = await vite.ssrLoadModule('/src/modules/settings/administration.tsx'))
})
afterEach(async () => { if (root) await act(async () => root.unmount()); root = undefined; container?.remove() })
after(async () => { await vite?.close(); dom?.window.close() })

test('AI results reserve a row per visible section and announce loading without visible text', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const { renderToStaticMarkup } = await import('react-dom/server')
  const panel = document.createElement('div')
  panel.innerHTML = renderToStaticMarkup(createElement(FileImageTasks, { fileId: 'pending' }))
  const announcement = panel.querySelector('[role="status"] .sr-only')
  assert.equal(announcement?.textContent, 'Loading AI results…')
  announcement.remove()
  assert.equal(panel.textContent.trim(), '')
  assert.equal(panel.querySelectorAll('.skeleton > [aria-hidden="true"] > div').length, (tasks.length - 1) + 1)
})

async function render(panel, jobs = [], options = {}) {
  calls = []
  const local = tasks.map((task, i) => ({ task, modelName: modelNames[i], ...(task === 'face.analysis' ? faceModel : { modelId: `model/${i}`, modelRevision: 'v1' }), enabled: true, online: true, workerId: `worker-${i}` }))
  builtins = { local, cloud: null, cloudModels: [
    { provider: 'google', modelId: 'one', modelName: 'Cloud one', fields: [] },
    { provider: 'cloudflare', modelId: 'two', modelName: 'Cloud two', fields: ['accountId'] },
    { provider: 'custom', modelId: 'custom', modelName: 'Custom endpoint', fields: ['baseUrl', 'modelId', 'modelName'] },
  ] }
  policy = { consent: true, faceConsent: false, videoFaceEnabled: false, videoFaceConsent: false, tasks: local.map((worker, i) => ({ task: worker.task, enabled: i !== 5,
    modelId: i === 1 ? worker.modelId : '', modelRevision: i === 1 ? 'v1' : '' })) }
  options.preparePolicy?.(policy)
  globalThis.fetch = async (input, request = {}) => {
    const url = new URL(String(input), 'https://9drive.test')
    const path = url.pathname + url.search
    const body = request.body ? JSON.parse(request.body) : undefined
    calls.push({ path, method: request.method || 'GET', body })
    if (url.pathname.endsWith('/system/ai/builtins') && request.method === 'PATCH') {
      builtins.local = builtins.local.map(worker => !body.task || worker.task === body.task ? { ...worker, enabled: body.enabled } : worker)
      return Response.json({})
    }
    if (url.pathname.endsWith('/system/ai/builtins')) return Response.json(builtins)
    if (url.pathname.endsWith('/system/ai/workers')) return Response.json({ workers: url.searchParams.has('external') ? [] : (options.workers || []) })
    if (url.pathname.endsWith('/system/ai/policy')) {
      if (request.method === 'PUT') policy = { ...body, videoFaceEnabled: policy.videoFaceEnabled }
      return Response.json(policy)
    }
    if (path === '/gallery?kind=video&limit=20') return Response.json({ files: [{ id: 'v1', name: 'clip.mp4', galleryAt: '2026-01-01T00:00:00Z' }] })
    if (url.pathname.endsWith('/system/ai/jobs')) return Response.json(request.method === 'POST' ? { queued: 1 } : { jobs, counts: {} })
    if (options.disableIndex && (url.pathname.endsWith('/system/ai/vector/status') || url.pathname.endsWith('/system/ai/people/status'))) return new Response('{}', { status: 404 })
    if (url.pathname.endsWith('/system/ai/vector/status')) return Response.json({ healthy: true, indexed: 10, pending: 1, failed: 0, points: 10, lastSyncAt: null, policy: { image: false, face: false } })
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
async function choose(select, value) {
  await act(async () => { select.value = value; select.dispatchEvent(new window.Event('change', { bubbles: true })) })
}

test('worker registration prefills the pinned face pipeline without opting the owner in', async () => {
  const { RegisterWorker } = await vite.ssrLoadModule('/src/modules/ai/settings-ml-register.tsx')
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(RegisterWorker, { onClose() {}, onRegistered() {}, onUnconfirmed() {} })))
  const select = container.querySelector('form select')
  await choose(select, 'face.analysis')
  const modelFields = () => [...container.querySelectorAll('input[maxlength="96"]')].map(input => [input.value, input.readOnly])
  assert.deepEqual(modelFields(), [[faceModel.modelId, true], [faceModel.modelRevision, true]])
  assert.equal(container.querySelector('input[type="checkbox"]').checked, false)
  assert.equal(container.querySelector('button[type="submit"]').disabled, true)
  await choose(select, 'image.embedding')
  assert.deepEqual(modelFields(), [['', false], ['', false]])
})

test('pagehide scrubs a revealed worker token before the dialog close commits', async () => {
  const { RegisterWorker } = await vite.ssrLoadModule('/src/modules/ai/settings-ml-register.tsx')
  const token = 'mock-enrollment-token'
  globalThis.fetch = async () => Response.json({
    enrollmentToken: token, worker: { enrollmentExpiresAt: new Date(Date.now() + 60_000).toISOString() },
  })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  function onClose() { root.render(null) }
  await act(async () => root.render(createElement(RegisterWorker, { onClose, onRegistered() {}, onUnconfirmed() {} })))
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

test('Cloud schedule restores a saved model by provider as well as model ID', async () => {
  const { cloudFieldsFor, initialCloudForm } = await vite.ssrLoadModule('/src/modules/ai/cloud-schedule-form.ts')
  const models = [
    { provider: 'custom', modelId: 'shared', modelName: 'Custom', fields: ['modelId', 'accountId'] },
    { provider: 'cloudflare', modelId: 'shared', modelName: 'Cloudflare', fields: ['accountId'] },
  ]
  const cloud = { provider: 'Cloudflare', modelId: 'shared', accountId: 'saved-account', cron: '15 * * * *' }
  assert.deepEqual(initialCloudForm(models, cloud), {
    selection: 'cloudflare:shared', apiKey: '', fields: { accountId: 'saved-account' }, cron: '15 * * * *',
  })
  assert.deepEqual(cloudFieldsFor(models[0], cloud), { modelId: '', accountId: '', baseUrl: '', modelName: '' })
})

test('AI built-ins keep classification and initially collapsed cloud controls together, including when filtered', async () => {
  await render('workers-ai')
  const section = container.querySelector('#builtin-workers-title').closest('section')
  const classification = section.querySelector('input[aria-label="Image classification"]').closest('label')
  assert.match(classification.textContent, /Classifier/)
  const cloud = classification.nextElementSibling
  assert.match(cloud.textContent, /Cloud models & schedule/)
  const toggle = cloud.querySelector('button')
  assert.equal(toggle.getAttribute('aria-expanded'), 'false')
  await act(async () => toggle.click())
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  const cloudSelect = [...cloud.querySelectorAll('select')].find(select => [...select.options].some(option => option.text === 'Custom endpoint'))
  assert.deepEqual([...cloudSelect.querySelectorAll('optgroup')].map(group => group.label), ['Google', 'Cloudflare', 'Custom'])
  await choose(cloudSelect, 'custom:custom')
  assert.match(cloud.textContent, /Base URL/)
  assert.match(cloud.textContent, /Model ID/)
  const filter = [...section.querySelectorAll('select')].find(select => [...select.options].some(option => option.text === 'All job types'))
  await choose(filter, 'image.ocr')
  assert.equal(cloud.parentElement.hidden, true)
  assert.equal(section.querySelectorAll('.ai-builtin-grid > label').length, 1)
  assert.match(section.querySelector('.ai-builtin-grid').textContent, /OCR/)
  await choose(filter, 'all')
  assert.equal(cloud.parentElement.hidden, false)
  assert.equal(toggle.getAttribute('aria-expanded'), 'true')
  assert.equal(cloudSelect.value, 'custom:custom')
  const switchInput = section.querySelector('input[aria-label="Image classification"]')
  await act(async () => switchInput.click())
  assert.ok(calls.some(call => call.path === '/system/ai/builtins' && call.method === 'PATCH' && call.body.task === 'image.classification' && call.body.enabled === false))
})

test('video retries require deployment, a face task and explicit biometric authorization', async () => {
  const job = { id: 'video-job', isVideo: true, fileId: 'video', task: 'face.analysis', status: 'failed', attempt: 1,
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
    modelId: 'model/5', modelRevision: 'v1', taxonomyVersion: 0, errorCode: null, updatedAt: '2026-01-01T00:00:00Z', result: null, delay: null }])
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
  const [general, face] = dialog.querySelectorAll('input[type="checkbox"]')
  await act(async () => general.click())
  assert.equal(confirm.disabled, true)
  await act(async () => face.click())
  assert.equal(confirm.disabled, false)
  await act(async () => confirm.click())
  assert.deepEqual(calls.find(call => call.path === '/system/ai/jobs/face-job/reprocess')?.body, { consent: true, faceConsent: true })
})

test('automatic face analysis uses the pinned model and keeps face and video opt-ins separate', async () => {
  await render('processing-ai', [], { preparePolicy: value => { value.videoFaceEnabled = true } })
  const grid = container.querySelector('.ai-policy-grid')
  assert.equal(grid.children.length, 4)
  assert.equal(grid.querySelectorAll('select, button[aria-expanded]').length, 0)
  assert.match(grid.textContent, /Classifier/)
  assert.match(grid.textContent, /Detector/)
  const embed = container.querySelector('input[role="switch"][aria-label="Image embedding"]')
  const face = container.querySelector('input[role="switch"][aria-label="Face analysis"]')
  const embedRow = embed.closest('li'), faceRow = face.closest('li')
  const embedToggle = embedRow.querySelector('button[aria-expanded]')
  assert.match(embedToggle.textContent, /Embedding/)
  assert.equal(face.checked, false)
  assert.equal(faceRow.querySelectorAll('input').length, 1)
  assert.equal(button('Save automatic processing'), undefined)
  await act(async () => embedToggle.click())
  assert.match(embedRow.querySelector('select').textContent, /Custom…/)
  await act(async () => face.click())
  await act(async () => face.click())
  assert.equal(button('Save automatic processing'), undefined)
  await act(async () => face.click())
  assert.ok(faceRow.querySelector('select, input[maxlength="96"]') === null)
  assert.ok(faceRow.textContent.includes(faceModel.modelRevision))
  const [, consent, video] = faceRow.querySelectorAll('input[type="checkbox"]')
  assert.equal(consent.checked, false)
  assert.equal(video.checked, false)
  assert.equal(video.disabled, true)
  await act(async () => consent.click())
  assert.equal(video.checked, false)
  assert.equal(video.disabled, false)
  await act(async () => button('Save automatic processing').click())
  const save = calls.find(call => call.path === '/system/ai/policy' && call.method === 'PUT')
  assert.equal(save.body.faceConsent, true)
  assert.equal(save.body.videoFaceConsent, false)
  assert.equal('videoFaceEnabled' in save.body, false)
  assert.deepEqual(save.body.tasks.find(row => row.task === 'face.analysis'), { task: 'face.analysis', enabled: true, ...faceModel })
  assert.ok(button('Try one image'))
})

test('embedding presets can be inspected while off without changing its saved vector space', async () => {
  await render('processing-ai')
  const embedding = container.querySelector('input[role="switch"][aria-label="Image embedding"]')
  await act(async () => embedding.click())
  const row = embedding.closest('li')
  await act(async () => row.querySelector('button[aria-expanded]').click())
  await choose(row.querySelector('select'), 'dinov2s')
  assert.equal(embedding.checked, false)
  assert.equal(row.querySelector('input[maxlength="96"]').value, 'facebook/dinov2-small')
  assert.match(row.textContent, /Preview only/)
  await act(async () => button('Save automatic processing').click())
  const saved = calls.find(call => call.path === '/system/ai/policy' && call.method === 'PUT').body
  assert.deepEqual(saved.tasks.find(task => task.task === 'image.embedding'), { task: 'image.embedding', enabled: false, modelId: 'model/1', modelRevision: 'v1' })
})

test('preset inspection remains available with global automatic processing off', async () => {
  await render('processing-ai')
  const general = [...container.querySelectorAll('label')].find(label => label.textContent.includes('I allow automatic image processing for new uploads.')).querySelector('input')
  await act(async () => general.click())
  const face = container.querySelector('input[role="switch"][aria-label="Face analysis"]')
  const embed = container.querySelector('input[role="switch"][aria-label="Image embedding"]')
  assert.equal(face.disabled, true)
  assert.equal(embed.disabled, true)
  const row = embed.closest('li')
  await act(async () => row.querySelector('button[aria-expanded]').click())
  await choose(row.querySelector('select'), 'dinov2s')
  assert.equal(face.checked, false)
  assert.match(row.textContent, /Preview only/)
  await act(async () => button('Save automatic processing').click())
  const saved = calls.find(call => call.path === '/system/ai/policy' && call.method === 'PUT').body
  assert.equal(saved.consent, false)
  assert.deepEqual(saved.tasks.find(task => task.task === 'face.analysis'), { task: 'face.analysis', enabled: false, modelId: '', modelRevision: '' })
})

test('the legacy queue deep link opens Existing library without starting a run', async () => {
  await render('processing-ai', [], { path: '/settings#ml-queue' })
  const disclosure = button('Run tasks')
  assert.equal(disclosure.getAttribute('aria-expanded'), 'true')
  assert.equal(container.querySelector('#ml-backfill-content').hidden, false)
  assert.equal(document.activeElement.id, 'ml-backfill-title')
  assert.equal(calls.some(call => call.path === '/system/ai/backfill'), false)
})

test('existing-library runs keep consent, show progress while collapsed and reveal completion', async () => {
  let finish
  const worker = { id: 'worker-0', name: 'Worker', status: 'active', lastSeenAt: new Date().toISOString(), grants: [{ task: 'image.classification' }] }
  await render('processing-ai', [], { workers: [worker], backfill: () => new Promise(resolve => { finish = resolve }) })
  const disclosure = button('Run tasks')
  const panel = container.querySelector('#ml-backfill-content')
  assert.equal(disclosure.getAttribute('aria-expanded'), 'false')
  assert.equal(panel.hidden, true)
  await act(async () => disclosure.click())
  const select = [...panel.querySelectorAll('select')].find(item => [...item.options].some(option => option.textContent.includes('Image classification')))
  await choose(select, 'image.classification')
  const consent = [...panel.querySelectorAll('label')].find(label => label.textContent.includes('on previews of all eligible images')).querySelector('input')
  const queue = button('Queue my library')
  assert.equal(queue.disabled, true)
  await act(async () => consent.click())
  assert.equal(queue.disabled, false)
  await act(async () => queue.click())
  assert.ok(finish)
  assert.match(container.querySelector('#ml-queue').textContent, /Queueing in batches/)
  await act(async () => disclosure.click())
  assert.equal(panel.hidden, true)
  assert.match(container.querySelector('#ml-queue').textContent, /Queueing in batches/)
  await act(async () => { finish(Response.json({ queued: 2, nextCursor: null })); await Promise.resolve() })
  assert.equal(panel.hidden, false)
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
    ['processing', '#processing-ai', ['/system/ai/builtins', '/system/ai/policy', '/system/ai/workers', '/system/ai/workers?external=true']],
    ['workers', '#workers-thumbnails', ['/system/media/overview']],
    ['workers', '#workers-compression', ['/compression']],
    ['workers', '#workers-ai', ['/system/ai/builtins', '/system/ai/workers', '/system/ai/workers?external=true']],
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
    calls.length = 0
    await act(async () => buttons[0].click())
    assert.deepEqual(calls.map(call => call.path).sort(), expected.toSorted(), hash)
    await act(async () => root.unmount()); root = undefined; container.remove()
  }
})

test('Index & people keeps independent refresh actions and explicit indexing consent', async () => {
  await render('workers-ai')
  await act(async () => root.unmount()); root = undefined; container.remove()
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(MemoryRouter, { initialEntries: ['/settings#processing-index'] },
    createElement(SettingsAdministration, { active: 'processing', onGoogleAvailability() {} }))))
  await act(async () => {})
  assert.ok(container.querySelector('.processing-view .settings-detail-header button') === null)
  const index = button('Refresh index status'), people = button('Refresh People status')
  assert.ok(index && !index.disabled && people && !people.disabled)
  const indexSection = index.closest('section')
  assert.equal(indexSection.querySelectorAll('input[type="checkbox"]').length, 2)
  assert.match(indexSection.textContent, /I allow indexing of image embeddings/)
  assert.match(indexSection.textContent, /I consent to indexing biometric face vectors/)
  calls.length = 0
  await act(async () => index.click())
  assert.deepEqual(calls.map(call => call.path), ['/system/ai/vector/status'])
  calls.length = 0
  await act(async () => people.click())
  assert.deepEqual(calls.map(call => call.path), ['/system/ai/people/status'])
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
  assert.deepEqual(calls.map(call => call.path).sort(), ['/system/ai/builtins', '/system/ai/workers', '/system/ai/workers?external=true'])
  await act(async () => { finish(new Response('{}', { status: 404, headers: { 'Content-Type': 'application/json' } })); await Promise.resolve() })
  assert.equal(container.querySelectorAll('.processing-view .settings-detail-header button').length, 1)
  await act(async () => tab('Compression').click())
  assert.equal(container.querySelector('.processing-view .settings-detail-header button').disabled, false)
  globalThis.fetch = originalFetch
})

for (const video of [false, true]) test(`face library runs require scoped consent (videos: ${video}) and reveal failures after collapsing`, async () => {
  let finish
  const worker = { id: 'worker-5', name: 'Face worker', status: 'active', lastSeenAt: new Date().toISOString(),
    grants: [{ task: 'face.analysis', ...faceModel }] }
  await render('processing-ai', [], { workers: [worker], backfill: () => new Promise(resolve => { finish = resolve }),
    preparePolicy: value => {
      value.videoFaceEnabled = video
      Object.assign(value.tasks.find(row => row.task === 'face.analysis'), faceModel)
    } })
  const disclosure = button('Run tasks'), panel = container.querySelector('#ml-backfill-content')
  await act(async () => disclosure.click())
  const select = panel.querySelector('select')
  await choose(select, 'face.analysis')
  assert.equal(Boolean(button('Try one video')), video)
  assert.match(panel.textContent, /Animated GIF and WebP/)
  if (video) {
    await act(async () => button('Try one video').click())
    const dialog = container.querySelector('dialog')
    await choose(dialog.querySelector('select'), 'v1')
    assert.equal(button('Queue one preview').disabled, true)
    await act(async () => dialog.querySelector('input').click())
    await act(async () => button('Queue one preview').click())
    assert.deepEqual(calls.find(call => call.path === '/system/ai/jobs' && call.method === 'POST').body, {
      workerId: worker.id, grant: worker.grants[0], fileIds: ['v1'], faceConsent: true, videoFaceConsent: true,
    })
    assert.ok(!dialog.isConnected)
    assert.match(container.textContent, /One video queued/)
    await act(async () => [...panel.querySelectorAll('label')].find(label => label.textContent.includes('all eligible videos')).querySelector('input').click())
  }
  const general = [...panel.querySelectorAll('label')].find(label => label.textContent.includes('on previews of all eligible images')).querySelector('input')
  const face = [...panel.querySelectorAll('label')].find(label => label.textContent.includes('I consent to biometric processing for the entire library')).querySelector('input')
  const queue = button('Queue my library')
  assert.equal(queue.disabled, true)
  await act(async () => general.click())
  assert.equal(queue.disabled, true)
  await act(async () => face.click())
  assert.equal(queue.disabled, false)
  await act(async () => queue.click())
  const sent = calls.find(call => call.path === '/system/ai/backfill')
  assert.deepEqual(sent.body, { workerId: 'worker-5', grant: { task: 'face.analysis', ...faceModel }, faceConsent: true, ...(video && { videoFaceConsent: true }) })
  await act(async () => disclosure.click())
  assert.equal(panel.hidden, true)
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

test('OCR and faces share one overlay and classification displays raw match scores', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const box = [0, 0, 1, 1]
  const outputs = {
    'image.classification': { labels: [{ label: 'Cat', score: 0.43 }] },
    'image.ocr': { text: 'Hello', lines: [{ text: 'Hello', box, score: 0.9 }] },
    'face.analysis': { detections: [detection({ box, score: 0.8 })] },
  }
  let multiFrame = false
  globalThis.fetch = async () => Response.json({ multiFrame, tasks: Object.entries(outputs).map(([task, output]) => ({
    task, status: 'completed', jobs: [{ id: task, task, status: 'completed', output, updatedAt: new Date().toISOString() }],
  })) })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let boxes
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file', onBoxes: value => { boxes = value } })))
  assert.match(container.textContent, /Raw match scores, not detection confidence.*Cat 0\.43/)
  await act(async () => button('Show on image').click())
  assert.deepEqual(boxes, [{ label: 'Hello', box, score: 0.9 }])
  const face = [...container.querySelectorAll('button')].find(el => el.textContent.includes('Face & object detection'))
  await act(async () => face.click())
  await act(async () => button('Show on image').click())
  assert.deepEqual(boxes, [{ label: 'Face', box, score: 0.8 }])
  assert.equal(container.querySelectorAll('[aria-pressed=true]').length, 1)
  await act(async () => face.click())
  assert.deepEqual(boxes, [])
  multiFrame = true
  await act(async () => container.querySelector('[aria-label="Refresh results"]').click())
  assert.doesNotMatch(container.textContent, /Boxes are hidden/)
  assert.equal(container.querySelectorAll('button[aria-pressed]').length, 0)
})

const person = { label: 'Person', box: [0.1, 0.1, 0.9, 0.9], score: 0.78 }
const detectedFace = { box: [0.3, 0.2, 0.5, 0.4], score: 0.92 }
for (const [scenario, objects, faces] of [
  ['both', [person], [detectedFace]], ['objects only', [person], []],
  ['faces only', [], [detectedFace]], ['neither', [], []], ['face pending', [person], null],
]) test(`merged detection panel: ${scenario}`, async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  function row(task, output, modelId) {
    const status = output ? 'completed' : 'leased'
    return { task, status, jobs: [{ id: task, task, status, output, modelId, modelRevision: 'v1', attempt: 1,
      updatedAt: new Date().toISOString() }] }
  }
  globalThis.fetch = async () => Response.json({ multiFrame: false, tasks: [
    row('face.analysis', faces && { detections: faces.map(face => detection(face)) }, 'face-model'),
    row('image.object_detection', { detections: objects.map(object => detection(object)) }, 'object-model'),
  ] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let boxes
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file', onBoxes: value => { boxes = value } })))
  assert.equal(container.querySelectorAll('section').length, 1)
  const header = container.querySelector('button[aria-expanded]')
  assert.match(header.textContent, /Face & object detection/)
  await act(async () => header.click())
  assert.match(container.textContent, /object-model.*face-model/)
  if (!faces) assert.match(container.textContent, /Face analysis: In progress/)
  const expected = [...objects, ...(faces ?? []).map(face => ({ ...face, label: 'Face' }))]
  assert.equal(container.querySelectorAll('li').length, expected.length)
  assert.equal(container.querySelectorAll('button[aria-pressed]').length, expected.length ? 1 : 0)
  if (!expected.length) return assert.match(container.textContent, /No faces or objects detected/)
  assert.doesNotMatch(container.textContent, /No (faces|objects)/)
  await act(async () => button('Show on image').click())
  assert.deepEqual(boxes, expected)
  await act(async () => button('Hide boxes').click())
  assert.deepEqual(boxes, [])
})

test('detection summaries show separate tracks, ordered frame details and low-confidence objects', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const frame = (frameIndex, score) => ({ frameIndex, score, box: person.box, timestampMs: frameIndex * 750 })
  const detections = [
    detection({ ...person, label: 'Dog', score: 0.96 }, [frame(0, 0.43), frame(1, 0.96), frame(2, 0.94)]),
    detection({ ...person, label: 'Dog', score: 0.63 }, [frame(2, 0.63)]),
    detection(person), detection(person),
    detection({ ...person, label: 'Bike', score: 0.49 }, [frame(0, 0.49), frame(1, 0.38)]),
  ]
  globalThis.fetch = async () => Response.json({ multiFrame: true, tasks: [
    ['image.object_detection', { detections }],
    ['face.analysis', { detections: [detection({ box: person.box, score: 0.4 }, [frame(3, 0.4)])] }],
  ].map(([task, output]) => ({ task, status: 'completed', jobs: [{ id: task, task, status: 'completed', output, updatedAt: new Date().toISOString() }] })) })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file', onBoxes: () => {} })))
  await act(async () => button('Face & object detection').click())
  assert.match(container.textContent, /Dog96%Detected in 3 frames/)
  assert.match(container.textContent, /Dog63%Detected in 1 frame/)
  assert.match(container.textContent, /Face40%Detected in 1 frame/)
  assert.equal([...container.querySelectorAll('li')].filter(row => row.textContent.startsWith('Person78%')).length, 2)
  const details = [...container.querySelectorAll('details')].find(el => el.querySelector('summary').textContent === 'View frame details')
  assert.equal(details.open, false)
  assert.deepEqual([...details.querySelectorAll('p')].map(el => el.textContent), ['Frame 1 · 0.000 s · 43%', 'Frame 2 · 0.750 s · 96%', 'Frame 3 · 1.500 s · 94%'])
  assert.doesNotMatch(container.textContent, /Bike|Show on image/)
  await act(async () => button('Low-confidence objects (1)').click())
  assert.match(container.textContent, /Bike49%Detected in 2 frames/)
})

test('detection overlay numbers follow visible groups when low-confidence objects are disclosed', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const low = { ...person, label: 'Bike', score: 0.49 }
  const threshold = { ...person, score: 0.5 }
  const task = 'image.object_detection'
  globalThis.fetch = async () => Response.json({ multiFrame: false, tasks: [{ task, status: 'completed', jobs: [
    { id: task, task, status: 'completed', output: { detections: [detection(low), detection(threshold)] }, updatedAt: new Date().toISOString() },
  ] }] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let boxes
  await act(async () => root.render(createElement(FileImageTasks, { fileId: 'file', onBoxes: value => { boxes = value } })))
  await act(async () => button('Face & object detection').click())
  await act(async () => button('Show on image').click())
  assert.deepEqual(boxes, [threshold])
  assert.equal(container.querySelector('li').textContent, '1Person50%')
  await act(async () => button('Low-confidence objects (1)').click())
  assert.deepEqual(boxes, [threshold, low])
  assert.deepEqual([...container.querySelectorAll('li')].map(el => el.textContent), ['1Person50%', '2Bike49%'])
  await act(async () => button('Low-confidence objects (1)').click())
  assert.deepEqual(boxes, [threshold])
})

for (const video of [true, false]) {
  test(`${video ? 'video' : 'animation'} Show buttons follow the timeline across interleaved tracks`, async () => {
    const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
    const { TimedDetectionsProvider, useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
    const frame = (frameIndex, timestampMs) => ({ ...detectedFace, frameIndex, timestampMs })
    const detections = [detection(detectedFace, [frame(3, 9000), frame(0, 0)]),
      detection({ ...detectedFace, score: 0.85 }, [frame(2, 5000), frame(1, 2000)])]
    const task = 'face.analysis'
    globalThis.fetch = async () => Response.json({ multiFrame: true, tasks: [{ task, status: 'completed', jobs: [
      { id: task, task, status: 'completed', output: { detections }, updatedAt: new Date().toISOString() },
    ] }] })
    container = document.createElement('div'); document.body.append(container); root = createRoot(container)
    let observed
    function Observe() { observed = useTimedDetections(); return null }
    await act(async () => root.render(createElement(TimedDetectionsProvider, { playable: true, video },
      createElement(Observe), createElement(FileImageTasks, { fileId: 'file' }))))
    await act(async () => button(video ? 'Face detection' : 'Face & object detection').click())
    const times = []
    for (const show of container.querySelectorAll('button[aria-label^="Show Face at"]')) {
      await act(async () => show.click())
      times.push(observed.seek.timestampMs)
    }
    assert.deepEqual(times, [0, 2000, 5000, 9000])
    assert.deepEqual(observed.markers.map(marker => marker.timestampMs), times)
  })
}

test('playable single-frame results register disclosed markers and Show seeks using frame geometry', async () => {
  const { FileImageTasks } = await vite.ssrLoadModule('/src/modules/ai/file-image-tasks.tsx')
  const { TimedDetectionsProvider, useTimedDetections } = await vite.ssrLoadModule('/src/components/drive/timed-detections.tsx')
  const frame = { frameIndex: 0, timestampMs: 1234, score: 0.8, box: [0.2, 0.3, 0.6, 0.7] }
  const low = { ...frame, score: 0.2 }
  const task = 'image.object_detection'
  globalThis.fetch = async () => Response.json({ multiFrame: false, tasks: [{ task, status: 'completed', jobs: [
    { id: task, task, status: 'completed', output: { detections: [detection(person, [frame]), detection({ ...person, label: 'Bike', score: 0.2 }, [low])] }, updatedAt: new Date().toISOString() },
  ] }] })
  container = document.createElement('div'); document.body.append(container); root = createRoot(container)
  let observed
  function Observe() { observed = useTimedDetections(); return null }
  let staticBoxes
  await act(async () => root.render(createElement(TimedDetectionsProvider, { playable: true, video: false },
    createElement(Observe), createElement(FileImageTasks, { fileId: 'file', onBoxes: value => { staticBoxes = value } }))))
  const expected = { label: 'Person', isFace: false, timestampMs: frame.timestampMs, box: frame.box, score: frame.score }
  assert.equal(button('Face & object detection').getAttribute('aria-expanded'), 'false')
  assert.deepEqual(observed.markers, [expected])

  await act(async () => button('Face & object detection').click())
  assert.match(container.textContent, /Detected in 1 frame/)
  assert.match(container.textContent, /Frame 1 · 1\.234 s · 80%/)
  container.querySelector('details').open = true
  await act(async () => container.querySelector('[aria-label="Show Person at 1.234 s"]').click())
  assert.equal(observed.seek?.timestampMs, frame.timestampMs)
  assert.equal(observed.enabled, true)
  assert.equal(staticBoxes, undefined)
  await act(async () => button('Hide boxes').click())
  assert.equal(observed.enabled, false)
  await act(async () => button('Show boxes').click())
  assert.equal(observed.enabled, true)
  const previousSeek = observed.seek
  await act(async () => button('Hide boxes').click())
  await act(async () => container.querySelector('[aria-label="Show Person at 1.234 s"]').click())
  assert.equal(observed.enabled, true)
  assert.notEqual(observed.seek?.id, previousSeek.id)

  await act(async () => button('Low-confidence objects (1)').click())
  assert.deepEqual(observed.markers, [expected, { ...expected, label: 'Bike', score: low.score }])
  await act(async () => button('Low-confidence objects (1)').click())
  await act(async () => button('Face & object detection').click())
  assert.deepEqual(observed.markers, [expected])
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
