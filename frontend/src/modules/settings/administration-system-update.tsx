import { useEffect, useRef } from 'react'
import { RefreshCw } from 'lucide-react'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { SettingsDetailHeader } from './detail'
import { LOG_FOLLOW_DISTANCE, UPDATE_TITLES, useSystemUpdate, type UpdatePhase } from './administration-system-update-state'

type UpdateController = ReturnType<typeof useSystemUpdate>

function updateStatusTitle(phase: UpdatePhase, log: string) {
  if (phase !== 'idle') return UPDATE_TITLES.get(phase) ?? phase
  return log !== '' ? 'Latest update log' : 'No update history'
}

function SystemUpdateHeader({ update }: { update: UpdateController }) {
  return <SettingsDetailHeader title="System update" actions={
    <div className="storage-actions">
      {!update.running && <Button type="button" size="sm" variant="outline" disabled={update.checking} onClick={update.refresh}>
        <RefreshCw size={16} aria-hidden="true" className={update.checking ? 'animate-spin' : undefined} />Refresh
      </Button>}
      {update.canUpdate === true && update.phase !== 'unknown' && <Button type="button" size="sm" onClick={() => void update.startUpdate()} disabled={update.checking || update.readError || update.running}>{update.running ? 'Updating…' : 'Update code'}</Button>}
    </div>
  } />
}

function SystemUpdateLoading({ checking, canUpdate }: { checking: boolean; canUpdate: boolean | null }) {
  if (!checking || canUpdate !== null) return null
  return <LoadingRegion label="Checking update status…" className="storage-stack">
    <Lines width="32%" /><Bone w={166} h={18} />
  </LoadingRegion>
}

function SystemUpdateReadNotices({ readError, canUpdate, running, phase }: {
  readError: boolean; canUpdate: boolean | null; running: boolean; phase: UpdatePhase
}) {
  return <>
    {readError && <StorageNotice feedback={{ error: true, text: 'Could not refresh update status. Try again.' }} />}
    {canUpdate === false && <div>
      <h4 className="font-semibold">Managed on the deployment host</h4>
      <p className="storage-meta">Git is unavailable in this app. For Docker, rebuild and redeploy from the host.</p>
    </div>}
    {canUpdate === true && !running && phase !== 'unknown' && <p className="storage-meta">Updating may restart services.</p>}
  </>
}

function SystemUpdateStatusRow({ update }: { update: UpdateController }) {
  if (update.canUpdate === null) return null
  return <div className="storage-row">
    <h4 role="status" className="font-semibold">{updateStatusTitle(update.phase, update.log)}</h4>
    {update.phase === 'success' && <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>Reload page</Button>}
  </div>
}

function SystemUpdateLog({ active, log, shouldFollowLog, setFollowLog }: { active: boolean } & Pick<UpdateController, 'log' | 'shouldFollowLog' | 'setFollowLog'>) {
  const logRef = useRef<HTMLDivElement>(null)
  useEffect(() => {
    const container = logRef.current
    if (active && container !== null && shouldFollowLog()) container.scrollTop = container.scrollHeight
  }, [active, log, shouldFollowLog])
  if (log === '') return null
  return <div className="storage-log storage-inset" ref={logRef} tabIndex={0} role="region" aria-label="Update output" onScroll={(event) => {
    const container = event.currentTarget
    setFollowLog(container.scrollHeight - container.scrollTop - container.clientHeight < LOG_FOLLOW_DISTANCE)
  }}><pre>{log}</pre></div>
}

function SystemUpdatePollStatus({ running, retries, phase }: { running: boolean; retries: number; phase: UpdatePhase }) {
  return <>
    {running && retries > 0 && <p className="storage-meta" role="status">Waiting for the server to respond (attempt {retries})…</p>}
    {phase === 'unknown' && <p className="storage-meta">Check the server before starting another update.</p>}
  </>
}

export function SystemUpdateSettings({ active }: { active: boolean }) {
  const update = useSystemUpdate(active)
  return <div className="storage-stack">
    <SystemUpdateHeader update={update} />
    <SystemUpdateLoading checking={update.checking} canUpdate={update.canUpdate} />
    <SystemUpdateReadNotices readError={update.readError} canUpdate={update.canUpdate} running={update.running} phase={update.phase} />
    <SystemUpdateStatusRow update={update} />
    <SystemUpdateLog active={active} log={update.log} shouldFollowLog={update.shouldFollowLog} setFollowLog={update.setFollowLog} />
    <SystemUpdatePollStatus running={update.running} retries={update.retries} phase={update.phase} />
  </div>
}
