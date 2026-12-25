import { useToast } from '@/components/ui/toast'
import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { Link, useLocation } from 'react-router-dom'
import { MediaJobs, MediaWorkers, MediaProcessing } from './settings-media'
import { CompressionJobsAdmin, CompressionWorkersAdmin } from './settings-compression'
import { adminFiltersFor, adminFilterLabels, parseSettingsHash, processingHash, processingTabLabels, processingTabsFor, filteredHash, type AdminFilter, type ProcessingTab } from '@/pages/settings-navigation'
import { Server, Images, ListChecks, Activity, AlertCircle, Archive, ArrowUpCircle, CheckCircle2, Download, KeyRound, RefreshCw, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { apiBlob, apiFetch, formatDate } from '@/lib/api'
import { clearAuthSession } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { AdminExtension, adminSection } from '@admin-extension'
import { errorMessage, StorageNotice, type Feedback } from '@/pages/storage-settings-ui'
import {
  createSystemHealthLoader, errorRateLabel, formatHealthCount, formatUptime,
} from '@/pages/system-health'
import './system-health.css'

type GoogleConfig = { exists: boolean; clientId?: string; redirectUri?: string; hasSecret?: boolean; defaultRedirectUri: string }

function GoogleOAuthSettings({ onAvailability }: { onAvailability: (configured: boolean | 'unknown') => void }) {
  const { notify, toast } = useToast()
  const [config, setConfig] = useState<GoogleConfig | null>(null)
  const [clientId, setClientId] = useState('')
  const [secret, setSecret] = useState('')
  const [redirect, setRedirect] = useState('')
  const [attempt, setAttempt] = useState(0)
  const [readError, setReadError] = useState('')
  const [feedback, setFeedback] = useState<Feedback | null>(null)
  const [saving, setSaving] = useState(false)

  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<GoogleConfig>('/system/google-config', { signal: controller.signal }).then((data) => {
      if (controller.signal.aborted) return
      setConfig(data)
      setClientId(data.clientId ?? '')
      setRedirect(data.redirectUri ?? '')
      onAvailability(data.exists)
    }).catch((reason) => {
      if (!controller.signal.aborted) {
        onAvailability('unknown')
        setReadError(errorMessage(reason, 'Could not load Google OAuth settings.'))
      }
    })
    return () => controller.abort()
  }, [attempt, onAvailability])

  async function save(event: FormEvent) {
    event.preventDefault()
    if (!config || saving) return
    if (!clientId.trim() || (!config.hasSecret && !secret.trim())) {
      setFeedback({ text: 'Enter a client ID and a client secret for the first setup.', error: true })
      return
    }
    setSaving(true)
    setFeedback(null)
    try {
      await apiFetch('/system/google-config', { method: 'POST', body: JSON.stringify({ clientId: clientId.trim(), clientSecret: secret.trim() || undefined, redirectUri: redirect.trim() || config.defaultRedirectUri }) })
      setConfig({ ...config, exists: true, hasSecret: true })
      setSecret('')
      onAvailability(true)
      notify('Credentials saved')
    } catch (reason) {
      setFeedback({ text: errorMessage(reason, 'Could not save Google OAuth settings.'), error: true })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="storage-stack" id="google-oauth">
      {toast}
      <div><h3>Google OAuth credentials</h3><p className="storage-meta">Enables Google sign-in and Drive for all users.</p></div>
      {readError ? (
        <div className="storage-row"><StorageNotice feedback={{ text: readError, error: true }} /><Button type="button" variant="outline" size="sm" onClick={() => { setReadError(''); setAttempt((value) => value + 1) }}>Retry Google settings</Button></div>
      ) : !config ? <LoadingRegion label="Loading Google configuration…" className="storage-stack">
        <Bone w={150} h={20} />
        <div className="storage-columns">{[0, 1].map(i => <div key={i} className="storage-field"><Bone w={94} h={21} /><Bone h={40} /></div>)}</div>
        <div className="storage-field"><Bone w={156} h={21} /><Bone h={40} /></div>
        <Bone w={144} h={40} className="justify-self-end" />
      </LoadingRegion> : (
        <>
          <details className="storage-meta">
            <summary className="font-semibold text-ink">Google setup guide</summary>
            <ol className="mt-2 list-decimal space-y-1 pl-5">
              <li>Open the <a href="https://console.cloud.google.com" target="_blank" rel="noreferrer" className="storage-link">Google Cloud Console</a> and enable the Google Drive API.</li>
              <li>Under APIs &amp; Services → Credentials, create an OAuth client ID for a web application.</li>
              <li>Under Authorized redirect URIs, enter this exact URL: <br /><code>{redirect.trim() || config.defaultRedirectUri}</code></li>
              <li>Copy the client ID and secret into the form and save.</li>
            </ol>
          </details>
          <form onSubmit={save} className="storage-stack" autoComplete="off">
            <fieldset disabled={saving} className="storage-stack">
              <div className="storage-columns">
                <label className="storage-field">Client ID<Input value={clientId} onChange={(event) => setClientId(event.target.value)} spellCheck={false} required /></label>
                <label className="storage-field">Client secret<Input type="password" value={secret} autoComplete="new-password" onChange={(event) => setSecret(event.target.value)} aria-describedby={config.hasSecret ? 'oauth-secret-hint' : undefined} required={!config.hasSecret} />
                  {config.hasSecret && <span className="storage-meta" id="oauth-secret-hint">Leave blank to keep the saved secret.</span>}
                </label>
              </div>
              <label className="storage-field">Redirect URI (optional)<Input type="url" placeholder={config.defaultRedirectUri} value={redirect} onChange={(event) => setRedirect(event.target.value)} spellCheck={false} /></label>
            </fieldset>
            <StorageNotice feedback={feedback} />
            <div className="storage-actions storage-actions--end"><Button type="submit" disabled={saving}>{saving ? 'Saving…' : 'Save credentials'}</Button></div>
          </form>
        </>
      )}
    </div>
  )
}

