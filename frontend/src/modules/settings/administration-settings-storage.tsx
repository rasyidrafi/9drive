import { SettingsSectionTitle } from '@/components/ui/settings-section-header'
import { useVisited } from './settings-panel'
import type { ComponentType, ReactNode } from 'react'
import { useDriveListing } from '@/lib/use-drive-listing'
import { loadRoutingPolicy, routingPath, modeDescription } from '@/modules/storage/routing'
import { ArrowRight, Link2, Plus, RefreshCw, Unplug } from 'lucide-react'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { formatDate } from '@/lib/api'
import { accountName, getAccountMetrics, providerLabel, type ConnectedAccount } from '@/modules/storage/metrics'
import { useGoogleStorageConnect, useStorageAccounts } from '@/modules/storage/storage-connections'
import { useStorageToast } from '@/modules/storage/storage-feedback'
import { displayBytes } from '@/modules/storage/storage-format'
import { ProviderBadge, StorageNotice } from '@/modules/storage/storage-ui'
import { SettingsDetailHeader } from './detail'
import { S3ConnectDialog } from './administration-settings-s3-dialog'
import { useDisconnectAccount, useQuotaSync, useS3Connection } from './administration-settings-storage-state'

type StorageLinkComponent = ComponentType<{ to: string; className?: string; children: ReactNode }>
type Connections = ReturnType<typeof useStorageAccounts>
type QuotaSync = ReturnType<typeof useQuotaSync>
type DisconnectAccount = ReturnType<typeof useDisconnectAccount>
type GoogleConnection = ReturnType<typeof useGoogleStorageConnect>

const MAX_ACCOUNT_SKELETON_ROWS = 8

function AccessLoading({ admin }: { admin: string }) {
  return <LoadingRegion label="Checking access…" className="storage-stack">
    <div className="storage-row"><Bone w={144} h={23} />{admin === 'system-health' && <Bone w={122} h={36} />}</div>
  </LoadingRegion>
}

function UploadDestination({ LinkComponent }: { LinkComponent: StorageLinkComponent }) {
  const { data, pending } = useDriveListing({ path: routingPath, load: loadRoutingPolicy, fallbackError: 'Routing unavailable' })
  return <div className="mt-6">
    <SettingsSectionTitle>New uploads</SettingsSectionTitle>
    {pending ? <LoadingRegion label="Loading upload routing…" className="flex h-5 items-center"><Bone w="52%" h={12} /></LoadingRegion> : (
      <p className="storage-meta">{data ? modeDescription[data.policy.mode] : 'Choose a default destination for new uploads.'}</p>
    )}
    <LinkComponent className="settings-link mt-2" to="/quota#quota-routing">Change routing <ArrowRight size={15} /></LinkComponent>
  </div>
}

const etagModeLabels: Record<string, string> = { auto: 'auto-detected', strong: 'strong', dated: 'date + digest' }

function StorageAccountRow({ account, syncingId, loading, onSync, onDisconnect }: {
  account: ConnectedAccount; syncingId: string | null; loading: boolean
  onSync: (account: ConnectedAccount) => void; onDisconnect: (account: ConnectedAccount) => void
}) {
  const { used } = getAccountMetrics(account)
  const synced = account.storageAccount?.lastSyncedAt
  const label = accountName(account)
  const actionsDisabled = syncingId !== null || loading
  const syncTitle = synced !== null && synced !== undefined && synced !== '' ? `Last synced ${formatDate(synced)}` : 'Sync quota'
  return <div className="storage-row connection-row">
    <div className="storage-identity"><ProviderBadge provider={account.provider} />
      <div><h3>{label}</h3><p className="storage-meta">
        {account.email !== label ? account.email : providerLabel(account.provider)} · {used === null ? 'Usage unknown' : `${displayBytes(used)} used`}{account.s3StorageConfig ? ` · ETag ${etagModeLabels[account.s3StorageConfig.etagMode] ?? account.s3StorageConfig.etagMode}` : ''}
      </p></div>
    </div>
    <div className="storage-actions">
      <Button type="button" size="sm" variant="ghost" onClick={() => onSync(account)} disabled={actionsDisabled} loading={syncingId === account.id}
        aria-label={`Sync quota for ${label}`} title={syncTitle}>
        <RefreshCw size={15} aria-hidden="true" />Sync
      </Button>
      <Button type="button" size="sm" variant="ghost" className="text-danger" title="Disconnect"
        aria-label={`Disconnect ${label}`} onClick={() => onDisconnect(account)} disabled={actionsDisabled}>
        <Unplug size={16} />
      </Button>
    </div>
  </div>
}

