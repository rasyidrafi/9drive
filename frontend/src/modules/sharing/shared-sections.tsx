import { Link2, Link2Off, UserMinus, Users } from 'lucide-react'
import type { ReactNode } from 'react'
import { ResourceLabel, ResourceNotice, ResourceState } from '@/components/drive/ResourceUI'
import { Button } from '@/components/ui/button'
import { formatBytes, formatDate } from '@/lib/api'
import { PublicLinkRow, type Share } from '@/modules/sharing/public-link-row'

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
  description,
  children,
}: {
  id: string
  title: string
  description: string
  children: ReactNode
}) {
  return (
    <section className="folio-resource-section" aria-labelledby={id}>
      <div className="folio-resource-heading">
        <div>
          <h2 id={id} tabIndex={-1}>
            {title}
          </h2>
          <p className="text-sm text-dim">{description}</p>
        </div>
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
}: {
  listing: Listing
  shares: Share[]
  onCopy: (url: string) => Promise<void>
  onRevoke: (share: Share) => void
}) {
  if (!listing.pending && !Boolean(listing.error) && shares.length === 0) return null
  return (
    <SharedSection
      id="shared-public-links"
      title="Public links"
      description="Anyone with an active link can view and download its file."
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

export function ReceivedInvites({ listing, invites }: { listing: Listing; invites: Invite[] }) {
  if (!listing.pending && !Boolean(listing.error) && invites.length === 0) return null
  return (
    <SharedSection
      id="shared-with-you"
      title="Shared with you"
      description="Invitations you’ve received for files and folders."
    >
      <SharedListing listing={listing} label="invitations" icon={Users}>
        <ul>
          {invites.map((invite) => (
            <InviteRow key={invite.id} invite={invite} />
          ))}
        </ul>
      </SharedListing>
    </SharedSection>
  )
}

export function SentInvites({
  invites,
  onRevoke,
}: {
  invites: Invite[]
  onRevoke: (invite: Invite) => void
}) {
  if (invites.length === 0) return null
  return (
    <SharedSection
      id="shared-invited"
      title="Invitations you sent"
      description="Access you’ve granted to specific people."
    >
      <ul>
        {invites.map((invite) => (
          <InviteRow key={invite.id} invite={invite} onRevoke={() => onRevoke(invite)} />
        ))}
      </ul>
    </SharedSection>
  )
}