type UpdatePhase = 'idle' | 'starting' | 'running' | 'success' | 'failure' | 'unknown'

const updateTitle: Record<UpdatePhase, string> = {
  idle: 'System update', starting: 'Starting system update', running: 'System update in progress',
  success: 'System update complete', failure: 'System update failed', unknown: 'System update status unknown',
}

function SystemHealthSettings({ active }: { active: boolean }) {
  const [loader] = useState(() => createSystemHealthLoader(
    (signal) => apiFetch('/system/health', { signal }),
  ))
  const snapshot = useSyncExternalStore(loader.subscribe, loader.getSnapshot, loader.getSnapshot)
  const { phase, data, error, checkedAt } = snapshot
  const loading = phase === 'idle' || phase === 'loading'
  const errors = useMemo(() => data?.recentErrors ?? [], [data])
  const errorRate = data && data.requests > 0 && data.errors > 0 ? errorRateLabel(data.requests, data.errors) : null

  useEffect(() => {
    if (!active) return
    void loader.refresh()
    return () => loader.cancel()
  }, [active, loader])

  return (
    <div className="storage-stack" id="system-health">
      <div className="storage-row">
        <h3>System health</h3>
        <Button type="button" variant="outline" size="sm" onClick={() => void loader.refresh()} disabled={loading}>
          <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />Refresh
        </Button>
      </div>
      {error && <StorageNotice feedback={{ text: error, error: true }} />}
      {loading && !data && <LoadingRegion label="Checking system health…" className="storage-stack">
        <Bone w={270} h={21} />
        <div className="system-health-grid">{Array.from({ length: 7 }, (_, i) => <Lines key={i} />)}</div>
      </LoadingRegion>}
      {data && (
        <div className="storage-stack" aria-busy={loading}>
          <div className="storage-actions" role="status">
            {data.status === 'ok' ? <CheckCircle2 className="text-accent" size={16} /> : <AlertCircle className="text-danger" size={16} />}
            <strong>{data.status === 'ok' ? 'Operating normally' : 'Degraded'}</strong>
            {checkedAt && <span className="storage-meta">Checked <time dateTime={checkedAt}>{formatDate(checkedAt)}</time></span>}
          </div>
          <dl className="system-health-grid" aria-label="Current system diagnostics">
            <div><dt>Uptime</dt><dd>{formatUptime(data.uptimeSeconds)}</dd></div>
            <div><dt>Requests</dt><dd>{formatHealthCount(data.requests)}</dd></div>
            <div><dt>Errors</dt><dd data-tone={data.errors > 0 ? 'bad' : undefined}>{formatHealthCount(data.errors)}{errorRate ? <span className="storage-meta"> ({errorRate})</span> : null}</dd></div>
            <div><dt>Database</dt><dd data-tone={data.database === 'error' ? 'bad' : undefined}>{data.database === 'ok' ? 'Connected' : 'Unavailable'}</dd></div>
            <div><dt>Connected storage</dt><dd>{data.storageUnavailable ? 'Unavailable' : formatHealthCount(data.storage.connected)}</dd></div>
            <div><dt>Unhealthy</dt><dd data-tone={data.storage.unhealthy > 0 ? 'bad' : undefined}>{data.storageUnavailable ? 'Unavailable' : formatHealthCount(data.storage.unhealthy)}</dd></div>
            <div><dt>Stale</dt><dd>{data.storageUnavailable ? 'Unavailable' : formatHealthCount(data.storage.stale)}</dd></div>
          </dl>

          <div className="storage-stack">
            <details className="storage-meta"><summary>About these metrics</summary>
              Counts reset on restart. Storage covers the 500 latest connections. Stale means no quota sync in 15 minutes.
            </details>
            {errors.length > 0 && <>
              <h4 className="font-semibold">Recent errors</h4>
              <ul className="system-health-errors">
                {errors.map((item, index) => (
                  <li key={`${item.at}-${item.requestId}-${index}`}>
                    <span className="system-health-status">{formatHealthCount(item.status)}</span>
                    <span>{item.method}</span>
                    <span className="system-health-route">{item.route}</span>
                    {item.at ? <time className="storage-meta" dateTime={item.at}>{formatDate(item.at)}</time> : null}
                    <span className="system-health-request">Request {item.requestId}</span>
                  </li>
                ))}
              </ul>
            </>}
          </div>
        </div>
      )}
    </div>
  )
}

