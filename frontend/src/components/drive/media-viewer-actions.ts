import { useCallback, useState } from 'react'
import { apiBlob } from '@/lib/api'
import { saveDownload } from '@/lib/save-download'
import type { Media, Notify } from './media-viewer-types'

export function useStarAction({
  starred,
  onStar,
  notify,
}: {
  starred: boolean | undefined
  onStar: () => Promise<boolean>
  notify: Notify
}) {
  const [saving, setSaving] = useState(false)
  async function favorite() {
    if (saving || starred === undefined) return
    setSaving(true)
    try {
      if (await onStar()) notify(starred ? 'Removed from Starred' : 'Added to Starred')
      else notify('Could not update star. Try again.', true)
    } catch {
      notify('Could not update star. Try again.', true)
    } finally {
      setSaving(false)
    }
  }
  return { saving, favorite }
}

export function useDownloadAction({ file, notify }: { file: Media; notify: Notify }) {
  const [downloading, setDownloading] = useState(false)
  async function download() {
    setDownloading(true)
    try {
      saveDownload(await apiBlob(`/files/${encodeURIComponent(file.id)}/download`), file.name)
    } catch {
      notify('Could not download this file.', true)
    } finally {
      setDownloading(false)
    }
  }
  return { downloading, download }
}

export function useFullscreenToggle({
  requestedFullscreen,
  notify,
}: {
  requestedFullscreen: { current: boolean }
  notify: Notify
}) {
  return useCallback(async () => {
    try {
      // WHY: A modal dialog cannot itself enter the Fullscreen API.
      if (document.fullscreenElement) await document.exitFullscreen()
      else {
        requestedFullscreen.current = true
        await document.documentElement.requestFullscreen()
      }
    } catch {
      notify('Fullscreen is unavailable.', true)
    }
  }, [notify, requestedFullscreen])
}
