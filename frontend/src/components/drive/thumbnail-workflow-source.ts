import { useLayoutEffect, useRef, useState } from 'react'
import { onSessionChange } from '@/lib/auth'
import { acquireThumbnail } from '@/lib/thumbnail-cache'
import { thumbnailPath } from '@/lib/thumbnail-policy'
import {
  getThumbnailSettings,
  watchThumbnail,
  type ThumbnailSettings,
} from '@/lib/thumbnail-settings'
import type { ThumbnailAction } from './video-thumbnail'

type SourceRequest = {
  fileId: string
  action: ThumbnailAction
  pinnedImage?: string
  close: () => void
  report: (message: string, error?: boolean) => void
}

export type ReadyThumbnailSource = {
  settings: ThumbnailSettings
  signal: AbortSignal
  src?: string
}
type Source = ReadyThumbnailSource | { error: string; signal: AbortSignal }

function subscribeToSource(
  { fileId, action, pinnedImage, close, report }: SourceRequest,
  publish: (source: Source) => void,
) {
  const request = new AbortController()
  const { signal } = request
  let lease: ReturnType<typeof acquireThumbnail> | undefined
  function invalidate() {
    if (signal.aborted) return
    request.abort()
    lease?.release()
    lease = undefined
    close()
  }
  const unsubscribe = onSessionChange(invalidate)
  function receiveSettings(settings: ThumbnailSettings) {
    if (signal.aborted) return
    if (action === 'position' && settings.status === 'pending') {
      watchThumbnail({ id: fileId, previous: settings, report })
      publish({
        signal,
        error: 'Your new frame is still being prepared. Reposition it after processing finishes.',
      })
      return
    }
    if (action !== 'position' || (pinnedImage !== undefined && pinnedImage !== '')) {
      publish({ settings, signal, src: pinnedImage })
      return
    }
    lease = acquireThumbnail(
      thumbnailPath({ id: fileId, thumbnailVersion: settings.thumbnailVersion }),
      'visible',
    )
    void lease.invalidated.then(invalidate)
    return lease.ready.then((src) => {
      if (!signal.aborted) publish({ settings, signal, src })
    })
  }
  void getThumbnailSettings(fileId, signal)
    .then(receiveSettings)
    .catch(() => {
      if (!signal.aborted)
        publish({ signal, error: 'Could not load the thumbnail. Please try again.' })
    })
  return () => {
    request.abort()
    unsubscribe()
    lease?.release()
  }
}

export function useThumbnailWorkflowSource({
  fileId,
  action,
  pinnedImage,
  close,
  report,
}: SourceRequest) {
  // WHY: A progressive image decode must not replace the editor's active source while dragging.
  const initialImage = useRef(pinnedImage)
  const [source, setSource] = useState<Source>()
  useLayoutEffect(
    () =>
      subscribeToSource(
        { fileId, action, pinnedImage: initialImage.current, close, report },
        setSource,
      ),
    [fileId, action, close, report],
  )
  return source?.signal.aborted ? undefined : source
}