function SystemUpdateSettings({ active }: { active: boolean }) {
  const [phase, setPhase] = useState<UpdatePhase>('idle')
  const [canUpdate, setCanUpdate] = useState<boolean | null>(null)
  const [checking, setChecking] = useState(true)
  const [readError, setReadError] = useState(false)
  const [attempt, setAttempt] = useState(0)
  const [log, setLog] = useState('')
  const [retries, setRetries] = useState(0)
  const logRef = useRef<HTMLDivElement>(null)
  const followLog = useRef(true)
  const localOutput = useRef(false)
  const timedOut = phase === 'unknown'
  const running = phase === 'starting' || phase === 'running'

  useEffect(() => {
    if (!active || running) return
    const controller = new AbortController()
    const { signal } = controller
    setChecking(true)
    setReadError(false)
    void apiFetch<{ canUpdate: boolean; log: string }>('/system/update-log', { signal }).then(result => {
      if (signal.aborted) return
      setCanUpdate(result.canUpdate)
      // Direct updates and start failures have no server log. Keep their local output.
      if (localOutput.current) return
      const output = result.log === 'No update history found.' ? '' : result.log.trim()
      setLog(output)
      if (/^=== System Update (?:Failed|Aborted)\b/im.test(output)) setPhase('failure')
      else if (/^=== System Update Completed\b/im.test(output)) setPhase('success')
      else if (!timedOut) setPhase(/^Initiating update\.\.\./m.test(output) ? 'running' : 'idle')
    }).catch(() => {
      if (!signal.aborted) setReadError(true)
    }).finally(() => {
      if (!signal.aborted) setChecking(false)
    })
    return () => controller.abort()
  }, [active, attempt, timedOut, running])

  useEffect(() => {
    if (phase !== 'running') return
    const controller = new AbortController()
    const start = Date.now()
    let timer: number | undefined

    async function poll() {
      try {
        const data = await apiFetch<{ log: string }>('/system/update-log', { signal: controller.signal })
        if (controller.signal.aborted) return
        setLog(data.log)
        setRetries(0)
        if (/^=== System Update (?:Failed|Aborted)\b/im.test(data.log)) { setPhase('failure'); return }
        if (/^=== System Update Completed\b/im.test(data.log)) { setPhase('success'); return }
      } catch {
        if (controller.signal.aborted) return
        setRetries((attempt) => attempt + 1)
      }
      if (Date.now() - start >= 300_000) setPhase('unknown')
      else timer = window.setTimeout(poll, 2000)
    }

    void poll()
    return () => { controller.abort(); window.clearTimeout(timer) }
  }, [phase])

  useEffect(() => {
    const container = logRef.current
    if (active && container && followLog.current) container.scrollTop = container.scrollHeight
  }, [active, log])

  async function startUpdate() {
    if (!canUpdate || checking || readError || running || phase === 'unknown') return
    followLog.current = true
    localOutput.current = true
    setLog('Starting system update…')
    setRetries(0)
    setPhase('starting')
    try {
      const result = await apiFetch<{ message: string; stdout?: string; stderr?: string }>('/system/update', { method: 'POST' })
      setLog([result.message, result.stdout, result.stderr].filter(Boolean).join('\n\n'))
      localOutput.current = 'stdout' in result
      setPhase(localOutput.current ? 'success' : 'running')
    } catch (reason) {
      setLog(errorMessage(reason, 'Could not start the system update.'))
      setPhase('failure')
    }
  }

  return (
    <div className="storage-stack">
      <div className="storage-row">
        <h3>System update</h3>
        <div className="storage-actions">
          {!running && <Button type="button" size="sm" variant="outline" disabled={checking} onClick={() => { localOutput.current = false; setAttempt(value => value + 1) }}>
            <RefreshCw size={16} aria-hidden="true" className={checking ? 'animate-spin' : undefined} />Refresh
          </Button>}
          {canUpdate && phase !== 'unknown' && <Button type="button" size="sm" onClick={startUpdate} disabled={checking || readError || running}>{running ? 'Updating…' : 'Update code'}</Button>}
        </div>
      </div>
      {checking && canUpdate === null && <LoadingRegion label="Checking update status…" className="storage-stack">
        <Lines width="32%" /><Bone w={166} h={18} />
      </LoadingRegion>}
      {readError && <StorageNotice feedback={{ error: true, text: 'Could not refresh update status. Try again.' }} />}
      {canUpdate === false && <div>
        <h4 className="font-semibold">Managed on the deployment host</h4>
        <p className="storage-meta">Git is unavailable in this app. For Docker, rebuild and redeploy from the host.</p>
      </div>}
      {canUpdate && !running && phase !== 'unknown' && <p className="storage-meta">Updating may restart services.</p>}
      {canUpdate !== null && <div className="storage-row">
        <h4 role="status" className="font-semibold">{phase === 'idle' ? (log ? 'Latest update log' : 'No update history') : updateTitle[phase]}</h4>
        {phase === 'success' && <Button type="button" size="sm" variant="outline" onClick={() => window.location.reload()}>Reload page</Button>}
      </div>}
      {log && <div className="storage-log storage-inset" ref={logRef} tabIndex={0} role="region" aria-label="Update output" onScroll={(event) => {
        const container = event.currentTarget
        followLog.current = container.scrollHeight - container.scrollTop - container.clientHeight < 24
      }}><pre>{log}</pre></div>}
      {running && retries > 0 && <p className="storage-meta" role="status">Waiting for the server to respond (attempt {retries})…</p>}
      {phase === 'unknown' && <p className="storage-meta">Check the server before starting another update.</p>}
    </div>
  )
}

