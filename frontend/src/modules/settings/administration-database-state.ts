import { useState } from 'react'
import { apiBlob, apiFetch } from '@/lib/api'
import { clearAuthSession } from '@/lib/auth'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'

const BACKUP_URL_LIFETIME_MS = 1_000
const SQLITE_SIGNATURE = 'SQLite format 3\0'
const RESTORE_SIGN_OUT_DELAY_MS = 4_000

async function isValidSqliteBackup(file: File) {
  if (!file.name.toLowerCase().endsWith('.db')) return false
  const signature = new TextDecoder().decode(await file.slice(0, SQLITE_SIGNATURE.length).arrayBuffer())
  return signature === SQLITE_SIGNATURE
}

export function useDatabaseBackup() {
  const [backingUp, setBackingUp] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)

  async function download() {
    setBackingUp(true)
    setFeedback(null)
    try {
      const blob = await apiBlob('/system/backup')
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = '9drive-backup.db'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), BACKUP_URL_LIFETIME_MS)
    } catch (reason) {
      setFeedback({ text: errorMessage(reason, 'Could not download the database backup.'), error: true })
    } finally {
      setBackingUp(false)
    }
  }

  return { backingUp, feedback, download }
}

export function useDatabaseRestore() {
  const [file, setFile] = useState<File | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [restored, setRestored] = useState(false)
  const [feedback, setFeedback] = useState<Feedback | null>(null)

  async function restore() {
    if (file === null || restoring || restored) return
    setRestoring(true)
    setFeedback(null)
    try {
      if (!await isValidSqliteBackup(file)) throw new Error('Choose a valid SQLite .db backup from 9Drive.')
      const form = new FormData()
      form.append('file', file)
      await apiFetch('/system/restore', { method: 'POST', body: form })
      setConfirmed(false)
      setRestored(true)
      setFeedback({ text: 'Backup restored. You’ll be signed out while the server restarts.' })
      window.setTimeout(() => { clearAuthSession(); window.location.replace('/login') }, RESTORE_SIGN_OUT_DELAY_MS)
    } catch (reason) {
      setFeedback({ text: errorMessage(reason, 'Could not restore the database backup.'), error: true })
    } finally {
      setRestoring(false)
    }
  }

  function selectFile(next: File | null) {
    setFile(next)
    setFeedback(null)
  }

  function openConfirm() {
    setFeedback(null)
    setConfirmed(true)
  }

  function closeConfirm() {
    setFeedback(null)
    setConfirmed(false)
  }

  return { file, confirmed, restoring, restored, feedback, restore, selectFile, openConfirm, closeConfirm }
}
