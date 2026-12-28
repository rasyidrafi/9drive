import { useState } from 'react'
import { Link } from 'react-router'
import { PageHeader } from '@/components/drive/PageHeader'
import { ResourceNotice } from '@/components/drive/ResourceUI'
import { Button } from '@/components/ui/button'
import { buttonVariants } from '@/components/ui/button-variants'
import { Dialog } from '@/components/ui/dialog'
import { EmptyState } from '@/components/ui/empty-state'
import { Input } from '@/components/ui/input'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { EmptySkeleton } from '@/components/ui/skeleton'
import { PublicLinks, ReceivedInvites, SentInvites } from '@/modules/sharing/shared-sections'
import { SortPicker } from '@/modules/files/controls'
import { fileOrderChoices, orderResources } from '@/lib/file-pages'
import { useSharing } from '@/modules/sharing/use-sharing'

type Sharing = ReturnType<typeof useSharing>

function listingStatus({ links, invites, shares, sent, received }: Sharing) {
  const count = shares.length + sent.length + received.length
  const hasError = Boolean(links.error) || Boolean(invites.error)
  const bothLoaded = links.data !== undefined && invites.data !== undefined
  return {
    empty: bothLoaded && !hasError && count === 0,
    loading: (links.pending || invites.pending) && !hasError && count === 0,
    loadedCount: bothLoaded ? count : undefined,
  }
}

export function SharedPage() {
  const sharing = useSharing()
  const [manualCopy, setManualCopy] = useState<string | null>(null)
  const { loading, empty, loadedCount } = listingStatus(sharing)
  const sharedSlots = useLayoutCount('shared', { resolved: loadedCount, fallback: 0 })
  const showSkeleton = loading && sharedSlots === 0

  async function copyLink(url: string) {
    try {
      await navigator.clipboard.writeText(url)
      sharing.notify('Public link copied')
    } catch {
      setManualCopy(url)
    }
  }

  return (
    <>
      <PageHeader title="Shared" />
      {sharing.toast}
      <SharedContent
        sharing={sharing}
        showSkeleton={showSkeleton}
        empty={empty}
        onCopy={copyLink}
      />
      <RevocationDialog {...sharing.confirmation} />
      {manualCopy !== null && <CopyDialog url={manualCopy} onClose={() => setManualCopy(null)} />}
    </>
  )
}

function sectionVisibility(sharing: Sharing) {
  return {
    showPublicLinks: sharing.links.pending || Boolean(sharing.links.error) || sharing.shares.length > 0,
    showReceived: sharing.invites.pending || Boolean(sharing.invites.error) || sharing.received.length > 0,
  }
}

function SharedContent({
  sharing,
  showSkeleton,
  empty,
  onCopy,
}: {
  sharing: Sharing
  showSkeleton: boolean
  empty: boolean
  onCopy: (url: string) => Promise<void>
}) {
  const [order, setOrder] = useState('Newest first')
  if (showSkeleton) return <EmptySkeleton label="Loading shared items…" />
  if (empty)
    return (
      <div id="shared-empty" tabIndex={-1}>
        <EmptyState
          illustration="shared"
          title="Nothing shared yet"
          description="Public links and invitations appear here. To share a file, open its menu in My drive."
          action={
            <Link className={buttonVariants()} to="/all-files">
              Browse files
            </Link>
          }
        />
      </div>
    )
  const { showPublicLinks, showReceived } = sectionVisibility(sharing)
  const sort = <div className="folio-tools"><SortPicker label="Sort shared items" choices={fileOrderChoices} value={order} onChange={setOrder} /></div>
  return (
    <>
      <PublicLinks
        listing={sharing.links}
        action={showPublicLinks ? sort : undefined}
        shares={orderResources(sharing.shares, { order, resource: share => share.file })}
        onCopy={onCopy}
        onRevoke={(share) => sharing.confirmRevocation({ type: 'link', share })}
      />
      <ReceivedInvites listing={sharing.invites} action={!showPublicLinks && showReceived ? sort : undefined} invites={orderResources(sharing.received, { order, resource: invite => invite.target })} />
      <SentInvites
        action={!showPublicLinks && !showReceived ? sort : undefined}
        invites={orderResources(sharing.sent, { order, resource: invite => invite.target })}
        onRevoke={(invite) => sharing.confirmRevocation({ type: 'invite', invite })}
      />
    </>
  )
}

function CopyDialog({ url, onClose }: { url: string; onClose: () => void }) {
  return (
    <Dialog
      open
      title="Copy public link"
      description="Automatic copying is unavailable. Select and copy the link below."
      onClose={onClose}
    >
      <label htmlFor="shared-copy-url" className="mb-1 block text-sm font-semibold">
        Public link
      </label>
      <Input
        id="shared-copy-url"
        type="url"
        readOnly
        value={url}
        onFocus={(event) => event.currentTarget.select()}
      />
    </Dialog>
  )
}

const confirmationText = {
  link: {
    title: 'Turn off public links?',
    action: 'Turn off links',
    description:
      'All 9Drive public links and embeds for this file will stop working. Invitations and separate storage-provider links are not changed.',
  },
  invite: {
    title: 'Revoke invitation?',
    action: 'Revoke invite',
    description: 'This removes the invitation. Any public links for the item are not changed.',
  },
}

function RevocationDialog({
  revocation,
  working,
  actionError,
  revoke,
  closeRevocation,
}: Sharing['confirmation']) {
  if (!revocation) return null
  const text = confirmationText[revocation.type]
  const name =
    revocation.type === 'link'
      ? revocation.share.file.name
      : (revocation.invite.target?.name ?? 'Unavailable item')
  return (
    <Dialog open busy={working} title={text.title} description={text.description} onClose={closeRevocation}>
      <p className="break-words font-semibold">{name}</p>
      {revocation.type === 'invite' && (
        <p className="break-all text-dim">{revocation.invite.email}</p>
      )}
      {actionError && <ResourceNotice error>{actionError}</ResourceNotice>}
      <div className="mt-5 flex flex-wrap justify-end gap-2">
        <Button type="button" variant="outline" disabled={working} onClick={closeRevocation}>
          Cancel
        </Button>
        <Button type="button" variant="danger" loading={working} onClick={() => void revoke()}>
          {text.action}
        </Button>
      </div>
    </Dialog>
  )
}
