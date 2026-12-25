import { EmptySkeleton, useLayoutCount } from '@/components/ui/skeleton'
import { Link } from 'react-router-dom'
import { EmptyState } from '@/components/ui/empty-state'
import { useToast } from '@/components/ui/toast'
import { useEffect, useState, type ReactNode } from 'react'
import { ExternalLink, Link2, Link2Off, UserMinus, Users } from 'lucide-react'
import { PageHeader } from '@/components/drive/PageHeader'
import { Button, buttonVariants } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { apiFetch, formatBytes, formatDate } from '@/lib/api'
import { useDriveListing } from '@/lib/use-drive-listing'
import { ResourceLabel, ResourceNotice, ResourceState } from '@/components/drive/ResourceUI'

type Invite = {
  id: string
  email: string
  role: string
  status: string
  targetType: 'file' | 'folder'
  target: { name: string; mimeType?: string; sizeBytes?: string } | null
  createdAt: string
}

type Share = {
  id: string
  url: string | null
  createdAt: string
  expiresAt: string | null
  file: { id: string; name: string; mimeType: string; sizeBytes: string }
}

type Revocation = { type: 'link'; share: Share } | { type: 'invite'; invite: Invite }
type HiddenRows<T> = { from: T; ids: Set<string> }

function loadInvites(path: string, signal: AbortSignal) {
  return apiFetch<{ sent: Invite[]; received: Invite[] }>(path, { signal, cache: 'no-store' })
}

function loadLinks(path: string, signal: AbortSignal) {
  return apiFetch<{ shares: Share[] }>(path, { signal, cache: 'no-store' })
}

function SharedSection({ id, title, description, children }: { id: string; title: string; description: string; children: ReactNode }) {
  return <section className="folio-resource-section" aria-labelledby={id}>
    <div className="folio-resource-heading">
      <div><h2 id={id} tabIndex={-1}>{title}</h2><p className="text-sm text-dim">{description}</p></div>
    </div>
    <div className="folio-resource-list">{children}</div>
  </section>
}

function InviteRow({ invite, onRevoke }: { invite: Invite; onRevoke?: () => void }) {
  const name = invite.target?.name ?? 'Unavailable item'
  return <li className="folio-resource-row">
    <ResourceLabel name={name} folder={invite.targetType === 'folder'} mimeType={invite.target?.mimeType}>
      {onRevoke ? <>Invited {invite.email} · {formatDate(invite.createdAt)}</>
        : <>{invite.targetType === 'folder' ? 'Folder' : 'File'}{invite.target?.sizeBytes ? ` · ${formatBytes(invite.target.sizeBytes)}` : ''}</>}
    </ResourceLabel>
    <div className="folio-resource-actions">
      <span className="folio-resource-chip">{invite.role}</span>
      <span className={`folio-resource-chip${invite.status === 'accepted' ? ' is-accepted' : ''}`}>{invite.status}</span>
      {onRevoke && <Button type="button" size="sm" variant="danger" aria-label={`Revoke invitation for ${name} sent to ${invite.email}`} onClick={onRevoke}>
        <UserMinus size={16} aria-hidden="true" />Revoke invite
      </Button>}
    </div>
  </li>
}

