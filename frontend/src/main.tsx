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

const stopOverlay = watchWindowOverlay()
if (import.meta.hot) import.meta.hot.dispose(stopOverlay)

createRoot(document.getElementById('root')!).render(
  <StrictMode>
    <BrowserRouter>
      <App />
    </BrowserRouter>
  </StrictMode>,
)
