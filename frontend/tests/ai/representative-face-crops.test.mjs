import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, onTestFinished, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { act, createElement } from 'react'
import { createServer } from 'vite'

let vite, createRoot
const initial = {}

beforeAll(async () => {
  const { window } = new JSDOM()
  Object.assign(initial, { window: globalThis.window, document: globalThis.document })
  Object.assign(globalThis, { window, document: window.document })
  try {
    ;({ createRoot } = await import('react-dom/client'))
  } finally {
    window.close()
    Object.assign(globalThis, initial)
  }
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})
afterAll(() => vite?.close())
afterEach(() => mock.restore())

function setupDom() {
  const { window } = new JSDOM('<div id="root"></div>', { url: 'https://example.test/' })
  const previous = {
    window: globalThis.window,
    document: globalThis.document,
    IS_REACT_ACT_ENVIRONMENT: globalThis.IS_REACT_ACT_ENVIRONMENT,
  }
  Object.assign(globalThis, { window, document: window.document, IS_REACT_ACT_ENVIRONMENT: true })
  const root = createRoot(window.document.getElementById('root'))
  onTestFinished(async () => {
    await act(async () => root.unmount())
    Object.assign(globalThis, previous)
    window.close()
  })
  return { window, root }
}

test('only the representative face crop omits the frame while other and legacy crops keep it', async () => {
  const cache = await vite.ssrLoadModule('/src/lib/thumbnail-cache.ts')
  const requests = []
  spyOn(cache, 'acquirePeopleThumbnail').mockImplementation(path => {
    requests.push(path)
    const url = `blob:face-${requests.length}`
    return { url, ready: Promise.resolve(url), invalidated: new Promise(() => {}), release() {}, promote() {} }
  })
  const { DetectionDetails } = await vite.ssrLoadModule('/src/modules/ai/file-detection-details.tsx')
  const { window, root } = setupDom()
  const person = (fields) => ({
    personId: 'person-a', name: 'Ada', profileId: 'model-a', revision: 1, ignored: false, ...fields,
  })
  const representative = person({ id: 'rep', representativeFrameIndex: 2 })
  const legacy = person({ id: 'legacy', personId: 'person-b', name: 'Grace' })
  const ignored = person({ id: 'ignored', personId: null, name: null, ignored: true, representativeFrameIndex: 2 })
  const box = [0.1, 0.1, 0.5, 0.5]
  const groups = [{
    box: { label: 'Face', score: 0.9, box },
    isFace: true,
    frames: [
      { frameIndex: 1, timestampMs: 1000, score: 0.9, box, person: representative },
      { frameIndex: 2, timestampMs: 2000, score: 0.9, box, person: representative },
      { frameIndex: 3, timestampMs: 3000, score: 0.9, box, person: representative },
      { frameIndex: 4, timestampMs: 4000, score: 0.9, box, person: legacy },
      { frameIndex: 5, timestampMs: 5000, score: 0.9, box, person: ignored },
    ],
  }]
  await act(async () => root.render(createElement(DetectionDetails, {
    groups, multiFrame: true, showing: false, activate() {}, onChange() {}, refreshing: false,
  })))
  assert.deepEqual(requests, [
    '/system/ai/people/faces/rep/thumbnail?frame=1',
    '/system/ai/people/faces/rep/thumbnail',
    '/system/ai/people/faces/rep/thumbnail?frame=3',
    '/system/ai/people/faces/legacy/thumbnail?frame=4',
  ])
  assert.ok(window.document.querySelector('[role="img"][aria-label="Ignored face"]'))
})
