import { Link2, Link2Off, UserMinus, Users } from 'lucide-react'
import type { ReactNode } from 'react'
import { ResourceLabel, ResourceNotice, ResourceState } from '@/components/drive/ResourceUI'
import { Button } from '@/components/ui/button'
import { formatBytes, formatDate } from '@/lib/api'
import { PublicLinkRow, type Share } from '@/modules/sharing/public-link-row'
import '@/components/drive/folio-drive.css'

export type Invite = {
  id: string
  email: string
  role: string
  status: string
  targetType: 'file' | 'folder'
  target: { name: string; mimeType?: string; sizeBytes?: string } | null
  createdAt: string
}

type Listing = {
  pending: boolean
  error: string | undefined
  data: unknown
  reload: () => Promise<void> | undefined
}

function SharedSection({
  id,
  title,
  action,
  children,
}: {
  id: string
  title: string
  action?: ReactNode
  children: ReactNode
}) {
  return (
    <section className="folio-resource-section" aria-labelledby={id}>
      <div className="folio-section">
        <h2 id={id} tabIndex={-1}>
          {title}
        </h2>
        {action}
      </div>
      <div className="folio-resource-list">{children}</div>
    </section>
  )
}

function InviteRow({ invite, onRevoke }: { invite: Invite; onRevoke?: () => void }) {
  const { name = 'Unavailable item', sizeBytes = '', mimeType } = invite.target ?? {}
  const isFolder = invite.targetType === 'folder'
  return (
    <li className="folio-resource-row">
      <ResourceLabel name={name} folder={isFolder} mimeType={mimeType}>
        {onRevoke ? (
          <>
            Invited {invite.email} · {formatDate(invite.createdAt)}
            {sizeBytes !== '' ? ` · ${formatBytes(sizeBytes)}` : ''}
          </>
        ) : (
          <>
            {isFolder ? 'Folder' : 'File'}
            {sizeBytes !== '' ? ` · ${formatBytes(sizeBytes)}` : ''}
          </>
        )}
      </ResourceLabel>
      <div className="folio-resource-actions">
        <span className="folio-resource-chip">{invite.role}</span>
        <span
          className={`folio-resource-chip${invite.status === 'accepted' ? ' is-accepted' : ''}`}
        >
          {invite.status}
        </span>
        {onRevoke && (
          <Button
            type="button"
            size="sm"
            variant="danger"
            aria-label={`Revoke invitation for ${name} sent to ${invite.email}`}
            onClick={onRevoke}
          >
            <UserMinus size={16} aria-hidden="true" />
            Revoke invite
          </Button>
        )}
      </div>
    </li>
  )
}

function SharedListing({
  listing,
  label,
  icon,
  errorIcon = icon,
  children,
}: {
  listing: Listing
  label: string
  icon: typeof Link2
  errorIcon?: typeof Link2
  children: ReactNode
}) {
  const hasError = Boolean(listing.error)
  const retry = () => void listing.reload()
  if (listing.pending) return <ResourceState icon={icon} title={`Loading ${label}…`} pending />
  if (hasError && listing.data === undefined)
    return (
      <ResourceState icon={errorIcon} title={`Could not load ${label}`} error onRetry={retry} />
    )
  return (
    <>
      {hasError && (
        <ResourceNotice error>
          Could not refresh {label}.{' '}
          <button type="button" className="underline" onClick={retry}>
            Try again
          </button>
        </ResourceNotice>
      )}
      {children}
    </>
  )
}

export function PublicLinks({
  listing,
  shares,
  onCopy,
  onRevoke,
  action,
}: {
  listing: Listing
  shares: Share[]
  onCopy: (url: string) => Promise<void>
  onRevoke: (share: Share) => void
  action?: ReactNode
}) {
  if (!listing.pending && !Boolean(listing.error) && shares.length === 0) return null
  return (
    <SharedSection
      id="shared-public-links"
      title="Public links"
      action={action}
    >
      <SharedListing listing={listing} label="public links" icon={Link2} errorIcon={Link2Off}>
        <ul>
          {shares.map((share) => (
            <PublicLinkRow
              key={share.id}
              share={share}
              onCopy={onCopy}
              onRevoke={() => onRevoke(share)}
            />
          ))}
        </ul>
      </SharedListing>
    </SharedSection>
  )
}

type InviteListing = Listing & {
  page: number
  goPrevious: (() => void) | undefined
  goNext: (() => void) | undefined
}

export function showInviteSection(listing: InviteListing, count: number) {
  return listing.pending || Boolean(listing.error) || Boolean(listing.goPrevious) || Boolean(listing.goNext) || count > 0
}

export function InviteSection({
  direction,
  listing,
  invites,
  onRevoke,
  action,
}: {
  direction: 'received' | 'sent'
  listing: InviteListing
  invites: Invite[]
  onRevoke?: (invite: Invite) => void
  action?: ReactNode
}) {
  if (!showInviteSection(listing, invites.length)) return null
  const isSent = direction === 'sent'
  const id = isSent ? 'shared-invited' : 'shared-with-you'
  return (
    <SharedSection
      id={id}
      title={isSent ? 'Invitations you sent' : 'Shared with you'}
      action={action}
    >
      <SharedListing listing={listing} label={`${direction} invitations`} icon={Users}>
        {invites.length > 0 ? (
          <ul>
            {invites.map((invite) => (
              <InviteRow key={invite.id} invite={invite} onRevoke={onRevoke && (() => onRevoke(invite))} />
            ))}
          </ul>
        ) : <ResourceNotice>No invitations on this page.</ResourceNotice>}
      </SharedListing>
      <InvitePageNavigation headingId={id} direction={direction} listing={listing} />
    </SharedSection>
  )
}

function InvitePageNavigation({ headingId, direction, listing }: {
  headingId: string
  direction: 'received' | 'sent'
  listing: InviteListing
}) {
  const { goNext, goPrevious, page } = listing
  if (goPrevious === undefined && goNext === undefined) return null

  function navigate(move: () => void) {
    document.getElementById(headingId)?.focus()
    move()
  }

  return (
    <nav aria-label={`${direction} invitation pages`} className="flex flex-wrap items-center gap-2 p-3">
      <Button type="button" variant="outline" size="sm" disabled={!goPrevious} onClick={() => goPrevious && navigate(goPrevious)}>
        Previous page
      </Button>
      <span aria-live="polite" className="text-sm text-dim">Page {page} · Sorting applies to this page</span>
      <Button type="button" variant="outline" size="sm" disabled={!goNext} onClick={() => goNext && navigate(goNext)}>
        Next page
      </Button>
    </nav>
  )
}