function StorageAccountSkeletons({ accountSlots }: { accountSlots: number }) {
  const rows = Math.min(accountSlots, MAX_ACCOUNT_SKELETON_ROWS)
  return <LoadingRegion label="Loading connected storage…">
    {accountSlots === 0 && <div className="flex h-[45px] items-center"><Bone w={148} h={13} /></div>}
    {[...new Array(rows).keys()].map((index) => <div key={index} className="storage-row connection-row">
      <div className="storage-identity"><Bone w={22} h={22} /><Lines width="40%" /></div>
      <div className="storage-actions"><Bone w={68} h={16} /><Bone w={36} h={16} /></div>
    </div>)}
  </LoadingRegion>
}

function StorageAccountsBody({ connections, accountSlots, sync, disconnect }: {
  connections: Connections; accountSlots: number; sync: QuotaSync; disconnect: DisconnectAccount
}) {
  if (connections.accounts === null) return connections.loading ? <StorageAccountSkeletons accountSlots={accountSlots} /> : null
  if (connections.accounts.length === 0) return <p className="storage-muted py-3">No storage connected.</p>
  return <>{connections.accounts.map((account) => <StorageAccountRow key={account.id} account={account}
    syncingId={sync.syncingId} loading={connections.loading} onSync={(item) => void sync.sync(item)} onDisconnect={disconnect.request} />)}</>
}

function GoogleDriveRow({ accounts, checkingGoogle, isAdmin, googleAvailable, google, LinkComponent }: {
  accounts: ConnectedAccount[] | null; checkingGoogle: boolean; isAdmin: boolean
  googleAvailable: boolean | 'unknown' | null; google: GoogleConnection; LinkComponent: StorageLinkComponent
}) {
  const hasGoogle = accounts?.some((account) => account.provider === 'google_drive') === true
  return <div className="storage-row connection-row">
    <div className="storage-identity"><ProviderBadge provider="google_drive" /><div><h3>Google Drive</h3>
      <p className="storage-meta">{accounts === null ? <Bone w={98} h={20} /> : hasGoogle ? 'Add another account' : 'Not connected'}</p></div></div>
    {checkingGoogle ? <div className="w-32"><LoadingRegion label="Checking Google Drive…"><Bone w={122} h={18} /></LoadingRegion></div> : isAdmin && googleAvailable === false ? <LinkComponent className="settings-link" to="#google-oauth">Set up OAuth <ArrowRight size={15} /></LinkComponent> : (
      <Button type="button" size="sm" variant="ghost" onClick={() => void google.connect()} disabled={google.connecting}><Link2 size={15} />Connect Google Drive</Button>
    )}
  </div>
}

function StorageConnectionsSection({ connections, accountSlots, sync, disconnect, checkingGoogle, isAdmin, googleAvailable, google, onOpenS3, LinkComponent }: {
  connections: Connections; accountSlots: number; sync: QuotaSync; disconnect: DisconnectAccount
  checkingGoogle: boolean; isAdmin: boolean; googleAvailable: boolean | 'unknown' | null; google: GoogleConnection
  onOpenS3: () => void; LinkComponent: StorageLinkComponent
}) {
  return <section aria-labelledby="settings-storage">
    <SettingsDetailHeader id="settings-storage" title="Storage connections" actions={
      <Button size="sm" type="button" onClick={onOpenS3}><Plus size={16} />Connect S3</Button>
    } />
    {connections.error !== '' && <div className="storage-row"><StorageNotice feedback={{ text: connections.error, error: true }} />
      <Button type="button" variant="outline" size="sm" onClick={() => void connections.refresh()} disabled={connections.loading}>Retry accounts</Button></div>}
    <StorageAccountsBody connections={connections} accountSlots={accountSlots} sync={sync} disconnect={disconnect} />
    <GoogleDriveRow accounts={connections.accounts} checkingGoogle={checkingGoogle} isAdmin={isAdmin} googleAvailable={googleAvailable} google={google} LinkComponent={LinkComponent} />
    <div className="storage-row mt-3">
      <span className="storage-meta">{connections.accounts !== null && `${connections.accounts.length} connected ${connections.accounts.length === 1 ? 'account' : 'accounts'}`}</span>
      <LinkComponent to="/quota" className="settings-link">Quota tracker <ArrowRight size={15} /></LinkComponent>
    </div>
    <UploadDestination LinkComponent={LinkComponent} />
  </section>
}

