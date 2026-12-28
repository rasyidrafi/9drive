import { useEffect, useRef, useState } from 'react'
import { useToast } from '@/components/ui/toast'
import { apiFetch } from '@/lib/api'
import { useDriveListing } from '@/lib/use-drive-listing'
import type { Share } from '@/modules/sharing/public-link-row'
import type { Invite } from '@/modules/sharing/shared-sections'

type Revocation = { type: 'link'; share: Share } | { type: 'invite'; invite: Invite }
type HiddenRows<T> = { from: T; ids: Set<string> }

function loadInvites(path: string, signal: AbortSignal) {
  return apiFetch<{ sent: Invite[]; received: Invite[] }>(path, { signal, cache: 'no-store' })
}

function loadLinks(path: string, signal: AbortSignal) {
  return apiFetch<{ shares: Share[] }>(path, { signal, cache: 'no-store' })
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
  const invites = useDriveListing({
    path: '/invites',
    load: loadInvites,
    fallbackError: 'Could not load invitations.',
  })
  const { reload: reloadInvites } = invites
  const { visible: shares, hide: hideLinks } = useHiddenRows(links.data, links.data?.shares)
  const { visible: sent, hide: hideInvites } = useHiddenRows(invites.data, invites.data?.sent)
  const { toast, notify } = useToast()

  useEffect(() => {
    function onInvitesChanged() {
      void reloadInvites()
    }
    window.addEventListener('9drive:invites-changed', onInvitesChanged)
    return () => window.removeEventListener('9drive:invites-changed', onInvitesChanged)
  }, [reloadInvites])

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
    invites,
    shares,
    sent,
    received: invites.data?.received ?? [],
    toast,
    notify,
    confirmation,
    confirmRevocation,
  }
}
