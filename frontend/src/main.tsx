import '@fontsource-variable/geist/index.css'
import '@fontsource-variable/source-serif-4/index.css'
import { StrictMode } from 'react'
import { createRoot } from 'react-dom/client'
import { BrowserRouter } from 'react-router-dom'
import App from './App'
import './style.css'
import './layouts/window-overlay.css'
import { watchWindowOverlay } from './layouts/window-overlay'
import { watchThumbnailSession } from './lib/thumbnail-session'

const stopThumbnails = watchThumbnailSession()
if (import.meta.hot) import.meta.hot.dispose(stopThumbnails)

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
  }).catch(() => {})
}
if (import.meta.hot) import.meta.hot.dispose(() => {
  mediaMetricsDisposed = true
  stopMediaMetrics?.()
})

const stopOverlay = watchWindowOverlay()
if (import.meta.hot) import.meta.hot.dispose(stopOverlay)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
