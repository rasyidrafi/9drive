import { useState, type ReactNode } from 'react'
import { saveThumbnailSettings, type ThumbnailSettings } from '@/lib/thumbnail-settings'
import type { ThumbnailAction, ThumbnailFrame } from './video-thumbnail'
import { ThumbnailEditor } from './ThumbnailEditor'
import { type ReadyThumbnailSource, useThumbnailWorkflowSource } from './thumbnail-workflow-source'

const centerPosition = .5
const defaultPosition = { 'x': centerPosition, 'y': centerPosition }
const millisecondsPerSecond = 1000
const timestampDecimalPlaces = 3

export type ThumbnailRequest = {
  action: ThumbnailAction
  frame?: ThumbnailFrame
}

type Props = ThumbnailRequest & {
  fileId: string
  imageSrc?: string
  isAnimatedImage?: boolean
  onSaving: (saving: boolean) => void
  close: () => void
  report: (message: string, error?: boolean) => void
}

function Message({ title, children, cancel, confirm }: {
  title: string; children: ReactNode; cancel: () => void; confirm?: { text: string; run: () => Promise<void> }
}) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  async function submit() {
    if (!confirm) return
    setBusy(true)
    try { await confirm.run() } catch { setFailed(true); setBusy(false) }
  }
  return <div className="text-sm">
    <h3 className="font-semibold">{title}</h3>
    <p className="mt-2 text-dim">{children}</p>
    {failed && <p role="alert" className="mt-2 text-danger">Could not save the thumbnail. Try again.</p>}
    <div className="mt-4 flex justify-end gap-3">
      <button type="button" disabled={busy} onClick={cancel}>{confirm ? 'Cancel' : 'Close'}</button>
      {confirm && <button type="button" className="rounded-lg bg-primary px-3 py-2 text-white" disabled={busy}
        onClick={() => void submit()}>{busy ? 'Saving…' : confirm.text}</button>}
    </div>
  </div>
}

export function ThumbnailWorkflow(props: Props) {
  const key = JSON.stringify([props.fileId, props.action, props.frame?.timestampMs, props.isAnimatedImage])
  return <ThumbnailEdit key={key} {...props} />
}

async function saveEdit({ fileId, action, frame, close, report, onSaving }: Props, {
  ready, positionX, positionY,
}: { ready?: ReadyThumbnailSource; positionX: number; positionY: number }) {
  if (!ready || ready.signal.aborted) return
  const { signal, settings } = ready
  const stopSaving = () => onSaving(false)
  signal.addEventListener('abort', stopSaving, { once: true })
  onSaving(true)
  try {
    await saveThumbnailSettings({
      id: fileId,
      previous: settings,
      value: { 'x': positionX, 'y': positionY, timestampMs: action === 'restore' ? null : frame?.timestampMs },
      signal,
      report,
    })
    if (!signal.aborted) close()
  } finally {
    signal.removeEventListener('abort', stopSaving)
    if (!signal.aborted) stopSaving()
  }
}

function ThumbnailEdit(props: Props) {
  const { fileId, action, frame, close, report, imageSrc, isAnimatedImage } = props
  const pinnedImage = isAnimatedImage ? undefined : imageSrc
  const source = useThumbnailWorkflowSource({ fileId, action, pinnedImage, close, report })
  const ready = source && 'settings' in source ? source : undefined
  const src = ready && (action === 'position' ? ready.src : frame?.src)
  const position = ready?.settings ?? defaultPosition
  const save = (positionX: number, positionY: number) => saveEdit(props, { ready, positionX, positionY })
  const message = getEditMessage(source, { action, frame, src, close, save })
  return <ThumbnailEditor src={src} initialX={position.x} initialY={position.y}
    timestampMs={frame?.timestampMs} message={message} onCancel={close} onSave={save} />
}

function getEditMessage(source: ReturnType<typeof useThumbnailWorkflowSource>, { action, frame, src, close, save }: ThumbnailRequest & {
  src?: string; close: Props['close']; save: (positionX: number, positionY: number) => Promise<void>
}) {
  if (!source) return null
  if ('error' in source) return <Message title="Thumbnail unavailable" cancel={close}>{source.error}</Message>
  const current: ThumbnailSettings = source.settings
  if (action === 'restore') {
    return <Message title="Restore automatic thumbnail?" cancel={close}
      confirm={{ text: 'Restore', run: () => save(centerPosition, centerPosition) }}>
      This discards your selected frame and resets the thumbnail position to the center.
    </Message>
  }
  if (src !== undefined && src !== '') return null
  if (frame) {
    return <Message title="Use this frame as thumbnail?" cancel={close}
      confirm={{ text: 'Save frame', run: () => save(current.x, current.y) }}>
      The browser cannot preview this frame. The server will extract it at {(frame.timestampMs / millisecondsPerSecond).toFixed(timestampDecimalPlaces)} seconds. You can reposition it afterward.
    </Message>
  }
  if (action === 'position') {
    return <Message title="Thumbnail unavailable" cancel={close}>Could not load the thumbnail. Please try again.</Message>
  }
  return <Message title="Frame unavailable" cancel={close}>Wait for the media to load and try again.</Message>
}
