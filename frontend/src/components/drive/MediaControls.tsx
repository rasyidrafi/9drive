import type { ComponentPropsWithRef, ReactNode } from 'react'
import { VideoPlayer, VideoSkin, Video } from '@videojs/react/video'
import '@videojs/react/video/skin.css'
import { Download } from 'lucide-react'

/** Video.js owns the native element and controls. The session owns its source and HLS engine. */
export default function MediaControls({ video, title, downloadUrl, children }: {
  video: ComponentPropsWithRef<'video'>; title: string; downloadUrl: string; children: ReactNode
}) {
  return <VideoPlayer>
    <VideoSkin className="folio-video-media" aria-label={title}>
      <Video {...video} />
      <div className="folio-video-actions">
        {children}
        <a href={downloadUrl} download={title} aria-label="Download original" title="Download original" referrerPolicy="no-referrer">
          <Download size={17} aria-hidden="true" />
        </a>
      </div>
    </VideoSkin>
  </VideoPlayer>
}
