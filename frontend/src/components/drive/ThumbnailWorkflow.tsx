import { useEffect, useLayoutEffect, useRef, useState, type ReactNode } from 'react'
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
  close: () => void
  report: (message: string, error?: boolean) => void
}

function Message({ title, children, cancel, confirm }: {
  title: string; children: ReactNode; cancel: () => void; confirm?: { text: string; run: () => Promise<void> }
}) {
  const dialog = useRef<HTMLDialogElement>(null)
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  useLayoutEffect(() => {
    const modal = dialog.current!
    modal.showModal()
    return () => modal.close()
  }, [])
  return <dialog ref={dialog} aria-label={title} className="m-auto w-[min(360px,92vw)] rounded-2xl border border-line bg-surface p-5 text-left text-sm text-ink backdrop:bg-black/60"
    onCancel={event => { event.preventDefault(); event.stopPropagation(); if (!busy) cancel() }}>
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
  </dialog>
}

export function ThumbnailWorkflow({ fileId, action, frame, close, report }: Props) {
  const [current, setCurrent] = useState<ThumbnailSettings>()
  const [src, setSrc] = useState(frame?.src)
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
      if (action === 'position') {
        // Edit the actual generated thumbnail, not the poster or a different video frame.
        lease = acquireThumbnail(thumbnailPath({ id: fileId, thumbnailVersion: settings.thumbnailVersion }), 'visible')
        const image = await lease.ready
        if (signal.aborted) return
        setSrc(image)
        void lease.invalidated.then(() => { if (!signal.aborted) close() })
      }
      setCurrent(settings)
    }
    void load().catch(() => { if (!signal.aborted) setError('Could not load the thumbnail. Please try again.') })
    return () => { request.abort(); unsubscribe(); lease?.release() }
  }, [fileId, action, close, report])

  async function save(x: number, y: number) {
    if (!current || !controller.current) return
    const signal = controller.current.signal
    await saveThumbnailSettings(fileId, current, { x, y, timestampMs: action === 'restore' ? null : frame?.timestampMs }, signal, report)
    if (!signal.aborted) close()
  }
  if (error || !current) return <Message title="Thumbnail" cancel={close}>{error || 'Loading thumbnail…'}</Message>
  if (action === 'restore') return <Message title="Restore automatic thumbnail?" cancel={close}
    confirm={{ text: 'Restore', run: () => save(.5, .5) }}>
    This discards your selected frame and resets the thumbnail position to the center.
  </Message>
  if (!src && frame) return <Message title="Use this frame as thumbnail?" cancel={close}
    confirm={{ text: 'Save frame', run: () => save(current.x, current.y) }}>
    The browser cannot preview this frame. The server will extract it at {(frame.timestampMs / 1000).toFixed(3)} seconds. You can reposition it afterward.
  </Message>
  if (!src) return <Message title="Frame unavailable" cancel={close}>Wait for the video to load and try again.</Message>
  return <ThumbnailEditor src={src} initialX={current.x} initialY={current.y} timestampMs={frame?.timestampMs}
    onCancel={close} onSave={save} />
}
