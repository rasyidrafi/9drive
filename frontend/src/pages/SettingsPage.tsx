import { discardThumbnails } from '@/lib/thumbnail-session'
import { useDriveListing } from '@/lib/use-drive-listing'
import { loadRoutingPolicy, routingPath, modeDescription } from './storage-routing'
import { useEffect, useLayoutEffect, useState, type FormEvent } from 'react'
import { Bone, Lines, LoadingRegion, useLayoutCount } from '@/components/ui/skeleton'
import { ArrowRight, HardDrive, Minimize2, Plus, UserRound, Link2, RefreshCw, Unplug } from 'lucide-react'
import { Link, useLocation } from 'react-router-dom'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { PageHeader } from '@/components/drive/PageHeader'
import { apiFetch, formatDate } from '@/lib/api'
import { getGravatarUrl } from '@/lib/gravatar'
import { getStoredUser, updateStoredUser, type AuthUser } from '@/lib/auth'
import { cn } from '@/lib/utils'
import { accountName, getAccountMetrics, providerLabel, type ConnectedAccount } from '@/pages/storage-metrics'
import { errorMessage, ProviderBadge, storageChanged, StorageNotice, displayBytes, useGoogleStorageConnect, useStorageAccounts, useStorageToast } from '@/pages/storage-settings-ui'
import { adminSectionId, adminSections, SettingsAdministration } from '@/pages/settings-administration'
import { parseSettingsHash, resolveSettingsSection, processingTabsFor, adminFiltersFor, processingHash, filteredHash, type AdminFilter, type ProcessingTab } from '@/pages/settings-navigation'
import { adminSection as aiAdminSection } from '@admin-extension'
import { CompressionSettings } from '@/pages/settings-compression'

const emptyS3Form = { name: '', bucket: '', region: 'us-east-1', endpoint: '', accessKeyId: '', secretAccessKey: '', forcePathStyle: false, quotaBytes: '' }

function UploadDestination() {
  const { data, pending } = useDriveListing(routingPath, loadRoutingPolicy, 'Routing unavailable')
  return <div className="mt-6">
    <h3>New uploads</h3>
    {pending ? <LoadingRegion label="Loading upload routing…" className="flex h-5 items-center"><Bone w="52%" h={12} /></LoadingRegion> : (
      <p className="storage-meta">{data ? modeDescription[data.policy.mode] : 'Choose a default destination for new uploads.'}</p>
    )}
    <Link className="settings-link mt-2" to="/quota#quota-routing">Change routing <ArrowRight size={15} /></Link>
  </div>
}