function DisconnectDialog({ disconnect }: { disconnect: DisconnectAccount }) {
  const account = disconnect.account
  return <Dialog open={account !== null} busy={disconnect.disconnecting} title="Disconnect storage?" description="Existing files on this account may no longer be accessible from 9Drive." className="storage-dialog" onClose={disconnect.cancel}>
    {account !== null && <div className="storage-stack">
      <div className="storage-identity storage-inset"><ProviderBadge provider={account.provider} /><div><p className="font-semibold">{accountName(account)}</p><p className="storage-meta">{providerLabel(account.provider)}</p></div></div>
      {disconnect.error !== '' && <StorageNotice feedback={{ text: disconnect.error, error: true }} />}
      <div className="storage-actions storage-actions--end"><Button type="button" variant="outline" onClick={disconnect.cancel} disabled={disconnect.disconnecting}>Cancel</Button><Button type="button" variant="danger" onClick={() => void disconnect.disconnect()} loading={disconnect.disconnecting}><Unplug size={16} aria-hidden="true" />Disconnect</Button></div>
    </div>}
  </Dialog>
}

function StorageContent({ active, admin, roleConfirmed, profileError, connections, accountSlots, sync, disconnect, checkingGoogle, isAdmin, googleAvailable, google, onOpenS3, LinkComponent }: {
  active: string; admin: string | undefined; roleConfirmed: boolean; profileError: string; connections: Connections
  accountSlots: number; sync: QuotaSync; disconnect: DisconnectAccount; checkingGoogle: boolean; isAdmin: boolean
  googleAvailable: boolean | 'unknown' | null; google: GoogleConnection; onOpenS3: () => void; LinkComponent: StorageLinkComponent
}) {
  const visited = useVisited(active === 'storage')
  if (admin !== undefined && !roleConfirmed && profileError === '' && active !== 'compression') return <AccessLoading admin={admin} />
  if (!visited) return null
  return <div hidden={active !== 'storage'}><StorageConnectionsSection connections={connections} accountSlots={accountSlots} sync={sync} disconnect={disconnect}
    checkingGoogle={checkingGoogle} isAdmin={isAdmin} googleAvailable={googleAvailable} google={google} onOpenS3={onOpenS3} LinkComponent={LinkComponent} /></div>
}

export function StorageManagement({ active, admin, isAdmin, roleConfirmed, profileError, googleAvailable, checkingGoogle, LinkComponent }: {
  active: string; admin: string | undefined; isAdmin: boolean; roleConfirmed: boolean; profileError: string
  googleAvailable: boolean | 'unknown' | null; checkingGoogle: boolean; LinkComponent: StorageLinkComponent
}) {
  const connections = useStorageAccounts()
  const accountSlots = useLayoutCount('storage-accounts', { resolved: connections.accounts?.length, fallback: 1 })
  const { toast, report } = useStorageToast()
  const google = useGoogleStorageConnect(report)
  const sync = useQuotaSync(report)
  const disconnect = useDisconnectAccount(report)
  const s3 = useS3Connection(report)
  const openS3 = () => s3.setOpen(true)
  return <>
    {toast}
    <StorageContent active={active} admin={admin} roleConfirmed={roleConfirmed} profileError={profileError}
      connections={connections} accountSlots={accountSlots} sync={sync} disconnect={disconnect}
      checkingGoogle={checkingGoogle} isAdmin={isAdmin} googleAvailable={googleAvailable} google={google}
      onOpenS3={openS3} LinkComponent={LinkComponent} />
    <S3ConnectDialog s3={s3} />
    <DisconnectDialog disconnect={disconnect} />
  </>
}
