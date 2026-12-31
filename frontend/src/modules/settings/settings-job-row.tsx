import { ChevronDown, FileImage } from 'lucide-react'
import type { ReactNode } from 'react'
import { PrivateThumbnail } from '@/components/ui/private-thumbnail'
import './settings-job-list.css'

export function SettingsFileThumbnail({ fileId }: { fileId: string }) {
  return (
    <span className="settings-file-thumbnail" aria-hidden="true">
      <PrivateThumbnail path={`/files/${encodeURIComponent(fileId)}/thumbnail`} alt="" fallback={<FileImage size={18} />} />
    </span>
  )
}

export function SettingsJobFile({ thumbnail, children, note }: {
  thumbnail: ReactNode
  children: ReactNode
  note?: ReactNode
}) {
  return <span className="settings-job-file">
    {thumbnail}
    <span>
      {children}
      {Boolean(note) && <small className="settings-job-notice">{note}</small>}
    </span>
  </span>
}

export function SettingsJobSummary({ as: Tag = 'div', selection, file, task, status, tone, action }: {
  as?: 'div' | 'summary'
  selection?: ReactNode
  file: ReactNode
  task?: ReactNode
  status: ReactNode
  tone?: string
  action: ReactNode
}) {
  return <Tag className="settings-job-summary" data-layout={selection === undefined ? 'history' : 'review'}>
    {selection !== undefined && <span className="settings-job-selection">{selection}</span>}
    <span className="settings-job-subject">{file}</span>
    {task !== undefined && <span className="settings-job-task">{task}</span>}
    <span className="settings-job-status" data-status={tone}>{status}</span>
    <span className="settings-job-action">{action}</span>
  </Tag>
}

type JobSource = { fileId: string; faceId?: never; thumbnail?: never } | { fileId?: never; faceId: string; thumbnail: ReactNode }

export function SettingsJobRow({ fileId, faceId, thumbnail, file, task, status, tone, note, children }: JobSource & {
  file: string
  task: string
  status: string
  tone?: string
  note?: ReactNode
  children: ReactNode
}) {
  const preview = fileId === undefined ? thumbnail : <SettingsFileThumbnail fileId={fileId} />
  return <li className="settings-job-row" data-file-id={fileId} data-face-id={faceId}>
    <details>
      <SettingsJobSummary as="summary"
        file={<SettingsJobFile thumbnail={preview} note={note}>{file}</SettingsJobFile>}
        task={task} status={status} tone={tone} action={<ChevronDown size={16} aria-hidden="true" />} />
      <div className="settings-job-details">{children}</div>
    </details>
  </li>
}
