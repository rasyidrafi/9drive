import { useId } from 'react'
import type { DetachedIdentity } from './api'
import { detachedLabel, useDetachedPeople } from './detached-people-state'
import { DetachedListStatus, DetachedPager, DetachedSearchField } from './detached-people-list'

export function DetachedIdentityChooser({ selected, onSelect }: {
  selected: DetachedIdentity | null; onSelect: (identity: DetachedIdentity | null) => void
}) {
  const group = useId()
  const search = useDetachedPeople()
  const eligible = search.page?.items.filter(identity => !identity.hidden)
  return <div className="grid gap-2">
    <DetachedSearchField query={search.query} onChange={query => { onSelect(null); search.setQuery(query) }} />
    <DetachedListStatus search={search} />
    {eligible?.length === 0 && <p role="status" className="text-sm text-dim">No available saved names on this page.</p>}
    {eligible !== undefined && eligible.length > 0 && <fieldset className="grid max-h-48 gap-1 overflow-y-auto">
      <legend className="sr-only">Choose a saved name</legend>
      {eligible.map(identity => <label key={identity.id} className="flex min-h-9 items-center gap-2 text-sm">
        <input type="radio" name={group} checked={selected?.id === identity.id} onChange={() => onSelect(identity)} />
        <span>{detachedLabel(identity)} · No album</span>
      </label>)}
    </fieldset>}
    <DetachedPager search={search} />
  </div>
}
