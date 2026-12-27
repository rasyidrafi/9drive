import { useState } from 'react'
import { apiFetch } from '@/lib/api'
import { discardThumbnails } from '@/lib/thumbnail-session'

type SyncResult = {
  created: number
  updated: number
  deleted: number
  contentChanged: boolean
}

type SyncOptions = {
  loadFiles: () => Promise<void>
  bumpGridRevision: () => void
  notify: (message: string) => void
  setMessage: (message: string) => void
}

export function useDriveSync({ loadFiles, bumpGridRevision, setMessage, notify }: SyncOptions) {
  const [syncing, setSyncing] = useState(false)

  async function syncGoogleDrive() {
    setSyncing(true)
    setMessage('')
    try {
      const response = await apiFetch<{ results: SyncResult[] }>('/files/sync-google', {
        method: 'POST',
        body: JSON.stringify({}),
      })
      const invalidated = response.results.some(
        (result) => result.deleted > 0 || result.contentChanged,
      )
      if (invalidated) discardThumbnails()
      let created = 0
      let updated = 0
      let deleted = 0
      for (const result of response.results) {
        created += result.created
        updated += result.updated
        deleted += result.deleted
      }
      const accounts = response.results.length
      notify(
        `Google Drive synced. ${created} added, ${updated} updated, ${deleted} removed across ${accounts} account${accounts === 1 ? '' : 's'}.`,
      )
      await loadFiles()
      if (invalidated) bumpGridRevision()
      window.dispatchEvent(new Event('9drive:storage-changed'))
    } catch (error) {
      setMessage(error instanceof Error ? error.message : 'Failed to sync Google Drive')
    } finally {
      setSyncing(false)
    }
  }

  return { syncing, syncGoogleDrive }
}
