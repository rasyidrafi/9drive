import '@fontsource-variable/geist/index.css'
import '@fontsource-variable/source-serif-4/index.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router'
import App from './App'
import './style.css'
import './layouts/window-overlay.css'
import { watchWindowOverlay } from './layouts/window-overlay'
import { removeLegacyCredentials } from './lib/auth'
import { registerServiceWorker } from './lib/service-worker-updates'
import { watchThumbnailSession } from './lib/thumbnail-session'

try {
  removeLegacyCredentials()
} catch {
  // WHY: Public links do not require browser storage.
}
const stopThumbnails = watchThumbnailSession()
if (import.meta.hot) import.meta.hot.dispose(stopThumbnails)

const stopServiceWorker = registerServiceWorker()
if (import.meta.hot) import.meta.hot.dispose(stopServiceWorker)

let stopMediaMetrics: (() => void) | undefined
let mediaMetricsDisposed = false
const mediaMetricsOptIn = (() => {
  try {
    if (import.meta.env.VITE_MEDIA_METRICS === '1' || import.meta.env.VITE_MEDIA_METRICS === 'true') return true
    const stored = localStorage.getItem('9drive:media-metrics')
    if (stored === '1' || stored === 'true' || stored === 'on') return true
    const flag = new URLSearchParams(location.search).get('media-metrics')
    return flag !== null && flag !== '0' && flag !== 'false'
  } catch { return false }
})()
if (mediaMetricsOptIn) {
  void import('./lib/media-metrics').then(({ watchMediaMetrics }) => {
    if (!mediaMetricsDisposed) stopMediaMetrics = watchMediaMetrics()
  }).catch(() => undefined)
}
if (import.meta.hot) import.meta.hot.dispose(() => {
  mediaMetricsDisposed = true
  stopMediaMetrics?.()
})

const stopOverlay = watchWindowOverlay()
if (import.meta.hot) import.meta.hot.dispose(stopOverlay)

const root = document.getElementById('root')
if (!root) throw new Error('Missing application root')

createRoot(root).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
