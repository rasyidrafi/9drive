import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const origin = 'https://9drive.test'
const file = {
  name: 'Budget.xlsx', mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  sizeBytes: '1024', createdAt: '2026-01-01T00:00:00Z',
}
let dom, vite, createElement, act, createRoot, createMemoryRouter, RouterProvider, PublicFilePage
let root, container

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  // Keep jsdom's default subresource loading disabled, even after mounting the viewer.
  dom = new JSDOM('<!doctype html><html><body></body></html>', { url: `${origin}/public/files/first` })
  Object.assign(globalThis, { window: dom.window, document: dom.window.document,
    HTMLElement: dom.window.HTMLElement, IS_REACT_ACT_ENVIRONMENT: true })
  ;({ createElement, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ createMemoryRouter } = await import('react-router'))
  ;({ RouterProvider } = await import('react-router/dom'))
  vite = await createServer({ configFile: false, envFile: false,
    define: { 'import.meta.env.VITE_API_URL': JSON.stringify('/api') },
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  ;({ PublicFilePage } = await vite.ssrLoadModule('/src/pages/PublicFilePage.tsx'))
})

afterEach(async () => {
  if (root) await act(async () => root.unmount())
  root = undefined
  container?.remove()
})
afterAll(async () => { await vite?.close(); dom?.window.close() })

async function render({ embed = false, responses } = {}) {
  const requests = []
  spyOn(globalThis, 'fetch').mockImplementation(async input => {
    requests.push(String(input))
    const token = /^\/api\/public\/files\/([^/]+)$/.exec(String(input))?.[1]
    const response = responses?.get(token)
    return response ? response() : Response.json({ code: 'NOT_FOUND', message: 'Not found' }, { status: 404 })
  })
  const suffix = embed ? '/embed' : ''
  const router = createMemoryRouter([
    { path: `/public/files/:token${suffix}`, element: createElement(PublicFilePage, { embed }) },
  ], { initialEntries: [`/public/files/first${suffix}`] })
  container = document.createElement('div')
  document.body.append(container)
  root = createRoot(container)
  await act(async () => root.render(createElement(RouterProvider, { router })))
  return { router, requests }
}

const button = label => [...container.querySelectorAll('button')].find(node => node.textContent.trim() === label)
const officeConsent = () => button('Load Office preview')
const frame = () => container.querySelector('iframe')
const officeFile = () => Response.json({ file })

function assertFirstDownload() {
  const links = container.querySelectorAll('a[download]')
  assert.equal(links.length, 1)
  assert.equal(links[0].textContent.trim(), 'Download')
  assert.equal(links[0].getAttribute('href'), '/api/public/files/first/download')
  assert.equal(links[0].getAttribute('referrerpolicy'), 'no-referrer')
}

test('Office viewer receives the absolute preview URL only after explicit opt-in', async () => {
  const { requests } = await render({ embed: true, responses: new Map([['first', officeFile]]) })
  assert.match(container.textContent, /Microsoft’s viewer access the shared file/)
  assert.ok(!frame(), 'Office preview must not mount before consent')
  assert.ok(container.querySelector('a[download][href="/api/public/files/first/download"]'))
  assert.ok(officeConsent())
  await act(async () => officeConsent().click())

  assert.ok(frame())
  const viewerUrl = new URL(frame().src)
  assert.equal(viewerUrl.origin, 'https://view.officeapps.live.com')
  assert.equal(viewerUrl.searchParams.get('src'), `${origin}/api/public/files/first/preview`)
  assert.equal(frame().getAttribute('referrerpolicy'), 'no-referrer')
  assert.equal(frame().getAttribute('sandbox'), 'allow-scripts allow-same-origin')
  assertFirstDownload()
  assert.deepEqual(requests, ['/api/public/files/first'])
})

test('an embedded PDF renders its preview and a download without a probe request', async () => {
  const pdf = { ...file, name: 'Budget.pdf', mimeType: 'application/pdf' }
  const { requests } = await render({ embed: true, responses: new Map([
    ['first', () => Response.json({ file: pdf })],
  ]) })
  assert.equal(frame()?.getAttribute('src'), '/api/public/files/first/preview')
  assert.equal(frame().title, pdf.name)
  assertFirstDownload()
  assert.deepEqual(requests, ['/api/public/files/first'])
})

test('navigating to a different public token requires fresh Office consent', async () => {
  const secondFile = { ...file, name: 'Forecast.xlsx' }
  const { router } = await render({ responses: new Map([
    ['first', officeFile], ['second', () => Response.json({ file: secondFile })],
  ]) })
  await act(async () => officeConsent().click())
  assert.ok(frame())
  assertFirstDownload()
  await act(async () => router.navigate('/public/files/second'))
  assert.equal(container.querySelector('h1')?.textContent, secondFile.name)
  assert.ok(!frame(), 'Consent must not carry over to a different token')
  assert.ok(officeConsent())

  await act(async () => officeConsent().click())
  assert.equal(new URL(frame().src).searchParams.get('src'), `${origin}/api/public/files/second/preview`)
})

test('unavailable shared link shows recovery and can retry after a failed request', async () => {
  let available = false
  const { requests } = await render({ responses: new Map([
    ['first', () => available ? officeFile() : Response.json({ code: 'NOT_FOUND', message: 'Not found' }, { status: 404 })],
  ]) })
  assert.equal(container.querySelector('h1')?.textContent, 'Shared file unavailable')
  assert.match(container.querySelector('[role="alert"]')?.textContent ?? '', /Unable to open this link/)
  assert.ok(!frame())
  assert.ok(!container.querySelector('a[download]'))
  assert.ok(button('Try again'))

  available = true
  await act(async () => button('Try again').click())
  assert.equal(container.querySelector('h1')?.textContent, file.name)
  assert.ok(officeConsent())
  assert.ok(!frame())
  assert.deepEqual(requests, ['/api/public/files/first', '/api/public/files/first'])
})

test('an unsupported embedded preview offers a no-referrer download fallback', async () => {
  await render({ embed: true, responses: new Map([
    ['first', () => Response.json({ file: { ...file, name: 'Archive.zip', mimeType: 'application/zip' } })],
  ]) })
  assert.ok(!frame(), 'Unsupported files must not open an iframe')
  assert.match(container.textContent, /Preview unavailable/)
  const download = container.querySelector('a[download]')
  assert.equal(download?.getAttribute('href'), '/api/public/files/first/download')
  assert.equal(download?.getAttribute('referrerpolicy'), 'no-referrer')
})

afterEach(() => mock.restore())