function DatabaseSettings() {
  const [backingUp, setBackingUp] = useState(false)
  const [backupFeedback, setBackupFeedback] = useState<Feedback | null>(null)
  const [file, setFile] = useState<File | null>(null)
  const [confirmed, setConfirmed] = useState(false)
  const [restoring, setRestoring] = useState(false)
  const [restored, setRestored] = useState(false)
  const [restoreFeedback, setRestoreFeedback] = useState<Feedback | null>(null)

  async function download() {
    setBackingUp(true)
    setBackupFeedback(null)
    try {
      const blob = await apiBlob('/system/backup')
      const url = URL.createObjectURL(blob)
      const link = document.createElement('a')
      link.href = url
      link.download = '9drive-backup.db'
      document.body.appendChild(link)
      link.click()
      link.remove()
      window.setTimeout(() => URL.revokeObjectURL(url), 1000)
    } catch (reason) {
      setBackupFeedback({ text: errorMessage(reason, 'Could not download the database backup.'), error: true })
    } finally {
      setBackingUp(false)
    }
  }

  async function restore() {
    if (!file || restoring || restored) return
    setRestoring(true)
    setRestoreFeedback(null)
    try {
      const signature = new TextDecoder().decode(await file.slice(0, 16).arrayBuffer())
      if (!file.name.toLowerCase().endsWith('.db') || signature !== 'SQLite format 3\0') throw new Error('Choose a valid SQLite .db backup from 9Drive.')
      const form = new FormData()
      form.append('file', file)
      await apiFetch('/system/restore', { method: 'POST', body: form })
      setConfirmed(false)
      setRestored(true)
      setRestoreFeedback({ text: 'Backup restored. You’ll be signed out while the server restarts.' })
      window.setTimeout(() => { clearAuthSession(); window.location.replace('/login') }, 4000)
    } catch (reason) {
      setRestoreFeedback({ text: errorMessage(reason, 'Could not restore the database backup.'), error: true })
    } finally {
      setRestoring(false)
    }
  }

  return (
    <div className="storage-stack">
      <div><h3>Database backup and restore</h3><p className="storage-meta">SQLite only. Excludes MySQL and stored files.</p></div>
      <div className="storage-columns">
        <div className="storage-stack content-start">
          <div className="storage-actions"><Button type="button" variant="outline" onClick={download} disabled={backingUp || restoring || restored}><Download size={16} aria-hidden="true" />{backingUp ? 'Downloading…' : 'Download backup'}</Button></div>
          <StorageNotice feedback={backupFeedback} />
        </div>
        <div className="storage-stack content-start">
          <label className="storage-field">Backup file<input className="storage-file" type="file" accept=".db" disabled={restoring || restored} onChange={(event) => { setFile(event.target.files?.[0] ?? null); setRestoreFeedback(null) }} /></label>
          <div className="storage-actions"><Button type="button" variant="danger" onClick={() => { setRestoreFeedback(null); setConfirmed(true) }} disabled={!file || restoring || restored || backingUp}><Upload size={16} aria-hidden="true" />Restore backup</Button></div>
          {!confirmed && <StorageNotice feedback={restoreFeedback} />}
        </div>
      </div>
      <Dialog open={confirmed} title="Restore database backup?" description="This replaces the active database, including accounts, storage configurations, and file records. The server will restart." className="storage-dialog" onClose={() => { if (!restoring) { setRestoreFeedback(null); setConfirmed(false) } }}>
        <div className="storage-stack">
          <p className="storage-inset font-semibold">{file?.name}</p>
          <StorageNotice feedback={restoreFeedback} />
          <div className="storage-actions storage-actions--end">
            <Button type="button" variant="outline" disabled={restoring} onClick={() => { setRestoreFeedback(null); setConfirmed(false) }}>Cancel</Button>
            <Button type="button" variant="danger" disabled={restoring} onClick={restore}>{restoring ? 'Restoring…' : 'Restore database'}</Button>
          </div>
        </div>
      </Dialog>
    </div>
  )
}

