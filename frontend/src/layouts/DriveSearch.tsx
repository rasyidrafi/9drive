import { driveLocation } from '@/lib/drive-listing'
import { useRef, useState, type FormEvent, type Ref } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router-dom'
import { SearchField } from '@/components/ui/search-field'
import { SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { DriveLayoutContext } from './DriveLayout'

type Props = Pick<DriveLayoutContext, 'accounts'> & {
  ref: Ref<HTMLFormElement>
  open: boolean
  onOpenChange: (open: boolean) => void
}

const megabyte = 1024 * 1024
const filterKeys = ['kind', 'accountId', 'minSize', 'maxSize', 'startDate', 'endDate']

export function DriveSearch({ ref, open, onOpenChange, accounts }: Props) {
  const [params] = useSearchParams()
  const [query, setQuery] = useState(params.get('q') ?? '')
  const { pathname } = useLocation()
  const navigate = useNavigate()
  const filterToggleRef = useRef<HTMLButtonElement>(null)
  const filtered = filterKeys.some((key) => params.has(key))

  function cancelFilters() {
    filterToggleRef.current?.focus()
    onOpenChange(false)
  }

  function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault()
    const data = new FormData(event.currentTarget)
    const next = new URLSearchParams()
    const folder = params.get('folderId')
    if ((pathname === '/all-files' || pathname === '/search') && folder) next.set('folderId', folder)
    const query = String(data.get('q') ?? '').trim()
    if (query) next.set('q', query)
    if ((event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') !== 'clear') {
      for (const key of filterKeys) {
        // Closed filters retain the exact URL values; cancelling discards unsaved edits.
        const value = open ? data.get(key) : params.get(key)
        if (!value) continue
        if (open && key.endsWith('Size')) next.set(key, String(Math.round(Number(value) * megabyte)))
        else if (open && key.endsWith('Date')) next.set(key, new Date(String(value)).toISOString())
        else next.set(key, String(value))
      }
    }
    onOpenChange(false)
    navigate(driveLocation(next))
  }

  return (
    <form role="search" ref={ref} className="folio-search" onSubmit={submit}>
      <SearchField name="q" label="Search drive" placeholder="Search drive" clearLabel="Clear drive search"
        shortcut="/" value={query} onChange={setQuery} />
      <span className="folio-search-divider" aria-hidden="true" />
      <button type="submit" hidden>Search</button>
      <button ref={filterToggleRef} type="button" className="folio-filter-toggle" data-filtered={filtered} aria-label="Search filters" aria-expanded={open} onClick={() => onOpenChange(!open)}>
        <SlidersHorizontal size={17} strokeWidth={1.8} />
      </button>
      {open && (
        <div className="folio-popover folio-filters">
          <div className="flex items-center justify-between">
            <strong>Advanced search</strong>
            <button type="submit" value="clear" formNoValidate>Clear filters</button>
          </div>
          <label>File type
            <select name="kind" defaultValue={params.get('kind') ?? ''}>
              <option value="">All types</option>
              <option value="image">Image</option>
              <option value="video">Video</option>
              <option value="pdf">PDF</option>
              <option value="doc">Document</option>
              <option value="archive">Archive</option>
            </select>
          </label>
          <label>Connected account
            <select name="accountId" defaultValue={params.get('accountId') ?? ''} key={accounts.length}>
              <option value="">All accounts</option>
              {accounts.map((account) => <option key={account.id} value={account.id}>{account.email} ({account.provider})</option>)}
            </select>
          </label>
          <div className="grid grid-cols-2 gap-3">
            <label>Min size (MB)<input type="number" min="0" step="any" name="minSize" defaultValue={params.has('minSize') ? Number(params.get('minSize')) / megabyte : ''} /></label>
            <label>Max size (MB)<input type="number" min="0" step="any" name="maxSize" defaultValue={params.has('maxSize') ? Number(params.get('maxSize')) / megabyte : ''} /></label>
            <label>Start date<input type="date" name="startDate" defaultValue={params.get('startDate')?.split('T')[0]} /></label>
            <label>End date<input type="date" name="endDate" defaultValue={params.get('endDate')?.split('T')[0]} /></label>
          </div>
          <div className="flex justify-end gap-2">
            <Button variant="outline" size="sm" type="button" onClick={cancelFilters}>Cancel</Button>
            <Button size="sm" type="submit">Apply filters</Button>
          </div>
        </div>
      )}
    </form>
  )
}
