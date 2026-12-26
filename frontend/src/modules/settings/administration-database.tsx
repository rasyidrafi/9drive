import { useState } from 'react'
import { apiBlob, apiFetch } from '@/lib/api'
import { clearAuthSession } from '@/lib/auth'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import { Download, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { SettingsDetailHeader } from './detail'
import { StorageNotice } from '@/modules/storage/storage-ui'

const BACKUP_URL_LIFETIME_MS = 1_000
const SQLITE_SIGNATURE = 'SQLite format 3\0'
const RESTORE_SIGN_OUT_DELAY_MS = 4_000

async function isValidSqliteBackup(file: File) {
  if (!file.name.toLowerCase().endsWith('.db')) return false
  const signature = new TextDecoder().decode(
    await file.slice(0, SQLITE_SIGNATURE.length).arrayBuffer(),
  )
  return signature === SQLITE_SIGNATURE
}

function useDatabaseBackup() {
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
      setFeedback({
        text: errorMessage(reason, 'Could not download the database backup.'),
        error: true,
      })
    } finally {
      setBackingUp(false)
    }
  }

  return { backingUp, feedback, download }
}

function useDatabaseRestore() {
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
      if (!(await isValidSqliteBackup(file)))
        throw new Error('Choose a valid SQLite .db backup from 9Drive.')
      const form = new FormData()
      form.append('file', file)
      await apiFetch('/system/restore', { method: 'POST', body: form })
      setConfirmed(false)
      setRestored(true)
      setFeedback({ text: 'Backup restored. You’ll be signed out while the server restarts.' })
      window.setTimeout(() => {
        clearAuthSession()
        window.location.replace('/login')
      }, RESTORE_SIGN_OUT_DELAY_MS)
    } catch (reason) {
      setFeedback({
        text: errorMessage(reason, 'Could not restore the database backup.'),
        error: true,
      })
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

  return {
    file,
    confirmed,
    restoring,
    restored,
    feedback,
    restore,
    selectFile,
    openConfirm,
    closeConfirm,
  }
}

function RestoreDialog({
  confirmed,
  file,
  restoring,
  feedback,
  closeConfirm,
  restore,
}: ReturnType<typeof useDatabaseRestore>) {
  return (
    <Dialog
      open={confirmed}
      title="Restore database backup?"
      description="This replaces the active database, including accounts, storage configurations, and file records. The server will restart."
      className="storage-dialog"
      onClose={() => {
        if (!restoring) closeConfirm()
      }}
    >
      <div className="storage-stack">
        <p className="storage-inset font-semibold">{file?.name}</p>
        <StorageNotice feedback={feedback} />
        <div className="storage-actions storage-actions--end">
          <Button type="button" variant="outline" disabled={restoring} onClick={closeConfirm}>
            Cancel
          </Button>
          <Button
            type="button"
            variant="danger"
            disabled={restoring}
            onClick={() => void restore()}
          >
            {restoring ? 'Restoring…' : 'Restore database'}
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

export function DatabaseSettings() {
  const backup = useDatabaseBackup()
  const restore = useDatabaseRestore()
  const restoreBusy = restore.restoring || restore.restored
  const busy = backup.backingUp || restoreBusy
  return (
    <div className="storage-stack">
      <SettingsDetailHeader
        title="Database backup and restore"
        description="SQLite only. Excludes MySQL and stored files."
      />
      <div className="storage-columns">
        <div className="storage-stack content-start">
          <div className="storage-actions">
            <Button
              type="button"
              variant="outline"
              onClick={() => void backup.download()}
              disabled={busy}
            >
              <Download size={16} aria-hidden="true" />
              {backup.backingUp ? 'Downloading…' : 'Download backup'}
            </Button>
          </div>
          <StorageNotice feedback={backup.feedback} />
        </div>
        <div className="storage-stack content-start">
          <label className="storage-field">
            Backup file
            <input
              className="storage-file"
              type="file"
              accept=".db"
              disabled={restoreBusy}
              onChange={(event) => restore.selectFile(event.target.files?.[0] ?? null)}
            />
          </label>
          <div className="storage-actions">
            <Button
              type="button"
              variant="danger"
              onClick={restore.openConfirm}
              disabled={restore.file === null || busy}
            >
              <Upload size={16} aria-hidden="true" />
              Restore backup
            </Button>
          </div>
          {!restore.confirmed && <StorageNotice feedback={restore.feedback} />}
        </div>
      </div>
      <RestoreDialog {...restore} />
    </div>
  )
}
