import { useId } from 'react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { PEOPLE_PAGE_SIZE } from './api'
import type { useDetachedPeople } from './detached-people-state'

const MAX_NAME_LENGTH = 191

export function DetachedSearchField({ query, onChange }: { query: string; onChange: (query: string) => void }) {
  const id = useId()
  return <div className="grid gap-2">
    <label htmlFor={id} className="text-sm font-semibold">Search saved names</label>
    <Input id={id} type="search" value={query} maxLength={MAX_NAME_LENGTH} onChange={event => onChange(event.target.value)}
      onKeyDown={event => { if (event.key === 'Enter') event.preventDefault() }} />
  </div>
}

export function DetachedListStatus({ search }: { search: ReturnType<typeof useDetachedPeople> }) {
  if (search.loading) return <p role="status" className="text-sm text-dim">Loading saved names…</p>
  if (search.page !== null) return null
  return <div role="status" className="flex flex-wrap items-center gap-2 text-sm">
    <span>{search.stale ? 'Saved names changed. Reload to continue.' : 'Couldn’t load saved names.'}</span>
    <Button type="button" size="sm" variant="outline" onClick={search.reload}>Reload saved names</Button>
  </div>
}

export function DetachedPager({ search }: { search: ReturnType<typeof useDetachedPeople> }) {
  const { page, offset, goTo } = search
  if (page === null || (offset === 0 && page.total <= PEOPLE_PAGE_SIZE)) return null
  return <nav aria-label="Saved name pages" className="flex items-center justify-between gap-2">
    <Button type="button" size="sm" variant="outline" disabled={offset === 0} onClick={() => goTo(offset - PEOPLE_PAGE_SIZE)}>Previous</Button>
    <span className="text-xs text-dim">Page {Math.floor(offset / PEOPLE_PAGE_SIZE) + 1}</span>
    <Button type="button" size="sm" variant="outline" disabled={offset + PEOPLE_PAGE_SIZE >= page.total} onClick={() => goTo(offset + PEOPLE_PAGE_SIZE)}>Next</Button>
  </nav>
}
