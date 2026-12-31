import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

async function mountPlayer() {
  process.env.NODE_ENV = 'development'
  const dom = new JSDOM('<!doctype html><body></body>', { url: 'https://drive.test/' })
  for (const key of ['window', 'document', 'HTMLElement']) globalThis[key] = dom.window[key]
  globalThis.IS_REACT_ACT_ENVIRONMENT = true
  const order = []
  window.__playerCleanup = order
  dom.window.HTMLMediaElement.prototype.pause = function () { order.push('pause') }
  dom.window.HTMLMediaElement.prototype.load = function () { order.push('load') }
  const { createElement, act } = await import('react')
  const { createRoot } = await import('react-dom/client')
  const vite = await createServer({ configFile: false, envFile: false,
    resolve: { alias: { '@': new URL('../src', import.meta.url).pathname } },
    plugins: [{ name: 'cleanup-player', enforce: 'pre',
      resolveId(id, importer) { if (id === './VideoPlayer' && importer?.endsWith('/SharedVideoPlayer.tsx')) return '\0cleanup-player' },
      load(id) { if (id === '\0cleanup-player') return `import { createElement, useEffect, useRef } from 'react'
        export default function Player({ title }) {
          if (title === 'Broken') throw new Error('Test player unavailable')
          return createElement(Cleanup)
        }
        function Cleanup() {
          const ref = useRef(null)
          useEffect(() => { const video = ref.current; return () => window.__playerCleanup.push('save:' + video.currentTime) }, [])
          return createElement('video', { ref, src: '/preview/token' })
        }` },
    }],
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true },
  })
  const { SharedVideoPlayer } = await vite.ssrLoadModule('/src/components/drive/SharedVideoPlayer.tsx')
  const container = document.body.appendChild(document.createElement('div'))
  const root = createRoot(container)
  let mounted = false
  const unmount = async () => { if (mounted) await act(async () => root.unmount()); mounted = false }
  onTestFinished(async () => { await unmount(); await vite.close(); dom.window.close() })
  const render = async props => {
    mounted = true
    await act(async () => root.render(createElement(SharedVideoPlayer, { src: '/preview/token', title: 'Video', ...props })))
    for (let i = 0; i < 20 && container.querySelector('.shared-video-loading'); i++) await act(async () => new Promise(resolve => setTimeout(resolve, 5)))
  }
  return { container, render, order, unmount }
}

test('shared player saves position before clearing video resources on unmount', async () => {
  const { container, render, order, unmount } = await mountPlayer()
  await render()
  const video = container.querySelector('video')
  assert.ok(video)
  video.currentTime = 37
  await unmount()
  assert.deepEqual(order, ['save:37', 'pause', 'load'])
  assert.equal(video.hasAttribute('src'), false)
})

test('shared player error fallback has no footer and cannot load unpublished media', async () => {
  const { container, render } = await mountPlayer()
  const originalError = console.error
  console.error = () => {} // React reports errors caught by an error boundary.
  try {
    const props = { title: 'Broken', remux: 'preview.mp4' }
    await render({ ...props, manifestState: 'pending' })
    assert.match(container.querySelector('[role="status"]').textContent, /Video is preparing/)
    assert.ok(container.querySelector('video, button, .folio-video-tools') === null)
    await render({ ...props, manifestState: 'ready' })
    assert.ok(container.querySelector('video')?.controls)
    assert.equal(container.querySelector('video').getAttribute('src'), '/preview/token/preview.mp4')
    assert.ok(container.querySelector('button, .folio-video-tools') === null)
    await render({ ...props, manifestState: 'pending' })
    assert.ok(container.querySelector('video, button, .folio-video-tools') === null)
  } finally { console.error = originalError }
})