export const adminSections = [
  { id: 'google-oauth', label: 'Google OAuth', icon: KeyRound },
  { id: 'processing', label: 'Processing', icon: Images },
  { id: 'workers', label: 'Workers', icon: Server },
  { id: 'jobs', label: 'Jobs', icon: ListChecks },
  { id: 'system-health', label: 'System health', icon: Activity },
  { id: 'system-update', label: 'System update', icon: ArrowUpCircle },
  { id: 'database', label: 'Backup & restore', icon: Archive },
]

export function adminSectionId(hash: string) {
  return parseSettingsHash(hash.startsWith('#') ? hash : `#${hash}`)?.section ?? undefined
}

function FilterTabs({ section, value, available }: { section: 'workers' | 'jobs'; value: AdminFilter; available: readonly AdminFilter[] }) {
  return <nav aria-label={section === 'workers' ? 'Filter workers' : 'Filter jobs'} className="flex flex-wrap gap-x-1 border-b border-line text-[13px] font-semibold">
    {available.map((filter) => <Link key={filter} to={filteredHash(section, filter)} aria-current={value === filter ? 'page' : undefined}
      className={cn('-mb-px border-b-2 px-2 py-2 hover:text-ink', value === filter ? 'border-accent text-accent' : 'border-transparent text-dim')}>{adminFilterLabels[filter]}</Link>)}
  </nav>
}

