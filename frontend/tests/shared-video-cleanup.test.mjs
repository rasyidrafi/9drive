import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

test('shared player saves position before clearing video resources on unmount', async () => {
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
        export default function Player() {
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
  onTestFinished(async () => { await vite.close(); dom.window.close() })
  await act(async () => { root.render(createElement(SharedVideoPlayer, { src: '/preview/token', title: 'Video' })) })
  for (let i = 0; i < 20 && !container.querySelector('video'); i++) await act(async () => new Promise(resolve => setTimeout(resolve, 5)))
  const video = container.querySelector('video')
  assert.ok(video)
  video.currentTime = 37
  await act(async () => root.unmount())
  assert.deepEqual(order, ['save:37', 'pause', 'load'])
  assert.equal(video.hasAttribute('src'), false)
})
