import { useEffect, useRef, useState } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { discardPeopleThumbnails } from '@/lib/thumbnail-session'
import { onSessionChange } from '@/lib/auth'
import { isStaleError, peopleApi, type DetachedIdentity, type DetachedIdentityPage } from './api'
import { DetachedListStatus, DetachedPager, DetachedSearchField } from './detached-people-list'
import { detachedLabel, useDetachedPeople } from './detached-people-state'

type DeleteTarget = { identity: DetachedIdentity; revision: number }

function SavedNames({ page, onDelete }: { page: DetachedIdentityPage; onDelete: (target: DeleteTarget) => void }) {
  if (page.items.length === 0) return <p role="status" className="text-sm text-dim">No saved names without an album.</p>
  return <ul className="grid max-h-64 gap-1 overflow-y-auto">
    {page.items.map(identity => <li key={identity.id} className="flex items-center justify-between gap-2 text-sm">
      <span className="min-w-0 break-words">{detachedLabel(identity)}{identity.hidden ? ' · Hidden' : ''}</span>
      <Button type="button" size="sm" variant="outline" aria-label={`Delete saved name: ${detachedLabel(identity)}`}
        onClick={() => onDelete({ identity, revision: page.revision })}>Delete</Button>
    </li>)}
  </ul>
}

function DeleteSavedName({ target, busy, onCancel, onConfirm }: {
  target: DeleteTarget; busy: boolean; onCancel: () => void; onConfirm: () => void
}) {
  return <div className="grid gap-3">
    <p className="text-sm">Permanently delete the saved name “{detachedLabel(target.identity)}”? This can’t be undone. No photos or model groups will be deleted.</p>
    <div className="flex justify-end gap-2">
      <Button type="button" variant="outline" disabled={busy} onClick={onCancel}>Cancel</Button>
      <Button type="button" variant="danger" loading={busy} onClick={onConfirm}>Delete permanently</Button>
    </div>
  </div>
}

function useSavedNameDeletion({ reload, onChange }: { reload: () => void; onChange: () => void }) {
  const write = useRef<AbortController | null>(null)
  const [busy, setBusy] = useState(false)
  const [target, setTarget] = useState<DeleteTarget | null>(null)
  const [notice, setNotice] = useState('')
  useEffect(() => () => write.current?.abort(), [])

  async function remove() {
    if (target === null || write.current !== null) return
    const controller = new AbortController()
    const { signal } = controller
    write.current = controller
    try {
      setBusy(true)
      setNotice('')
      await peopleApi.deleteDetached({ identityId: target.identity.id, revision: target.revision, signal })
      if (signal.aborted) return
      discardPeopleThumbnails([])
      onChange()
      setNotice('Saved name deleted.')
    } catch (error) {
      if (signal.aborted) return
      setNotice(isStaleError(error) ? 'Saved names changed. Review the updated list before trying again.' : 'Couldn’t confirm the deletion. Review the updated list before trying again.')
    } finally {
      write.current = null
      setBusy(false)
    }
    setTarget(null)
    reload()
  }
  return { busy, target, setTarget, notice, remove }
}

function SavedPeopleDialog({ onClose, onChange }: { onClose: () => void; onChange: () => void }) {
  const search = useDetachedPeople()
  const deletion = useSavedNameDeletion({ reload: search.reload, onChange })
  const { target, busy, notice, setTarget, remove } = deletion
  return <Dialog open title="Manage saved names" busy={busy} onClose={onClose}
    description="When the last model group is unlinked, its name is saved privately without an album.">
    <div className="grid gap-3">
      {notice !== '' && <p role="status" className="text-sm">{notice}</p>}
      {target === null ? <>
        <DetachedSearchField query={search.query} onChange={search.setQuery} />
        <DetachedListStatus search={search} />
        {search.page !== null && <SavedNames page={search.page} onDelete={setTarget} />}
        <DetachedPager search={search} />
      </> : <DeleteSavedName target={target} busy={busy} onCancel={() => setTarget(null)} onConfirm={() => { void remove() }} />}
    </div>
  </Dialog>
}

export function DetachedPeopleManager({ disabled, onChange }: { disabled: boolean; onChange: () => void }) {
  const [open, setOpen] = useState(false)
  useEffect(() => onSessionChange(() => setOpen(false)), [])
  return <>
    <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => setOpen(true)}>Manage saved names</Button>
    {open && <SavedPeopleDialog onClose={() => setOpen(false)} onChange={onChange} />}
  </>
}
