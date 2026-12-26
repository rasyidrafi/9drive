import type { ReactNode } from 'react'

// Unit tests exercise session logic without layout APIs; the browser suite
// requires the real Video.js skin and drives its playback controls.
export const Video = 'video'
export function usePlayer() { return undefined }
export function VideoPlayer({ children }: { children: ReactNode }) { return <>{children}</> }
export function VideoSkin({ children }: { children: ReactNode }) {
  if (window.__failSkin) throw new Error('Skin unavailable')
  return <div className="video-skin">{children}<div className="media-time-slider" /><div className="video-controls-primary" /></div>
}
