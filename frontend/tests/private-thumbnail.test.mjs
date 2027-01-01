import assert from 'node:assert/strict'
import { afterAll, beforeAll, test } from 'bun:test'
import { readFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'
import { createServer } from 'vite'

const sourcePath = fileURLToPath(new URL('../src/components/ui/private-thumbnail.tsx', import.meta.url))
const observationPath = fileURLToPath(
  new URL('../src/components/ui/private-thumbnail-observation.ts', import.meta.url),
)
const leasePath = fileURLToPath(
  new URL('../src/components/ui/private-thumbnail-lease.ts', import.meta.url),
)
let vite

beforeAll(async () => {
  vite = await createServer({
    configFile: false,
    envFile: false,
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
})
afterAll(() => vite?.close())

test('thumbnail observation distinguishes visible, near prefetch and far tiles', async () => {
  const { thumbnailObservation } = await vite.ssrLoadModule(
    '/src/components/ui/private-thumbnail-observation.ts',
  )
  const viewport = { width: 1000, height: 800 }
  const rect = (top, left, width = 100, height = 100) => ({
    top, bottom: top + height, left, right: left + width, width, height,
  })
  assert.equal(thumbnailObservation(rect(100, 100), viewport), 'visible')
  assert.equal(thumbnailObservation(rect(900, 100), viewport), 'prefetch')
  assert.equal(thumbnailObservation(rect(-250, 100), viewport), 'prefetch')
  assert.equal(thumbnailObservation(rect(1100, 100), viewport), 'none')
  assert.equal(thumbnailObservation(rect(-400, 100), viewport), 'none')
  assert.equal(thumbnailObservation(rect(100, 1100), viewport), 'prefetch')
  assert.equal(thumbnailObservation(rect(100, 1300), viewport), 'none')
  assert.equal(thumbnailObservation(rect(900, 100), { ...viewport, margin: 50 }), 'none')
  assert.equal(thumbnailObservation(rect(0, 0, 0, 0), viewport), 'none')
})

test('initial render reserves the thumbnail box without showing fallback artwork early', async () => {
  const { PrivateThumbnail } = await vite.ssrLoadModule('/src/components/ui/private-thumbnail.tsx')
  const html = renderToStaticMarkup(createElement(PrivateThumbnail, {
    path: '/files/photo/thumbnail?v=revision',
    alt: 'Photo',
    fallback: createElement('span', null, 'fallback artwork'),
  }))
  assert.match(html, /class="private-thumbnail"/)
  assert.match(html, /data-ready="false"/)
  assert.match(html, /<img[^>]*alt="Photo"/)
  assert.match(html, /decoding="async"/)
  assert.match(html, /skeleton-thumbnail/)
  assert.doesNotMatch(html, /fallback artwork/)
})

test('consumer uses cache leases, promotes visible tiles, releases safely and keeps one stable box', async () => {
  const [source, lease, observation] = await Promise.all(
    [sourcePath, leasePath, observationPath].map((path) => readFile(path, 'utf8')),
  )
  assert.match(lease, /from '@\/lib\/thumbnail-cache'/)
  assert.match(lease, /acquireThumbnail\(/)
  assert.match(lease, /lease\.promote\(\)/)
  assert.match(lease, /next\.invalidated\.then\(/)
  assert.match(lease, /this\.acquire\(retryPriority\)/)
  assert.match(lease, /next\.url !== resolved/)
  assert.match(source, /removeAttribute\('src'\)/)
  assert.match(lease, /current\?\.release\(\)/)
  assert.match(source, /return <Tile key=\{props\.path\}/)
  assert.match(lease, /const url = next\.url[\s\S]*if \(warm\) this\.display\.show\(url, true\)/)
  assert.match(observation, /rootMargin: `\$\{NEAR_MARGIN\}px`/)
  assert.match(
    source,
    /<span ref=\{root\} className="private-thumbnail" data-ready=\{phase === 'ready'\}>[\s\S]*phase === 'failed' \? \(\s+fallback/,
  )
  assert.doesNotMatch(source + lease + observation, /requestThumbnail|createThumbnailQueue|revokeObjectURL/)
})
