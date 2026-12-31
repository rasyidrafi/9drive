import { useEffect, useRef, useState } from 'react'
import { useToast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { useDriveListing } from '@/lib/use-drive-listing'
import type { Share } from '@/modules/sharing/public-link-row'
import type { Invite } from '@/modules/sharing/shared-sections'

type Revocation = { type: 'link'; share: Share } | { type: 'invite'; invite: Invite }
type HiddenRows<T> = { from: T; ids: Set<string> }
type InviteDirection = 'sent' | 'received'
type InvitePages = { sent: Invite[]; received: Invite[]; nextSentCursor: string | null; nextReceivedCursor: string | null }

function loadInvites(path: string, signal: AbortSignal) {
  return apiFetch<InvitePages>(path, { signal, cache: 'no-store' })
}

async function loadSentInvites(path: string, signal: AbortSignal) {
  const { sent: rows, nextSentCursor: nextCursor } = await loadInvites(path, signal)
  return { rows, nextCursor }
}

async function loadReceivedInvites(path: string, signal: AbortSignal) {
  const { received: rows, nextReceivedCursor: nextCursor } = await loadInvites(path, signal)
  return { rows, nextCursor }
}

function loadLinks(path: string, signal: AbortSignal) {
  return apiFetch<{ shares: Share[] }>(path, { signal, cache: 'no-store' })
}

function useInviteListing(direction: InviteDirection) {
  const [cursors, setCursors] = useState<string[]>([])
  const currentCursor = cursors.at(-1)
  const params = new URLSearchParams({ direction })
  if (currentCursor !== undefined) params.set(`${direction}Cursor`, currentCursor)
  const listing = useDriveListing({
    path: `/invites?${params}`,
    load: direction === 'sent' ? loadSentInvites : loadReceivedInvites,
    fallbackError: 'Could not load invitations.',
  })
  const nextCursor = listing.data?.nextCursor
  const goNext = typeof nextCursor === 'string' && nextCursor !== '' && nextCursor !== currentCursor
    ? () => setCursors([...cursors, nextCursor]) : undefined
  const goPrevious = cursors.length > 0 ? () => setCursors(cursors.slice(0, -1)) : undefined
  return { ...listing, rows: listing.data?.rows, page: cursors.length + 1, goNext, goPrevious }
}

function useHiddenRows<T extends { id: string }, D>(data: D, rows: T[] | undefined) {
  const [hidden, setHidden] = useState<HiddenRows<D>>()
  const omitted = hidden && hidden.from === data ? hidden.ids : undefined
  const visible = rows?.filter(({ id }) => !omitted?.has(id)) ?? []
  const hide = (ids: string[]) => {
    setHidden((previous) => {
      const alreadyHidden = previous && previous.from === data ? previous.ids : []
      return { from: data, ids: new Set([...alreadyHidden, ...ids]) }
    })
  }
  return { visible, hide }
}

function restoreSharingFocus(action: Revocation) {
  requestAnimationFrame(() => {
    if (document.activeElement !== document.body) return
    const heading = document.getElementById(
      action.type === 'link' ? 'shared-public-links' : 'shared-invited',
    )
    const target =
      heading ?? document.querySelector<HTMLElement>('#shared-empty, .folio-resource-section .folio-section h2')
    target?.focus()
  })
}

function useRevocation(submit: (action: Revocation) => Promise<void>) {
  const [revocation, setRevocation] = useState<Revocation | null>(null)
  const [working, setWorking] = useState(false)
  const [actionError, setActionError] = useState('')
  const inFlight = useRef(false)

  function confirmRevocation(action: Revocation) {
    setActionError('')
    setRevocation(action)
  }

  function closeRevocation() {
    if (!inFlight.current) setRevocation(null)
  }

  async function revoke() {
    if (!revocation || inFlight.current) return
    inFlight.current = true
    setWorking(true)
    setActionError('')
    try {
      await submit(revocation)
      setRevocation(null)
      restoreSharingFocus(revocation)
    } catch (error) {
      setActionError(
        error instanceof Error ? error.message : 'Could not change sharing. Please try again.',
      )
    } finally {
      inFlight.current = false
      setWorking(false)
    }
  }

  return {
    confirmation: { revocation, working, actionError, revoke, closeRevocation },
    confirmRevocation,
  }
}

export function useSharing() {
  const links = useDriveListing({
    path: '/files/shared-links',
    load: loadLinks,
    fallbackError: 'Could not load public links.',
  })
  const sentListing = useInviteListing('sent')
  const receivedListing = useInviteListing('received')
  const { reload: reloadSent } = sentListing
  const { reload: reloadReceived } = receivedListing
  const { visible: shares, hide: hideLinks } = useHiddenRows(links.data, links.data?.shares)
  const { visible: sent, hide: hideInvites } = useHiddenRows(sentListing.data, sentListing.rows)
  const { toast, notify } = useToast()

  useEffect(() => {
    function onInvitesChanged() {
      void reloadSent()
      void reloadReceived()
    }
    window.addEventListener('9drive:invites-changed', onInvitesChanged)
    return () => window.removeEventListener('9drive:invites-changed', onInvitesChanged)
  }, [reloadSent, reloadReceived])

  const { confirmation, confirmRevocation } = useRevocation(async (action) => {
    if (action.type === 'link') {
      const fileId = action.share.file.id
      await apiFetch(`/files/${encodeURIComponent(fileId)}/share`, { method: 'DELETE' })
      hideLinks(shares.filter(({ file }) => file.id === fileId).map(({ id }) => id))
      notify('Public links turned off for this file.')
      void links.reload()
    } else {
      await apiFetch(`/invites/${encodeURIComponent(action.invite.id)}`, { method: 'DELETE' })
      hideInvites([action.invite.id])
      notify('Invitation revoked.')
      window.dispatchEvent(new Event('9drive:invites-changed'))
    }
  })

  return {
    links,
    sentListing,
    receivedListing,
    shares,
    sent,
    received: receivedListing.rows ?? [],
    toast,
    notify,
    confirmation,
    confirmRevocation,
  }
}
