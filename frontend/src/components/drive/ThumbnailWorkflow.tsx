import { useEffect, useRef, useState, type ReactNode } from 'react'
import { onSessionChange } from '@/lib/auth'
import { acquireThumbnail, type ThumbnailLease } from '@/lib/thumbnail-cache'
import { thumbnailPath } from '@/lib/thumbnail-policy'
import { getThumbnailSettings, saveThumbnailSettings, watchThumbnail, type ThumbnailSettings } from '@/lib/thumbnail-settings'
import type { ThumbnailAction, ThumbnailFrame } from './video-thumbnail'
import { ThumbnailEditor } from './ThumbnailEditor'

export type ThumbnailRequest = {
  action: ThumbnailAction
  frame?: ThumbnailFrame
}

type Props = ThumbnailRequest & {
  fileId: string
  imageSrc?: string
  onSaving: (saving: boolean) => void
  close: () => void
  report: (message: string, error?: boolean) => void
}

function Message({ title, children, cancel, confirm }: {
  title: string; children: ReactNode; cancel: () => void; confirm?: { text: string; run: () => Promise<void> }
}) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  return <div className="text-sm">
    <h3 className="font-semibold">{title}</h3>
    <p className="mt-2 text-dim">{children}</p>
    {failed && <p role="alert" className="mt-2 text-danger">Could not save the thumbnail. Try again.</p>}
    <div className="mt-4 flex justify-end gap-3">
      <button type="button" disabled={busy} onClick={cancel}>{confirm ? 'Cancel' : 'Close'}</button>
      {confirm && <button type="button" className="rounded-lg bg-primary px-3 py-2 text-white" disabled={busy}
        onClick={async () => {
          setBusy(true)
          try { await confirm.run() } catch { setFailed(true); setBusy(false) }
        }}>{busy ? 'Saving…' : confirm.text}</button>}
    </div>
  </div>
}

export function ThumbnailWorkflow({ fileId, action, frame, close, report, imageSrc, onSaving }: Props) {
  const [current, setCurrent] = useState<ThumbnailSettings>()
  // Pin the source while dragging: a later progressive image decode must not reset the frame.
  const [thumbnail, setThumbnail] = useState(imageSrc)
  const src = action === 'position' ? thumbnail : frame?.src
  const [needsThumbnail] = useState(action === 'position' && !imageSrc)
  const [error, setError] = useState('')
  const controller = useRef<AbortController | null>(null)
  useEffect(() => {
    const request = new AbortController()
    controller.current = request
    const { signal } = request
    let lease: ThumbnailLease | undefined
    const unsubscribe = onSessionChange(() => { request.abort(); close() })
    async function load() {
      const settings = await getThumbnailSettings(fileId, signal)
      if (signal.aborted) return
      if (settings.status === 'pending' && action === 'position') {
        watchThumbnail(fileId, settings, report)
        setError('Your new frame is still being prepared. Reposition it after processing finishes.')
        return
      }
      if (needsThumbnail) {
        // Edit the actual generated thumbnail, not the poster or a different video frame.
        lease = acquireThumbnail(thumbnailPath({ id: fileId, thumbnailVersion: settings.thumbnailVersion }), 'visible')
        const image = await lease.ready
        if (signal.aborted) return
        setThumbnail(image)
        void lease.invalidated.then(() => { if (!signal.aborted) close() })
      }
      setCurrent(settings)
    }
    void load().catch(() => { if (!signal.aborted) setError('Could not load the thumbnail. Please try again.') })
    return () => { request.abort(); unsubscribe(); lease?.release() }
  }, [fileId, action, close, report, needsThumbnail])

  async function save(x: number, y: number) {
    if (!current || !controller.current) return
    const signal = controller.current.signal
    onSaving(true)
    try {
      await saveThumbnailSettings(fileId, current, { x, y, timestampMs: action === 'restore' ? null : frame?.timestampMs }, signal, report)
      if (!signal.aborted) close()
    } finally { if (!signal.aborted) onSaving(false) }
  }
  let message: ReactNode
  if (error) message = <Message title="Thumbnail unavailable" cancel={close}>{error}</Message>
  else if (current && action === 'restore') {
    message = <Message title="Restore automatic thumbnail?" cancel={close}
      confirm={{ text: 'Restore', run: () => save(.5, .5) }}>
      This discards your selected frame and resets the thumbnail position to the center.
    </Message>
  } else if (current && !src && frame) {
    message = <Message title="Use this frame as thumbnail?" cancel={close}
      confirm={{ text: 'Save frame', run: () => save(current.x, current.y) }}>
      The browser cannot preview this frame. The server will extract it at {(frame.timestampMs / 1000).toFixed(3)} seconds. You can reposition it afterward.
    </Message>
  } else if (current && !src) {
    message = <Message title="Frame unavailable" cancel={close}>Wait for the video to load and try again.</Message>
  }
  // Keep the same drawer for the entire edit, including fetch, decode and error states.
  return <ThumbnailEditor src={current ? src : undefined} initialX={current?.x ?? .5} initialY={current?.y ?? .5}
    timestampMs={frame?.timestampMs} message={message} onCancel={close} onSave={save} />
}
