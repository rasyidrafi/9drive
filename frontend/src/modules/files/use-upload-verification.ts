import { useEffect, useMemo, useState } from 'react'
import type { FileItem } from '@/data/drive-data'
import { apiFetch } from '@/lib/api'
import { hasFileId, maxFileBatch, mimeToKind } from './mapping'

type Verified = Pick<FileItem, 'integrityError'> & { id: string; mimeType: string; thumbnailVersion: string }
const firstCheckMs = 3_000
const maxIntervalMs = 60_000

export function mergeVerification(file: FileItem, update: Verified): FileItem {
  return { ...file, mimeType: update.mimeType, kind: mimeToKind(update.mimeType), thumbnailVersion: update.thumbnailVersion,
    verificationPending: false, integrityError: update.integrityError }
}

async function fetchVerified(batch: Array<FileItem & { id: string }>, signal: AbortSignal) {
  const { files } = await apiFetch<{ files: Verified[] }>('/files/batch/verification', {
    method: 'POST', body: JSON.stringify({ fileIds: batch.map(file => file.id) }), signal,
  })
  signal.throwIfAborted()
  return new Map(files.map(update => [update.id, update]))
}

function applyVerified(results: Map<FileItem, FileItem>, { batch, verified }: {
  batch: Array<FileItem & { id: string }>; verified: Map<string, Verified>
}) {
  for (const file of batch) {
    const update = verified.get(file.id)
    if (update) results.set(file, mergeVerification(file, update))
  }
}

// WHY: Merge results only with the exact listing that requested them. Keep the current scroll position and later pages.
export function useUploadVerification(files: FileItem[]) {
  const [updates, setUpdates] = useState<ReadonlyMap<FileItem, FileItem>>(new Map())
  useEffect(() => {
    const pending = files.filter(hasFileId).filter(file => file.verificationPending)
    if (!pending.length) return
    const controller = new AbortController()
    const { signal } = controller
    let interval = firstCheckMs
    let timer = setTimeout(check, interval)
    const results = new Map<FileItem, FileItem>()
    async function check() {
      const batch = pending.splice(0, maxFileBatch)
      try {
        if (!document.hidden) {
          const verified = await fetchVerified(batch, signal)
          if (verified.size) {
            applyVerified(results, { batch, verified })
            setUpdates(new Map(results))
          }
          interval = verified.size ? firstCheckMs : Math.min(interval * 2, maxIntervalMs)
        }
      } catch {
        interval = maxIntervalMs
      }
      pending.push(...batch.filter(file => !results.has(file)))
      if (!signal.aborted && pending.length) timer = setTimeout(check, interval)
    }
    return () => { controller.abort(); clearTimeout(timer) }
  }, [files])
  return useMemo(() => updates.size ? files.map(file => updates.get(file) ?? file) : files, [files, updates])
}
