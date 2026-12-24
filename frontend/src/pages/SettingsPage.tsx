import { useEffect, useState, type FormEvent } from 'react'
import { Skeleton } from '@/components/ui/skeleton'
import { ArrowRight, Database, Link2, RefreshCw, Unplug } from 'lucide-react'
import { Link } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/drive/PageHeader'
import { apiFetch, formatDate } from '@/lib/api'
import { getGravatarUrl } from '@/lib/gravatar'
import { getStoredUser, updateStoredUser, type AuthUser } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { accountName, providerLabel, type ConnectedAccount } from '@/pages/storage-metrics'
import { errorMessage, ProviderBadge, storageChanged, StorageNotice, StorageValues, useGoogleStorageConnect, useStorageAccounts, type Feedback } from '@/pages/storage-settings-ui'
import { SettingsAdministration } from '@/pages/settings-administration'

const emptyS3Form = { name: '', bucket: '', region: 'us-east-1', endpoint: '', accessKeyId: '', secretAccessKey: '', forcePathStyle: false, quotaBytes: '' }

export function SettingsPage() {
  const [user, setUser] = useState(getStoredUser)
  const [roleConfirmed, setRoleConfirmed] = useState(false)
  const [profileError, setProfileError] = useState('')
  const [profileAttempt, setProfileAttempt] = useState(0)
  const [avatar, setAvatar] = useState('')
  const email = user?.email
  const isAdmin = roleConfirmed && user?.role === 'admin'
  const [googleAvailable, setGoogleAvailable] = useState<boolean | null>(null)
  const [googleFeedback, setGoogleFeedback] = useState<Feedback | null>(null)
  const { connect, connecting } = useGoogleStorageConnect(setGoogleFeedback)

  const { accounts, loading, error, refresh } = useStorageAccounts()
  const [accountId, setAccountId] = useState('')
  const selected = accounts?.find((account) => account.id === accountId) ?? accounts?.[0]
  const [storageFeedback, setStorageFeedback] = useState<Feedback | null>(null)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [disconnecting, setDisconnecting] = useState(false)
  const [disconnectAccount, setDisconnectAccount] = useState<ConnectedAccount | null>(null)
  const [disconnectError, setDisconnectError] = useState('')

  const [s3Open, setS3Open] = useState(false)
  const [s3Form, setS3Form] = useState(emptyS3Form)
  const [connectingS3, setConnectingS3] = useState(false)
  const [s3Error, setS3Error] = useState('')

  useEffect(() => {
    const controller = new AbortController()
    void apiFetch<{ user: AuthUser }>('/auth/me', { signal: controller.signal }).then(({ user }) => {
      if (controller.signal.aborted) return
      updateStoredUser(user)
      setUser(user)
      setRoleConfirmed(true)
    }).catch((reason) => {
      if (!controller.signal.aborted) setProfileError(errorMessage(reason, 'Could not verify your profile.'))
    })
    return () => controller.abort()
  }, [profileAttempt])

  useEffect(() => {
    let active = true
    setAvatar('')
    void getGravatarUrl(email, 96).then((url) => { if (active) setAvatar(url) }).catch(() => undefined)
    return () => { active = false }
  }, [email])

  async function sync(account: ConnectedAccount) {
    setSyncingId(account.id)
    setStorageFeedback(null)
    try {
      await apiFetch(`/connected-accounts/${encodeURIComponent(account.id)}/sync-quota`, { method: 'POST' })
      storageChanged()
      setStorageFeedback({ text: `Quota synced for ${accountName(account)}.` })
    } catch (reason) {
      setStorageFeedback({ text: errorMessage(reason, `Could not sync quota for ${accountName(account)}.`), error: true })
    } finally {
      setSyncingId(null)
    }
  }

  async function disconnect() {
    if (!disconnectAccount || disconnecting) return
    setDisconnecting(true)
    setDisconnectError('')
    setStorageFeedback(null)
    try {
      await apiFetch(`/connected-accounts/${encodeURIComponent(disconnectAccount.id)}`, { method: 'DELETE' })
      setDisconnectAccount(null)
      setStorageFeedback({ text: `${accountName(disconnectAccount)} disconnected.` })
      storageChanged()
    } catch (reason) {
      setDisconnectError(errorMessage(reason, 'Could not disconnect this storage account.'))
    } finally {
      setDisconnecting(false)
    }
  }

  function closeS3() {
    if (connectingS3) return
    setS3Open(false)
    setS3Error('')
    setS3Form(emptyS3Form)
  }

  async function connectS3(event: FormEvent) {
    event.preventDefault()
    if (connectingS3) return
    setS3Error('')
    const { name, bucket, region, endpoint, quotaBytes } = s3Form
    if (!name.trim() || !bucket.trim() || !region.trim()) {
      setS3Error('Enter a display name, bucket, and region.')
      return
    }
    if (quotaBytes && (!/^\d+$/.test(quotaBytes) || BigInt(quotaBytes) > 9223372036854775807n)) {
      setS3Error('Enter a quota between 0 and 9,223,372,036,854,775,807 bytes, or leave it blank.')
      return
    }
    setConnectingS3(true)
    setStorageFeedback(null)
    try {
      const { account } = await apiFetch<{ account: ConnectedAccount }>('/connected-accounts/s3', {
        method: 'POST',
        body: JSON.stringify({ ...s3Form, name: name.trim(), bucket: bucket.trim(), region: region.trim(), endpoint: endpoint.trim() || undefined, quotaBytes: quotaBytes || null }),
      })
      setS3Open(false)
      setS3Form(emptyS3Form)
      setAccountId(account.id)
      setStorageFeedback({ text: `${accountName(account)} connected.` })
      storageChanged()
    } catch (reason) {
      setS3Error(errorMessage(reason, 'Could not connect S3 storage.'))
    } finally {
      setConnectingS3(false)
    }
  }

  function changeS3(key: keyof typeof emptyS3Form, value: string | boolean) {
    setS3Form((form) => ({ ...form, [key]: value }))
  }

  return (
    <div className="storage-page">
      <PageHeader title="Settings" description="Manage your profile and storage connections."
        actions={<Button type="button" onClick={() => setS3Open(true)}><Database size={17} aria-hidden="true" />Connect S3</Button>} />

      <section aria-labelledby="settings-profile">
        <h2 className="storage-section-head" id="settings-profile">Profile</h2>
        <div className="storage-panel">
          <div className="storage-row">
            <div className="storage-identity items-center">
              {avatar ? <img src={avatar} alt="" className="storage-avatar" onError={() => setAvatar('')} /> : <span className="storage-avatar" aria-hidden="true">{(user?.name || email || '?').trim().charAt(0).toUpperCase() || '?'}</span>}
              <div><h3>{user?.name || 'Your account'}</h3>{email && <p className="storage-meta">{email}</p>}</div>
            </div>
            {isAdmin && <span className="storage-meta">Administrator</span>}
          </div>
          {profileError && <><StorageNotice feedback={{ text: profileError, error: true }} /><Button type="button" variant="outline" size="sm" onClick={() => { setProfileError(''); setProfileAttempt((value) => value + 1) }}>Retry profile</Button></>}
        </div>
      </section>

      <section aria-labelledby="settings-storage">
        <div className="storage-row storage-section-head">
          <h2 id="settings-storage">Storage connections</h2>
          <Link to="/quota" className="storage-link inline-flex items-center gap-1">View quota tracker<ArrowRight size={15} aria-hidden="true" /></Link>
        </div>
        <div className="storage-panel storage-panel--rows">
          <div className="storage-stack">
            <h3>Connected accounts</h3>
            {error && <div className="storage-row"><StorageNotice feedback={{ text: error, error: true }} /><Button type="button" variant="outline" size="sm" onClick={refresh} disabled={loading}>Retry accounts</Button></div>}
            <StorageNotice feedback={storageFeedback} />
            {accounts === null ? (loading && <Skeleton label="Loading connected storage…" />) : selected ? (
              <>
                <div className="storage-controls"><div className="storage-field"><label htmlFor="settings-storage-account">Account</label><select id="settings-storage-account" value={selected.id} onChange={(event) => { setAccountId(event.target.value); setStorageFeedback(null) }}>
                  {accounts.map((account) => <option key={account.id} value={account.id}>{accountName(account)} · {providerLabel(account.provider)}</option>)}
                </select></div></div>
                <div className="storage-inset storage-stack">
                  <div className="storage-row">
                    <div className="storage-identity"><ProviderBadge provider={selected.provider} /><div><h3>{accountName(selected)}</h3><p className="storage-meta">{providerLabel(selected.provider)}{selected.email !== accountName(selected) && ` · ${selected.email}`}</p></div></div>
                    <div className="storage-actions">
                      <Button type="button" size="sm" variant="outline" onClick={() => void sync(selected)} disabled={Boolean(syncingId) || loading}>
                        <RefreshCw size={15} className={cn(syncingId === selected.id && 'animate-spin')} aria-hidden="true" />{syncingId === selected.id ? 'Syncing…' : 'Sync quota'}
                      </Button>
                      <Button type="button" size="sm" variant="danger" onClick={() => { setDisconnectError(''); setDisconnectAccount(selected) }} disabled={Boolean(syncingId) || loading}><Unplug size={15} aria-hidden="true" />Disconnect</Button>
                    </div>
                  </div>
                  <StorageValues account={selected} />
                  {selected.storageAccount?.lastSyncedAt && <p className="storage-meta">Last synced <time dateTime={selected.storageAccount.lastSyncedAt}>{formatDate(selected.storageAccount.lastSyncedAt)}</time></p>}
                </div>
              </>
            ) : <p className="storage-muted">No connected storage yet. Add an S3-compatible bucket or connect Google Drive if it’s enabled.</p>}
          </div>

          <div>
            <div className="storage-row">
              <div className="storage-identity"><ProviderBadge provider="google_drive" /><div><h3>Google Drive</h3><p className="storage-meta">Optional. Connect one or more accounts if Google is configured for this server.</p></div></div>
              {isAdmin && googleAvailable === false ? <a className="storage-link" href="#google-oauth">Set up Google OAuth</a> : (
                <Button type="button" variant="outline" onClick={connect} disabled={connecting}><Link2 size={16} aria-hidden="true" />{connecting ? 'Opening Google…' : 'Connect Google Drive'}</Button>
              )}
            </div>
            <StorageNotice feedback={googleFeedback} />
          </div>
        </div>
      </section>

      {isAdmin && <SettingsAdministration onGoogleAvailability={setGoogleAvailable} />}

      <Dialog open={s3Open} title="Connect S3 storage" description="Add a bucket from AWS or another S3-compatible provider." className="storage-dialog max-w-xl" onClose={closeS3}>
        <form className="storage-stack" onSubmit={connectS3}>
          <fieldset disabled={connectingS3} className="storage-stack">
            <label className="storage-field">Display name<Input value={s3Form.name} onChange={(event) => changeS3('name', event.target.value)} maxLength={191} required /></label>
            <div className="storage-columns">
              <label className="storage-field">Bucket<Input value={s3Form.bucket} onChange={(event) => changeS3('bucket', event.target.value)} maxLength={191} required spellCheck={false} /></label>
              <label className="storage-field">Region<Input value={s3Form.region} onChange={(event) => changeS3('region', event.target.value)} maxLength={191} required spellCheck={false} /></label>
            </div>
            <label className="storage-field">Endpoint URL (optional)<Input type="url" value={s3Form.endpoint} onChange={(event) => changeS3('endpoint', event.target.value)} spellCheck={false} placeholder="https://…" /></label>
            <div className="storage-columns">
              <label className="storage-field">Access key ID<Input value={s3Form.accessKeyId} onChange={(event) => changeS3('accessKeyId', event.target.value)} autoComplete="off" spellCheck={false} required /></label>
              <label className="storage-field">Secret access key<Input type="password" value={s3Form.secretAccessKey} onChange={(event) => changeS3('secretAccessKey', event.target.value)} autoComplete="new-password" required /></label>
            </div>
            <label className="storage-field">Quota in bytes (optional)<Input inputMode="numeric" pattern="[0-9]+" maxLength={19} value={s3Form.quotaBytes} aria-describedby="s3-quota-hint" onChange={(event) => changeS3('quotaBytes', event.target.value)} /><span className="storage-meta" id="s3-quota-hint">Leave blank for no 9Drive cap. Your provider’s limits still apply.</span></label>
            <label className="storage-check"><input type="checkbox" checked={s3Form.forcePathStyle} onChange={(event) => changeS3('forcePathStyle', event.target.checked)} />Force path-style requests</label>
          </fieldset>
          {s3Error && <StorageNotice feedback={{ text: s3Error, error: true }} />}
          <div className="storage-actions storage-actions--end"><Button type="button" variant="outline" onClick={closeS3} disabled={connectingS3}>Cancel</Button><Button type="submit" disabled={connectingS3}>{connectingS3 ? 'Connecting…' : 'Connect S3'}</Button></div>
        </form>
      </Dialog>

      <Dialog open={Boolean(disconnectAccount)} title="Disconnect storage?" description="Existing files on this account may no longer be accessible from 9Drive." className="storage-dialog" onClose={() => { if (!disconnecting) setDisconnectAccount(null) }}>
        {disconnectAccount && <div className="storage-stack">
          <div className="storage-identity storage-inset"><ProviderBadge provider={disconnectAccount.provider} /><div><p className="font-semibold">{accountName(disconnectAccount)}</p><p className="storage-meta">{providerLabel(disconnectAccount.provider)}</p></div></div>
          {disconnectError && <StorageNotice feedback={{ text: disconnectError, error: true }} />}
          <div className="storage-actions storage-actions--end"><Button type="button" variant="outline" onClick={() => setDisconnectAccount(null)} disabled={disconnecting}>Cancel</Button><Button type="button" variant="danger" onClick={disconnect} disabled={disconnecting}><Unplug size={16} aria-hidden="true" />{disconnecting ? 'Disconnecting…' : 'Disconnect'}</Button></div>
        </div>}
      </Dialog>
    </div>
  )
}