export function SharedPage() {
  const links = useDriveListing('/files/shared-links', loadLinks, 'Could not load public links.')
  const invites = useDriveListing('/invites', loadInvites, 'Could not load invitations.')
  const { reload: reloadInvites } = invites
  const [revocation, setRevocation] = useState<Revocation | null>(null)
  const [hiddenLinks, setHiddenLinks] = useState<HiddenRows<typeof links.data>>()
  const [hiddenInvites, setHiddenInvites] = useState<HiddenRows<typeof invites.data>>()
  const [working, setWorking] = useState(false)
  const [actionError, setActionError] = useState('')
  const { toast, notify } = useToast()
  const [manualCopy, setManualCopy] = useState<string | null>(null)

  useEffect(() => {
    function onInvitesChanged() { void reloadInvites() }
    window.addEventListener('9drive:invites-changed', onInvitesChanged)
    return () => window.removeEventListener('9drive:invites-changed', onInvitesChanged)
  }, [reloadInvites])

  const shares = links.data?.shares.filter(({ id }) => !hiddenLinks || hiddenLinks.from !== links.data || !hiddenLinks.ids.has(id)) ?? []
  const sent = invites.data?.sent.filter(({ id }) => !hiddenInvites || hiddenInvites.from !== invites.data || !hiddenInvites.ids.has(id)) ?? []
  const received = invites.data?.received ?? []

  const loading = (links.pending || invites.pending) && !links.error && !invites.error && !shares.length && !sent.length && !received.length
  const sharedSlots = useLayoutCount('shared', links.data && invites.data ? shares.length + sent.length + received.length : undefined, 0)
  const empty = !!links.data && !!invites.data && !links.error && !invites.error &&
    !shares.length && !sent.length && !received.length

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url)
      notify('Public link copied')
    } catch {
      setManualCopy(url)
    }
  }

  function confirmRevocation(action: Revocation) {
    setActionError('')
    setRevocation(action)
  }

  async function revoke() {
    if (!revocation || working) return
    const action = revocation
    setWorking(true)
    setActionError('')
    try {
      if (action.type === 'link') {
        await apiFetch(`/files/${encodeURIComponent(action.share.file.id)}/share`, { method: 'DELETE' })
        // The endpoint disables every app share for the file, not just this row.
        const removed = shares.filter(({ file }) => file.id === action.share.file.id).map(({ id }) => id)
        setHiddenLinks((previous) => ({
          from: links.data,
          ids: new Set([...(previous && previous.from === links.data ? previous.ids : []), ...removed]),
        }))
        notify('Public links turned off for this file.')
        void links.reload()
      } else {
        await apiFetch(`/invites/${encodeURIComponent(action.invite.id)}`, { method: 'DELETE' })
        setHiddenInvites((previous) => ({
          from: invites.data,
          ids: new Set([...(previous && previous.from === invites.data ? previous.ids : []), action.invite.id]),
        }))
        notify('Invitation revoked.')
        window.dispatchEvent(new Event('9drive:invites-changed'))
      }
      setRevocation(null)
      requestAnimationFrame(() => {
        if (document.activeElement === document.body) {
          (document.getElementById(action.type === 'link' ? 'shared-public-links' : 'shared-invited') ?? document.querySelector<HTMLElement>('#shared-empty, .folio-resource-heading h2'))?.focus()
        }
      })
    } catch (error) {
      setActionError(error instanceof Error ? error.message : 'Could not change sharing. Please try again.')
    } finally {
      setWorking(false)
    }
  }

  const closeRevocation = () => { if (!working) setRevocation(null) }
  return (
    <>
      <PageHeader title="Shared" description={empty || (loading && !sharedSlots) ? undefined : "Manage who can access your files and see what others have shared with you."} />
      {toast}

      {loading && !sharedSlots ? <EmptySkeleton label="Loading shared items…" /> : empty ? <div id="shared-empty" tabIndex={-1}>
        <EmptyState illustration="shared" title="Nothing shared yet"
          description="Public links and invitations appear here. To share a file, open its menu in My drive."
          action={<Link className={buttonVariants()} to="/all-files">Browse files</Link>} />
      </div> : <>
        {(links.pending || links.error || shares.length > 0) && <SharedSection id="shared-public-links" title="Public links" description="Anyone with an active link can view and download its file.">
          {links.pending ? <ResourceState icon={Link2} title="Loading public links…" pending /> : links.error && !links.data
            ? <ResourceState icon={Link2Off} title="Could not load public links" error onRetry={() => void links.reload()} />
            : <>
              {links.error && <ResourceNotice error>Could not refresh public links. <button type="button" className="underline" onClick={() => void links.reload()}>Try again</button></ResourceNotice>}
              <ul>{shares.map((share) => <li key={share.id} className="folio-resource-row">
                <ResourceLabel name={share.file.name} mimeType={share.file.mimeType}>
                  {formatBytes(share.file.sizeBytes)} · {share.expiresAt ? `Expires ${formatDate(share.expiresAt)}` : `Shared ${formatDate(share.createdAt)}`}
                  {!share.url && ' · Link address unavailable'}
                </ResourceLabel>
                <div className="folio-resource-actions">
                  {share.url && <>
                    <a className="inline-flex h-9 items-center gap-2 rounded-[10px] px-3 text-sm font-semibold hover:bg-inset" href={share.url} target="_blank" rel="noopener noreferrer" aria-label={`Open public link for ${share.file.name} (new tab)`}>
                      <ExternalLink size={16} aria-hidden="true" />Open
                    </a>
                    <Button type="button" size="sm" variant="outline" aria-label={`Copy public link for ${share.file.name}`} onClick={() => { if (share.url) void copyLink(share.url) }}>
                      <Link2 size={16} aria-hidden="true" />Copy link
                    </Button>
                  </>}
                    <Button type="button" size="sm" variant="danger" aria-label={`Turn off public links for ${share.file.name}`} onClick={() => confirmRevocation({ type: 'link', share })}>
                      <Link2Off size={16} aria-hidden="true" />Turn off
                    </Button>
                  </div>
                </li>)}</ul>
            </>}
        </SharedSection>}

        {(invites.pending || invites.error || received.length > 0) && <SharedSection id="shared-with-you" title="Shared with you" description="Invitations you’ve received for files and folders.">
          {invites.pending ? <ResourceState icon={Users} title="Loading invitations…" pending /> : invites.error && !invites.data
            ? <ResourceState icon={Users} title="Could not load invitations" error onRetry={() => void invites.reload()} />
            : <>
              {invites.error && <ResourceNotice error>Could not refresh invitations. <button type="button" className="underline" onClick={() => void invites.reload()}>Try again</button></ResourceNotice>}
              <ul>{received.map((invite) => <InviteRow key={invite.id} invite={invite} />)}</ul>
            </>}
        </SharedSection>}

        {sent.length > 0 && <SharedSection id="shared-invited" title="Invitations you sent" description="Access you’ve granted to specific people.">
          <ul>{sent.map(invite => <InviteRow key={invite.id} invite={invite} onRevoke={() => confirmRevocation({ type: 'invite', invite })} />)}</ul>
        </SharedSection>}
      </>}

      {revocation && <Dialog open title={revocation.type === 'link' ? 'Turn off public links?' : 'Revoke invitation?'}
        description={revocation.type === 'link'
          ? 'All 9Drive public links and embeds for this file will stop working. Invitations and separate storage-provider links are not changed.'
          : 'This removes the invitation. Any public links for the item are not changed.'}
        onClose={closeRevocation}>
        <p className="break-words font-semibold">{revocation.type === 'link' ? revocation.share.file.name : revocation.invite.target?.name ?? 'Unavailable item'}</p>
        {revocation.type === 'invite' && <p className="break-all text-dim">{revocation.invite.email}</p>}
        {actionError && <ResourceNotice error>{actionError}</ResourceNotice>}
        <div className="mt-5 flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={working} onClick={closeRevocation}>Cancel</Button>
          <Button type="button" variant="danger" disabled={working} onClick={() => void revoke()}>
            {working ? 'Updating…' : revocation.type === 'link' ? 'Turn off links' : 'Revoke invite'}
          </Button>
        </div>
      </Dialog>}

      {manualCopy && <Dialog open title="Copy public link" description="Automatic copying is unavailable. Select and copy the link below." onClose={() => setManualCopy(null)}>
        <label htmlFor="shared-copy-url" className="mb-1 block text-sm font-semibold">Public link</label>
        <Input id="shared-copy-url" type="url" readOnly value={manualCopy} onFocus={(event) => event.currentTarget.select()} />
      </Dialog>}
    </>
  )
}
