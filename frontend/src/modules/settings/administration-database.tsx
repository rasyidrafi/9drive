import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { useRef, useState } from 'react'
import { apiBlob, apiFetch } from '@/lib/api'
import { clearAuthSession } from '@/lib/auth'
import { errorMessage, type Feedback } from '@/modules/storage/storage-feedback'
import { Download, FileUp, Upload } from 'lucide-react'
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
      busy={restoring}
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
            loading={restoring}
            onClick={() => void restore()}
          >
            Restore database
          </Button>
        </div>
      </div>
    </Dialog>
  )
}

function BackupFilePicker({
  file,
  disabled,
  onSelect,
}: {
  file: File | null
  disabled: boolean
  onSelect: (file: File | null) => void
}) {
  const inputRef = useRef<HTMLInputElement>(null)
  return (
    <>
      <input
        ref={inputRef}
        className="hidden"
        type="file"
        accept=".db"
        disabled={disabled}
        onChange={(event) => {
          onSelect(event.target.files?.[0] ?? null)
          event.target.value = ''
        }}
      />
      <Button
        type="button"
        variant="outline"
        disabled={disabled}
        onClick={() => inputRef.current?.click()}
      >
        <FileUp size={16} aria-hidden="true" />
        {file === null ? 'Choose file' : 'Change file'}
      </Button>
    </>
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
      <div className="border-y border-line">
        <section
          aria-label="Download a backup"
          className="flex flex-wrap items-center gap-x-4 gap-y-3 py-4"
        >
          <span className="grid size-10 shrink-0 place-items-center rounded-[10px] border border-line bg-selected text-accent">
            <Download size={18} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1 basis-[230px]">
            <SettingsSectionTitle>Download a backup</SettingsSectionTitle>
            <p className="mt-0.5 text-[13px] leading-5 text-dim">
              Save accounts, storage configurations, and file records as a .db file.
            </p>
            <StorageNotice feedback={backup.feedback} />
          </div>
          <div className="max-sm:w-full">
            <Button
              type="button"
              className="w-full sm:w-auto"
              loading={backup.backingUp}
              onClick={() => void backup.download()}
              disabled={busy}
            >
              <Download size={16} aria-hidden="true" />
              Download backup
            </Button>
          </div>
        </section>

        <section
          aria-label="Restore a backup"
          className="flex flex-wrap items-center gap-x-4 gap-y-3 border-t border-line py-4"
        >
          <span className="grid size-10 shrink-0 place-items-center rounded-[10px] border border-danger/20 bg-danger/10 text-danger">
            <Upload size={18} aria-hidden="true" />
          </span>
          <div className="min-w-0 flex-1 basis-[230px]">
            <SettingsSectionTitle>Restore a backup</SettingsSectionTitle>
            <p className="mt-0.5 text-[13px] leading-5 text-dim [overflow-wrap:anywhere]">
              {restore.file !== null ? (
                <>
                  Backup file: <span className="font-medium text-ink">{restore.file.name}</span>
                </>
              ) : (
                'Choose a .db file. It replaces the active database, then the server restarts.'
              )}
            </p>
            {!restore.confirmed && <StorageNotice feedback={restore.feedback} />}
          </div>
          <div className="flex flex-wrap items-center gap-2 max-sm:w-full">
            <BackupFilePicker
              file={restore.file}
              disabled={restoreBusy}
              onSelect={restore.selectFile}
            />
            <Button
              type="button"
              variant="danger"
              className="border border-danger/30 bg-surface"
              onClick={restore.openConfirm}
              disabled={restore.file === null || busy}
            >
              <Upload size={16} aria-hidden="true" />
              Restore backup
            </Button>
          </div>
        </section>
      </div>
      <RestoreDialog {...restore} />
    </div>
  )
}
