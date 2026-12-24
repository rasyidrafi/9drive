import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type FormEvent } from 'react'
import { AlertCircle, CheckCircle2, Download, RefreshCw, Upload } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { apiBlob, apiFetch, formatDate } from '@/lib/api'
import { clearAuthSession } from '@/lib/auth'
import { MachineLearningSettings } from '@/pages/settings-machine-learning'
import { errorMessage, StorageNotice, type Feedback } from '@/pages/storage-settings-ui'
import {
  createSystemHealthLoader, errorRateLabel, formatHealthCount, formatUptime,
} from '@/pages/system-health'
import './system-health.css'

type GoogleConfig = { exists: boolean; clientId?: string; redirectUri?: string; hasSecret?: boolean; defaultRedirectUri: string }

function GoogleOAuthSettings({ onAvailability }: { onAvailability: (configured: boolean) => void }) {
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
      if (!controller.signal.aborted) setReadError(errorMessage(reason, 'Could not load Google OAuth settings.'))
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
      setFeedback({ text: 'Google OAuth credentials saved.' })
    } catch (reason) {
      setFeedback({ text: errorMessage(reason, 'Could not save Google OAuth settings.'), error: true })
    } finally {
      setSaving(false)
    }
  }

  return (
    <div className="storage-stack" id="google-oauth">
      <div><h3>Google OAuth credentials</h3><p className="storage-meta">Optional. These credentials enable Google sign-in and Drive connections across this server.</p></div>
      {readError ? (
        <div className="storage-row"><StorageNotice feedback={{ text: readError, error: true }} /><Button type="button" variant="outline" size="sm" onClick={() => { setReadError(''); setAttempt((value) => value + 1) }}>Retry Google settings</Button></div>
      ) : !config ? <p className="storage-meta" role="status">Loading Google configuration…</p> : (
        <>
          <details className="storage-inset storage-meta">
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

function SystemHealthSettings() {
  const [loader] = useState(() => createSystemHealthLoader(
    (signal) => apiFetch('/system/health', { signal }),
  ))
  const snapshot = useSyncExternalStore(loader.subscribe, loader.getSnapshot, loader.getSnapshot)
  const { phase, data, error, checkedAt } = snapshot
  const loading = phase === 'loading'
  const errors = useMemo(() => data?.recentErrors ?? [], [data])
  const errorRate = data && data.requests > 0 && data.errors > 0 ? errorRateLabel(data.requests, data.errors) : null

  useEffect(() => () => loader.cancel(), [loader])

  const statusLabel = !data ? 'Not checked yet' : data.status === 'ok' ? 'Operating normally' : 'Degraded'
  const statusMessage = !data
    ? 'Current health is only read when you ask. Nothing is polled in the background.'
    : data.status === 'ok'
      ? 'Current health looks normal. Counts below cover this server since it started, not all-time history.'
      : 'Current health is degraded. Counts below cover this server since it started, not all-time history.'

  return (
    <div className="storage-stack" id="system-health">
      <div className="storage-row">
        <div className="storage-min">
          <h3>System health</h3>
          <p className="storage-meta">Current health only. Requests, errors and uptime reset when the server restarts — they are not historical totals.</p>
        </div>
        <div className="storage-actions">
          <Button type="button" variant="outline" size="sm" onClick={() => void loader.refresh()} disabled={loading} aria-describedby="system-health-status">
            <RefreshCw size={16} className={loading ? 'animate-spin' : undefined} aria-hidden="true" />{loading ? 'Checking…' : data ? 'Reload health' : 'Check health'}
          </Button>
        </div>
      </div>

      <p className="storage-notice system-health-notice" role="status" id="system-health-status" aria-live="polite" data-tone={data?.status === 'degraded' ? 'bad' : undefined}>
        {loading && !data ? <RefreshCw size={16} className="animate-spin" aria-hidden="true" /> : data
          ? (data.status === 'ok' ? <CheckCircle2 size={16} aria-hidden="true" /> : <AlertCircle size={16} aria-hidden="true" />)
          : <CheckCircle2 size={16} aria-hidden="true" />}
        <span>
          <strong>{loading && !data ? 'Checking current health…' : statusLabel}</strong>
          {` ${statusMessage}`}
          {checkedAt && !loading ? <> Last checked <time dateTime={checkedAt}>{formatDate(checkedAt)}</time>.</> : null}
        </span>
      </p>

      {error && <StorageNotice feedback={{ text: error, error: true }} />}

      {loading && !data && <p className="storage-meta" role="status">Loading current health…</p>}

      {!data && !loading && !error && (
        <p className="storage-meta">No health snapshot yet. Choose “Check health” to read the server’s current state.</p>
      )}

      {data && (
        <div className="storage-stack" aria-busy={loading}>
          <p className="storage-meta">Storage reflects the 500 most recently updated connections. A quota check older than 15 minutes is stale, not necessarily offline.</p>
          <dl className="storage-inset system-health-grid" aria-label="Current system diagnostics">
            <div><dt>Uptime</dt><dd>{formatUptime(data.uptimeSeconds)}</dd></div>
            <div><dt>Requests</dt><dd>{formatHealthCount(data.requests)}</dd></div>
            <div><dt>Errors</dt><dd data-tone={data.errors > 0 ? 'bad' : undefined}>{formatHealthCount(data.errors)}{errorRate ? <span className="storage-meta"> ({errorRate})</span> : null}</dd></div>
            <div><dt>Database</dt><dd data-tone={data.database === 'error' ? 'bad' : undefined}>{data.database === 'ok' ? 'Connected' : 'Unavailable'}</dd></div>
            <div><dt>Connected storage</dt><dd>{data.storageUnavailable ? 'Unavailable' : formatHealthCount(data.storage.connected)}</dd></div>
            <div><dt>Unhealthy</dt><dd data-tone={data.storage.unhealthy > 0 ? 'bad' : undefined}>{data.storageUnavailable ? 'Unavailable' : formatHealthCount(data.storage.unhealthy)}</dd></div>
            <div><dt>Stale</dt><dd>{data.storageUnavailable ? 'Unavailable' : formatHealthCount(data.storage.stale)}</dd></div>
          </dl>

          <div className="storage-stack">
            <h4 className="font-semibold">Recent errors</h4>
            {errors.length ? (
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
            ) : <p className="storage-meta">No recent errors recorded since the server started.</p>}
            <p className="storage-meta">Only method, route, status and request ID are shown — no error details. IDs in routes are hidden.</p>
          </div>
        </div>
      )}
    </div>
  )
}

function SystemUpdateSettings() {
  const [phase, setPhase] = useState<UpdatePhase>('idle')
  const [open, setOpen] = useState(false)
  const [log, setLog] = useState('')
  const [retries, setRetries] = useState(0)
  const logRef = useRef<HTMLDivElement>(null)
  const followLog = useRef(true)
  const running = phase === 'starting' || phase === 'running'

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
    if (open && container && followLog.current) container.scrollTop = container.scrollHeight
  }, [open, log])

  function showLog() {
    followLog.current = true
    setOpen(true)
  }

  async function startUpdate() {
    if (running || phase === 'unknown') return
    setLog('Starting system update…')
    setRetries(0)
    setPhase('starting')
    showLog()
    try {
      const result = await apiFetch<{ message: string; stdout?: string; stderr?: string }>('/system/update', { method: 'POST' })
      setLog([result.message, result.stdout, result.stderr].filter(Boolean).join('\n\n'))
      setPhase('stdout' in result ? 'success' : 'running')
    } catch (reason) {
      setLog(errorMessage(reason, 'Could not start the system update.'))
      setPhase('failure')
    }
  }

  return (
    <div className="storage-row">
      <div className="storage-min"><h3>System update</h3><p className="storage-meta">Pull the latest code using the server’s update setup. Services may restart.</p></div>
      <div className="storage-actions">
        {phase !== 'idle' && <Button type="button" variant="ghost" onClick={showLog}>View update log</Button>}
        <Button type="button" variant="outline" onClick={startUpdate} disabled={running || phase === 'unknown'}><RefreshCw size={16} aria-hidden="true" />{running ? 'Updating…' : 'Update code'}</Button>
      </div>
      <Dialog open={open} title={updateTitle[phase]} description="Update log from this server." className="storage-dialog max-w-2xl" onClose={() => setOpen(false)}>
        <div className="storage-stack">
          <div className="storage-log storage-inset" ref={logRef} tabIndex={0} role="region" aria-label="Update output" onScroll={(event) => {
            const container = event.currentTarget
            followLog.current = container.scrollHeight - container.scrollTop - container.clientHeight < 24
          }}><pre>{log}</pre></div>
          <p className="storage-meta" role="status">
            {running ? (retries ? `Waiting for the server to respond (attempt ${retries})…` : 'The update can continue in the background after you close this log.')
              : phase === 'unknown' ? 'No completion signal was received. Check the server before starting another update.' : phase === 'success' ? 'Reload when you’re ready to use the updated version.' : 'Review the log for details.'}
          </p>
          <div className="storage-actions storage-actions--end">
            <Button type="button" variant="outline" onClick={() => setOpen(false)}>Close</Button>
            {phase === 'success' && <Button type="button" onClick={() => window.location.reload()}>Reload page</Button>}
          </div>
        </div>
      </Dialog>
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
      <div><h3>Database backup and restore</h3><p className="storage-meta">Legacy SQLite file backups only. These controls do not back up or restore MySQL or files stored with your providers.</p></div>
      <div className="storage-columns">
        <div className="storage-stack content-start">
          <p className="storage-meta">Download a copy of the database on supported installations.</p>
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

export function SettingsAdministration({ onGoogleAvailability }: { onGoogleAvailability: (configured: boolean) => void }) {
  return (
    <section aria-labelledby="settings-administration">
      <div className="storage-section-head"><h2 id="settings-administration">Administration</h2><p className="storage-muted">Server settings and tools for administrators.</p></div>
      <div className="storage-panel storage-panel--rows">
        <GoogleOAuthSettings onAvailability={onGoogleAvailability} />
        <MachineLearningSettings />
        <SystemHealthSettings />
        <SystemUpdateSettings />
        <DatabaseSettings />
      </div>
    </section>
  )
}
