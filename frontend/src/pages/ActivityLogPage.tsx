import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { AlertCircle, Download, FilePenLine, FolderPlus, History, Move, RefreshCw, RotateCcw, Trash2, Upload } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button } from '@/components/ui/button'
import { activityDetails, groupActivity, type AuditLog } from '@/lib/activity-log'
import { apiFetch, formatBytes } from '@/lib/api'
import { usePrivateList } from '@/lib/use-private-list'
import { usePrivatePageScope } from '@/lib/use-private-page-scope'
import './activity-log.css'

const actions = {
  CREATE_FOLDER: { label: 'Created a folder', icon: FolderPlus },
  UPDATE_FOLDER: { label: 'Updated a folder', icon: FilePenLine },
  DELETE_FOLDER: { label: 'Deleted a folder', icon: Trash2, destructive: true },
  MOVE_FILES: { label: 'Moved files', icon: Move },
  TRASH_FILE: { label: 'Moved a file to trash', icon: Trash2 },
  RESTORE_FILE: { label: 'Restored a file', icon: RotateCcw },
  PERMANENT_DELETE_FILE: { label: 'Permanently deleted a file', icon: Trash2, destructive: true },
  UPDATE_FILE: { label: 'Updated a file', icon: FilePenLine },
  UPLOAD_FILE: { label: 'Uploaded a file', icon: Upload },
  DOWNLOAD_FILE: { label: 'Downloaded a file', icon: Download },
} satisfies Record<string, { label: string; icon: typeof History; destructive?: boolean }>

function describeAction(log: AuditLog): { label: string; icon: typeof History; destructive?: boolean } {
  if (Object.hasOwn(actions, log.action)) return actions[log.action as keyof typeof actions]
  return {
    label: log.entityType === 'folder' ? 'Folder activity' : log.entityType === 'file' ? 'File activity' : 'Drive activity',
    icon: History,
  }
}

const shortTime = new Intl.DateTimeFormat(undefined, { timeStyle: 'short' })
const countFormat = new Intl.NumberFormat()
const activitySkeletonCount = 5

async function loadActivity(signal: AbortSignal) {
  const { logs } = await apiFetch<{ logs: AuditLog[] }>('/audit-logs', { signal, cache: 'no-store' })
  return logs
}

function ActivityEntry({ log }: { log: AuditLog }) {
  const { label, icon: Icon, destructive } = describeAction(log)
  const { name, count, sizeBytes } = activityDetails(log.metadata)
  const time = new Date(log.createdAt)
  const facts = [
    count === undefined ? '' : `${countFormat.format(count)} ${count === 1 ? 'item' : 'items'}`,
    sizeBytes === undefined ? '' : formatBytes(sizeBytes),
  ].filter(Boolean).join(' · ')
  return (
    <li className="activity-log-entry">
      <span className="activity-log-icon" data-destructive={destructive}><Icon size={17} aria-hidden="true" /></span>
      <div className="min-w-0 wrap-anywhere">
        <p className="font-semibold">{label}</p>
        {name !== undefined && <p className="text-dim">{name}</p>}
        {facts !== '' && <p className="text-xs text-dim">{facts}</p>}
      </div>
      {!Number.isNaN(time.getTime()) && <time className="activity-log-time" dateTime={log.createdAt}>{shortTime.format(time)}</time>}
    </li>
  )
}

function ActivityLoading() {
  return (
    <LoadingRegion label="Loading activity…" className="activity-log-day">
      <h3><Bone w={108} h={19} /></h3>
      {Array.from({ length: activitySkeletonCount }, (_unused, index) => <div className="activity-log-entry" key={index}>
        <Bone w={36} h={36} /><Lines /><span className="activity-log-time"><Bone w={56} h={14} /></span>
      </div>)}
    </LoadingRegion>
  )
}

function ActivityStatus({ logs, loading, error }: { logs: AuditLog[] | null; loading: boolean; error: boolean }) {
  if (error) return (
    <div className="activity-log-state flex items-start gap-2 text-danger" role="alert">
      <AlertCircle size={17} aria-hidden="true" className="mt-0.5 shrink-0" />
      <p>{logs !== null && logs.length > 0 ? 'Could not refresh activity. Showing the previously loaded events.' : 'Could not load activity. Select Refresh to try again.'}</p>
    </div>
  )
  if (logs === null) return loading ? <ActivityLoading /> : null
  return (
    <>
      {loading && <span className="sr-only" role="status">Refreshing activity…</span>}
      {logs.length === 0 && (
        <div className="activity-log-state grid justify-items-center gap-2 text-center">
          <span className="activity-log-icon mb-1"><History size={19} aria-hidden="true" /></span>
          <p className="font-semibold">No activity yet</p>
          <p className="text-sm text-dim">Recorded file and folder actions will appear here.</p>
        </div>
      )}
    </>
  )
}

function ActivityLog() {
  const { items: logs, loading, error, reload } = usePrivateList(loadActivity)

  return (
    <>
      <PageHeader
        title="Activity log"
        description="See the latest actions recorded for files and folders in your drive."
        actions={<Button type="button" variant="outline" onClick={reload} disabled={loading}><RefreshCw aria-hidden="true" />Refresh</Button>}
      />

      <section className="activity-log" aria-labelledby="activity-log-title">
        <div className="activity-log-heading">
          <h2 id="activity-log-title">Recent activity</h2>
          <p className="text-xs text-dim">Up to 100 events</p>
        </div>

        <ActivityStatus logs={logs} loading={loading} error={error} />

        {groupActivity(logs ?? []).map(({ label, entries }) => (
          <div className="activity-log-day" key={label}>
            <h3>{label}</h3>
            <ol>
              {entries.map((log) => <ActivityEntry key={log.id} log={log} />)}
            </ol>
          </div>
        ))}
      </section>
    </>
  )
}

export function ActivityLogPage() {
  const scope = usePrivatePageScope()
  return <ActivityLog key={scope} />
}
