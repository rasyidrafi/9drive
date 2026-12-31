import { Select } from '@/components/ui/select'
import { driveDateFieldValue, driveLocation } from '@/lib/drive-listing'
import { useRef, useState, type FormEvent, type Ref } from 'react'
import { useLocation, useNavigate, useSearchParams } from 'react-router'
import { SearchField } from '@/components/ui/search-field'
import { SlidersHorizontal } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { DriveLayoutContext } from './DriveLayout'

type Props = Pick<DriveLayoutContext, 'accounts'> & {
  ref: Ref<HTMLFormElement>
  open: boolean
  onOpenChange: (open: boolean) => void
}

const bytesPerMegabyte = 1_048_576
const filterKeys = ['kind', 'accountId', 'minSize', 'maxSize', 'startDate', 'endDate']

function sizeField(params: URLSearchParams, key: string) {
  return params.has(key) ? Number(params.get(key)) / bytesPerMegabyte : ''
}

function SearchFilters({ params, accounts, onCancel }: Pick<Props, 'accounts'> & {
  params: URLSearchParams; onCancel: () => void
}) {
  return (
    <div className="folio-popover folio-filters">
      <div className="flex items-center justify-between">
        <strong>Advanced search</strong>
        <button type="submit" value="clear" formNoValidate>Clear filters</button>
      </div>
      <label htmlFor="drive-search-kind">File type
        <Select variant="sm" width="full" id="drive-search-kind" name="kind" defaultValue={params.get('kind') ?? ''}>
          <option value="">All types</option>
          <option value="image">Image</option>
          <option value="video">Video</option>
          <option value="pdf">PDF</option>
          <option value="doc">Document</option>
          <option value="archive">Archive</option>
        </Select>
      </label>
      <label htmlFor="drive-search-account">Connected account
        <Select variant="sm" width="full" id="drive-search-account" name="accountId" defaultValue={params.get('accountId') ?? ''} key={accounts.length}>
          <option value="">All accounts</option>
          {accounts.map((account) => <option key={account.id} value={account.id}>{account.email} ({account.provider})</option>)}
        </Select>
      </label>
      <div className="grid grid-cols-2 gap-3">
        <label>Min size (MB)<input type="number" min="0" step="any" name="minSize" defaultValue={sizeField(params, 'minSize')} /></label>
        <label>Max size (MB)<input type="number" min="0" step="any" name="maxSize" defaultValue={sizeField(params, 'maxSize')} /></label>
        <label>Start date<input type="date" name="startDate" defaultValue={driveDateFieldValue(params.get('startDate'))} /></label>
        <label>End date<input type="date" name="endDate" defaultValue={driveDateFieldValue(params.get('endDate'))} /></label>
      </div>
      <div className="flex justify-end gap-2">
        <Button variant="outline" size="sm" type="button" onClick={onCancel}>Cancel</Button>
        <Button size="sm" type="submit">Apply filters</Button>
      </div>
    </div>
  )
}

function appendFilters({ target, source, convertSizes }: {
  target: URLSearchParams; source: FormData | URLSearchParams; convertSizes: boolean
}) {
  for (const key of filterKeys) {
    const value = source.get(key)
    if (typeof value !== 'string' || value === '') continue
    target.set(key, convertSizes && key.endsWith('Size') ? String(Math.round(Number(value) * bytesPerMegabyte)) : value)
  }
}

function baseSearch({ pathname, params, data }: { pathname: string; params: URLSearchParams; data: FormData }) {
  const next = new URLSearchParams()
  const folder = params.get('folderId') ?? ''
  if ((pathname === '/all-files' || pathname === '/search') && folder !== '') next.set('folderId', folder)
  const field = data.get('q')
  const query = typeof field === 'string' ? field.trim() : ''
  if (query !== '') next.set('q', query)
  return next
}

export function DriveSearch({ ref, open, onOpenChange, accounts }: Props) {
  const [params] = useSearchParams()
  const [query, setQuery] = useState(() => params.get('q') ?? '')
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
    const clearing = (event.nativeEvent as SubmitEvent).submitter?.getAttribute('value') === 'clear'
    const next = baseSearch({ pathname, params, data })
    if (!clearing) appendFilters({ target: next, source: open ? data : params, convertSizes: open })
    onOpenChange(false)
    void navigate(driveLocation(next))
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
      {open && <SearchFilters params={params} accounts={accounts} onCancel={cancelFilters} />}
    </form>
  )
}