export function SettingsPage() {
  const [user, setUser] = useState(getStoredUser)
  const [roleConfirmed, setRoleConfirmed] = useState(false)
  const [profileError, setProfileError] = useState('')
  const [profileAttempt, setProfileAttempt] = useState(0)
  const [avatar, setAvatar] = useState('')
  const email = user?.email
  const isAdmin = roleConfirmed && user?.role === 'admin'
  const [googleAvailable, setGoogleAvailable] = useState<boolean | 'unknown' | null>(null)
  const { toast, report } = useStorageToast()
  const { connect, connecting } = useGoogleStorageConnect(report)
  const hash = useLocation().hash.slice(1)
  const parsedLocation = parseSettingsHash(hash)
  const admin = adminSectionId(hash)
  const active = resolveSettingsSection(hash, { isAdmin, adminReady: roleConfirmed })

  useLayoutEffect(() => {
    if (hash) window.scrollTo({ top: 0, behavior: 'instant' })
  }, [hash])

  const { accounts, loading, error, refresh } = useStorageAccounts()
  const accountSlots = useLayoutCount('storage-accounts', accounts?.length, 1)
  const [syncingId, setSyncingId] = useState<string | null>(null)
  const [disconnecting, setDisconnecting] = useState(false)
  const [disconnectAccount, setDisconnectAccount] = useState<ConnectedAccount | null>(null)
  const [disconnectError, setDisconnectError] = useState('')

  const checkingGoogle = !profileError && user?.role === 'admin' && googleAvailable === null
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
    try {
      await apiFetch(`/connected-accounts/${encodeURIComponent(account.id)}/sync-quota`, { method: 'POST' })
      storageChanged()
      report({ text: `Quota synced for ${accountName(account)}.` })
    } catch (reason) {
      report({ text: errorMessage(reason, `Could not sync quota for ${accountName(account)}.`), error: true })
    } finally {
      setSyncingId(null)
    }
  }

  async function disconnect() {
    if (!disconnectAccount || disconnecting) return
    setDisconnecting(true)
    setDisconnectError('')
    try {
      await apiFetch(`/connected-accounts/${encodeURIComponent(disconnectAccount.id)}`, { method: 'DELETE' })
      discardThumbnails()
      setDisconnectAccount(null)
      report({ text: `${accountName(disconnectAccount)} disconnected.` })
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
    try {
      const { account } = await apiFetch<{ account: ConnectedAccount }>('/connected-accounts/s3', {
        method: 'POST',
        body: JSON.stringify({ ...s3Form, name: name.trim(), bucket: bucket.trim(), region: region.trim(), endpoint: endpoint.trim() || undefined, quotaBytes: quotaBytes || null }),
      })
      setS3Open(false)
      setS3Form(emptyS3Form)
      report({ text: `${accountName(account)} connected.` })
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

  const aiAvailableNav = Boolean(aiAdminSection)
  const processingTabsNav = processingTabsFor(aiAvailableNav)
  const adminFiltersNav = adminFiltersFor(aiAvailableNav)
  const currentTab: ProcessingTab = parsedLocation?.tab ?? 'thumbnails'
  const currentFilter: AdminFilter = adminFiltersNav.includes(parsedLocation?.filter ?? 'all') ? (parsedLocation?.filter ?? 'all') : 'all'

  const sections = [
    { id: 'profile', label: 'Profile', icon: UserRound },
    { id: 'storage', label: 'Storage', icon: HardDrive },
    { id: 'compression', label: 'Compression', icon: Minimize2 },
    ...(isAdmin ? adminSections : []),
  ]
  const identity = <div className="storage-identity settings-user">
    {avatar ? <img src={avatar} alt="" className="storage-avatar" onError={() => setAvatar('')} />
      : <span className="storage-avatar" aria-hidden="true">{(user?.name || email || '?').trim().charAt(0).toUpperCase() || '?'}</span>}
    <div><strong>{user?.name || 'Your account'}</strong><p className="storage-meta">{isAdmin ? 'Administrator' : email}</p></div>
  </div>

  return (
    <div className="storage-page">
      {toast}
      {profileError && <div className="storage-row"><StorageNotice feedback={{ text: profileError, error: true }} />
        <Button type="button" variant="outline" size="sm" onClick={() => { setProfileError(''); setProfileAttempt(value => value + 1) }}>Retry profile</Button>
      </div>}
      <div className="settings-layout">
        <div className="settings-sidebar">
          <PageHeader title="Settings" />
          <nav className="settings-nav" aria-label="Settings sections">
            {identity}
            {!roleConfirmed && user?.role === 'admin' && !profileError && <div className="settings-admin-placeholder" aria-hidden="true">
              {adminSections.map(item => <Bone key={item.id} h={14} w={116} />)}
            </div>}
            {sections.map(({ id, icon: Icon, label }) => <div key={id}>
              {id === 'google-oauth' && <h2>Administration</h2>}
              <Link to={`#${id}`} aria-current={active === id ? 'page' : undefined}><Icon size={16} aria-hidden="true" />{label}</Link>
              {id === 'processing' && active === 'processing' && <div className="settings-subnav" role="group" aria-label="Processing views">
                {processingTabsNav.map((tab) => <Link key={tab} to={processingHash(tab)} aria-current={currentTab === tab ? 'page' : undefined} className="settings-subnav-link">{tab === 'thumbnails' ? 'Thumbnails' : tab === 'ai' ? 'AI features' : 'Index & people'}</Link>)}
              </div>}
              {(id === 'workers' || id === 'jobs') && active === id && <div className="settings-subnav" role="group" aria-label={id === 'workers' ? 'Filter workers' : 'Filter jobs'}>
                {adminFiltersNav.map((filter) => <Link key={filter} to={filteredHash(id, filter)} aria-current={currentFilter === filter ? 'page' : undefined} className="settings-subnav-link">{filter === 'all' ? 'All' : filter === 'thumbnails' ? 'Thumbnails' : filter === 'compression' ? 'Compression' : 'AI'}</Link>)}
              </div>}
            </div>)}
          </nav>
        </div>
        <div className="settings-content">
          {active === 'profile' && <section aria-label="Profile">
            <h2 className="storage-section-head">Profile</h2>
            <dl className="storage-stack">
              <div><dt className="storage-meta">Name</dt><dd>{user?.name || 'Not set'}</dd></div>
              <div><dt className="storage-meta">Email</dt><dd>{email}</dd></div>
              {roleConfirmed ? <div><dt className="storage-meta">Role</dt><dd>{isAdmin ? 'Administrator' : 'Member'}</dd></div> : <div><dt className="storage-meta">Role</dt><dd><Bone w={110} h={14} /></dd></div>}
            </dl>
          </section>}
          {active === 'compression' ? (
            <section aria-label="Compression">
              <CompressionSettings isAdmin={isAdmin} />
            </section>
          ) : admin && !roleConfirmed && !profileError ? <LoadingRegion label="Checking access…" className="storage-stack">
            <div className="storage-row"><Bone w={144} h={23} />{admin === 'system-health' && <Bone w={122} h={36} />}</div>
          </LoadingRegion> : active === 'storage' && (
            <section aria-labelledby="settings-storage">
              <div className="storage-row settings-section-title">
                <h2 id="settings-storage">Storage connections</h2>
                <Button size="sm" type="button" onClick={() => setS3Open(true)}><Plus size={16} />Connect S3</Button>
              </div>
              {error && <div className="storage-row"><StorageNotice feedback={{ text: error, error: true }} />
                <Button type="button" variant="outline" size="sm" onClick={refresh} disabled={loading}>Retry accounts</Button></div>}
              {accounts === null ? (loading && <LoadingRegion label="Loading connected storage…">
                {!accountSlots && <div className="flex h-[45px] items-center"><Bone w={148} h={13} /></div>}
                {Array.from({ length: Math.min(accountSlots, 8) }, (_, index) => <div key={index} className="storage-row connection-row">
                  <div className="storage-identity"><Bone w={22} h={22} /><Lines width="40%" /></div>
                  <div className="storage-actions"><Bone w={68} h={16} /><Bone w={36} h={16} /></div>
                </div>)}
              </LoadingRegion>) : !accounts.length ? (
                <p className="storage-muted py-3">No storage connected.</p>
              ) : accounts.map(account => {
                const { used } = getAccountMetrics(account)
                const synced = account.storageAccount?.lastSyncedAt
                return <div className="storage-row connection-row" key={account.id}>
                  <div className="storage-identity"><ProviderBadge provider={account.provider} />
                    <div><h3>{accountName(account)}</h3><p className="storage-meta">
                      {account.email !== accountName(account) ? account.email : providerLabel(account.provider)} · {used === null ? 'Usage unknown' : `${displayBytes(used)} used`}
                    </p></div>
                  </div>
                  <div className="storage-actions">
                    <Button type="button" size="sm" variant="ghost" onClick={() => void sync(account)} disabled={!!syncingId || loading}
                      aria-label={`Sync quota for ${accountName(account)}`} title={synced ? `Last synced ${formatDate(synced)}` : 'Sync quota'}>
                      <RefreshCw size={15} className={cn(syncingId === account.id && 'animate-spin')} />Sync
                    </Button>
                    <Button type="button" size="sm" variant="ghost" className="text-danger" title="Disconnect"
                      aria-label={`Disconnect ${accountName(account)}`} onClick={() => { setDisconnectError(''); setDisconnectAccount(account) }} disabled={!!syncingId || loading}>
                      <Unplug size={16} />
                    </Button>
                  </div>
                </div>
              })}
              <div className="storage-row connection-row">
                <div className="storage-identity"><ProviderBadge provider="google_drive" /><div><h3>Google Drive</h3>
                  <p className="storage-meta">{!accounts ? <Bone w={98} h={20} /> : accounts.some(a => a.provider === 'google_drive') ? 'Add another account' : 'Not connected'}</p></div></div>
                {checkingGoogle ? <div className="w-32"><LoadingRegion label="Checking Google Drive…"><Bone w={122} h={18} /></LoadingRegion></div> : isAdmin && googleAvailable === false ? <Link className="settings-link" to="#google-oauth">Set up OAuth <ArrowRight size={15} /></Link> : (
                  <Button type="button" size="sm" variant="ghost" onClick={connect} disabled={connecting}><Link2 size={15} />Connect Google Drive</Button>
                )}
              </div>
              <div className="storage-row mt-3">
                <span className="storage-meta">{accounts && `${accounts.length} connected ${accounts.length === 1 ? 'account' : 'accounts'}`}</span>
                <Link to="/quota" className="settings-link">Quota tracker <ArrowRight size={15} /></Link>
              </div>
              <UploadDestination />
            </section>
          )}
          {isAdmin && <SettingsAdministration active={active} onGoogleAvailability={setGoogleAvailable} />}
        </div>
      </div>

      <Dialog open={s3Open} title="Connect S3 storage" className="storage-dialog max-w-xl" onClose={closeS3}>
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