export function SettingsAdministration({ active, onGoogleAvailability }: {
  active: string; onGoogleAvailability: (configured: boolean | 'unknown') => void
}) {
  // Keep an active backfill running when switching sections, but don't fetch workers before first use.
  const hash = useLocation().hash.slice(1)
  const parsed = parseSettingsHash(hash)
  const tab: ProcessingTab = adminSection ? parsed?.tab ?? 'thumbnails' : 'thumbnails'
  const filter: AdminFilter = parsed?.filter ?? 'all'
  const aiAvailable = Boolean(adminSection)
  const processingTabs = processingTabsFor(aiAvailable)
  const filters = adminFiltersFor(aiAvailable)
  const effectiveFilter: AdminFilter = filters.includes(filter) ? filter : 'all'
  const extensionOpen = aiAvailable && (active === 'processing' || active === 'workers' || active === 'jobs')
  const [visitedAi, setVisitedAi] = useState(false)
  useEffect(() => { if (extensionOpen) setVisitedAi(true) }, [extensionOpen])
  const extensionPanel = !aiAvailable ? null
    : active === 'processing' && tab === 'ai' ? 'processing-ai'
    : active === 'processing' && tab === 'index' ? 'processing-index'
    : active === 'workers' && (effectiveFilter === 'all' || effectiveFilter === 'ai') ? 'workers-ai'
    : active === 'jobs' && (effectiveFilter === 'all' || effectiveFilter === 'ai') ? 'jobs-ai'
    : null
  return <>
    <div hidden={active !== 'google-oauth'}><GoogleOAuthSettings onAvailability={onGoogleAvailability} /></div>
    {active === 'processing' && <section className="storage-stack processing-view">
      <h3 className="font-semibold">Processing</h3>
      <p className="storage-meta">Choose what runs automatically on new files.</p>
      <nav aria-label="Processing" className="flex flex-wrap gap-x-1 border-b border-line text-[13px] font-semibold">
        {processingTabs.map((id) => <Link key={id} to={processingHash(id)} aria-current={tab === id ? 'page' : undefined}
          className={cn('-mb-px border-b-2 px-2 py-2 hover:text-ink', tab === id ? 'border-accent text-accent' : 'border-transparent text-dim')}>{processingTabLabels[id]}</Link>)}
      </nav>
      <div hidden={tab !== 'thumbnails'}><MediaProcessing /></div>

    </section>}
    {active === 'workers' && <section className="storage-stack processing-view">
      <h3 className="font-semibold">Workers</h3>
      <p className="storage-meta">Manage where processing runs.</p>
      <FilterTabs section="workers" value={effectiveFilter} available={filters} />
      <div hidden={effectiveFilter !== 'all' && effectiveFilter !== 'thumbnails'}><MediaWorkers /></div>
      <div hidden={effectiveFilter !== 'all' && effectiveFilter !== 'compression'}><CompressionWorkersAdmin /></div>

    </section>}
    {active === 'jobs' && <section className="storage-stack processing-view">
      <h3 className="font-semibold">Jobs</h3>
      <p className="storage-meta">Track progress and retry failed tasks.</p>
      <FilterTabs section="jobs" value={effectiveFilter} available={filters} />
      <div hidden={effectiveFilter !== 'all' && effectiveFilter !== 'thumbnails'}><MediaJobs /></div>
      <div hidden={effectiveFilter !== 'all' && effectiveFilter !== 'compression'}><CompressionJobsAdmin /></div>

    </section>}
    {visitedAi && <div className="processing-extension" hidden={!extensionOpen || !extensionPanel}><AdminExtension panel={extensionPanel} /></div>}
    <div hidden={active !== 'system-health'}><SystemHealthSettings active={active === 'system-health'} /></div>
    <div hidden={active !== 'system-update'}><SystemUpdateSettings active={active === 'system-update'} /></div>
    <div hidden={active !== 'database'}><DatabaseSettings /></div>
  </>
}
