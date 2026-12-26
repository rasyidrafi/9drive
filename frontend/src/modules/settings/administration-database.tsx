import { Download, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { SettingsDetailHeader } from './detail'
import type { Feedback } from '@/modules/storage/storage-feedback'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { useDatabaseBackup, useDatabaseRestore } from './administration-database-state'

function BackupPanel({ backingUp, disabled, feedback, onDownload }: {
  backingUp: boolean; disabled: boolean; feedback: Feedback | null; onDownload: () => void
}) {
  return <div className="storage-stack content-start">
    <div className="storage-actions"><Button type="button" variant="outline" onClick={onDownload} disabled={disabled}><Download size={16} aria-hidden="true" />{backingUp ? 'Downloading…' : 'Download backup'}</Button></div>
    <StorageNotice feedback={feedback} />
  </div>
}

function RestorePanel({ file, restoring, restored, backingUp, confirmed, feedback, onFile, onOpen }: {
  file: File | null; restoring: boolean; restored: boolean; backingUp: boolean; confirmed: boolean; feedback: Feedback | null
  onFile: (file: File | null) => void; onOpen: () => void
}) {
  return <div className="storage-stack content-start">
    <label className="storage-field">Backup file<input className="storage-file" type="file" accept=".db" disabled={restoring || restored} onChange={(event) => onFile(event.target.files?.[0] ?? null)} /></label>
    <div className="storage-actions"><Button type="button" variant="danger" onClick={onOpen} disabled={file === null || restoring || restored || backingUp}><Upload size={16} aria-hidden="true" />Restore backup</Button></div>
    {!confirmed && <StorageNotice feedback={feedback} />}
  </div>
}

function RestoreDialog({ confirmed, file, restoring, feedback, onCancel, onRestore }: {
  confirmed: boolean; file: File | null; restoring: boolean; feedback: Feedback | null; onCancel: () => void; onRestore: () => void
}) {
  return <Dialog open={confirmed} title="Restore database backup?" description="This replaces the active database, including accounts, storage configurations, and file records. The server will restart." className="storage-dialog" onClose={() => { if (!restoring) onCancel() }}>
    <div className="storage-stack">
      <p className="storage-inset font-semibold">{file?.name}</p>
      <StorageNotice feedback={feedback} />
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={restoring} onClick={onCancel}>Cancel</Button>
        <Button type="button" variant="danger" disabled={restoring} onClick={onRestore}>{restoring ? 'Restoring…' : 'Restore database'}</Button>
      </div>
    </div>
  </Dialog>
}

export function DatabaseSettings() {
  const backup = useDatabaseBackup()
  const restore = useDatabaseRestore()
  const restoreBusy = restore.restoring || restore.restored
  return <div className="storage-stack">
    <SettingsDetailHeader title="Database backup and restore" description="SQLite only. Excludes MySQL and stored files." />
    <div className="storage-columns">
      <BackupPanel backingUp={backup.backingUp} disabled={backup.backingUp || restoreBusy} feedback={backup.feedback} onDownload={() => void backup.download()} />
      <RestorePanel file={restore.file} restoring={restore.restoring} restored={restore.restored} backingUp={backup.backingUp}
        confirmed={restore.confirmed} feedback={restore.feedback} onFile={restore.selectFile} onOpen={restore.openConfirm} />
    </div>
    <RestoreDialog confirmed={restore.confirmed} file={restore.file} restoring={restore.restoring} feedback={restore.feedback}
      onCancel={restore.closeConfirm} onRestore={() => void restore.restore()} />
  </div>
}
