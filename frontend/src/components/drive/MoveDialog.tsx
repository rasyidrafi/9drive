import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import { ArrowLeft, ChevronRight, CornerDownRight, FolderOpen, FolderPlus, Search, X } from 'lucide-react'
import type { FolderItem } from '@/data/drive-data'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { folderIndex } from '@/lib/folder-browser'
import { FolderVisual } from './FolderVisual'
import './move-dialog.css'

type Props = {
  description: string
  folders: FolderItem[]
  sourceId?: string
  loading: boolean
  error?: string
  retry: () => void
  onCreate: (name: string, parentId: string | null) => Promise<FolderItem>
  onMove: (id: string | null) => Promise<void>
  onClose: () => void
}

export function MoveDialog({ description, folders, sourceId, loading, error, retry, onCreate, onMove, onClose }: Props) {
  const [current, setCurrent] = useState('')
  const [query, setQuery] = useState('')
  const [name, setName] = useState<string | null>(null)
  const [created, setCreated] = useState<FolderItem[]>([])
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const index = useMemo(() => folderIndex([...created, ...folders]), [created, folders])
  const parts = index.path(current)
  const path = parts.map(part => part.name).join(' / ')
  const results = useMemo(() => index.list(current, query), [index, current, query])
  const searching = !!query.trim()
  const list = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLElement>(null)
  const creating = name !== null
  const sourceName = sourceId === undefined ? null : index.path(sourceId).at(-1)?.name
  const unavailable = loading || !!error || pending || !parts.length

  useLayoutEffect(() => { if (list.current) list.current.scrollTop = 0 }, [query, current])
  function browse(id: string) {
    if (pending) return
    setName(null)
    setFailure('')
    setQuery('')
    setCurrent(id)
    heading.current?.focus({ preventScroll: true })
  }

  async function submit() {
    if (unavailable || searching) return
    setPending(true)
    setFailure('')
    try {
      if (name !== null) {
        if (!name.trim()) return
        const folder = await onCreate(name.trim(), current || null)
        if (!folder.id) throw new Error('Could not open the new folder.')
        setCreated(previous => [...previous, folder])
        browse(folder.id)
      } else if (current !== sourceId) {
        await onMove(current || null)
      }
    } catch (err) {
      setFailure(err instanceof Error ? err.message : 'Could not complete this action. Try again.')
    } finally {
      setPending(false)
    }
  }

  return (
    <Dialog open title="Move to folder" className="move-dialog" description={sourceName ? `${description} · From ${sourceName}` : description}
      onClose={() => { if (!pending) { if (creating) setName(null); else onClose() } }}>
      <div className="move-browser">
        <label className="move-search">
          <Search size={16} aria-hidden="true" />
          <input type="search" placeholder="Search all folders" aria-label="Search all folders" value={query}
            disabled={pending || creating} onChange={event => { setQuery(event.target.value); setFailure('') }}
            onKeyDown={event => { if (event.key === 'Escape' && query) { event.preventDefault(); setQuery('') } }} />
        </label>
        <nav className="move-path" aria-label="Destination path" ref={heading} tabIndex={-1}>
          <button type="button" disabled={pending || (!current && !searching)} aria-label={searching ? 'Back to folder' : 'Up one level'}
            onClick={() => browse(searching ? current : parts.at(-2)?.id ?? '')}><ArrowLeft size={16} /></button>
          {searching ? 'Search results' : parts.map((part, i) => (
            <span key={part.id}>
              {i > 0 && <ChevronRight aria-hidden="true" size={13} />}
              <button type="button" aria-current={part.id === current ? 'location' : undefined} disabled={pending}
                title={part.name} onClick={() => browse(part.id)}>{part.name}</button>
            </span>
          ))}
        </nav>
        <div ref={list} className="move-list" aria-label="Destination folders" role="group">
          {loading ? <LoadingRegion label="Loading folders…">
            {[0, 1, 2, 3, 4].map(i => <div className="move-row" key={i}>
              <Bone className="folio-folder-art" /><span><Bone h={13} w="48%" /></span><Bone w={12} h={12} />
            </div>)}
          </LoadingRegion> : error || !parts.length ? (
            <div role="alert">{error || 'This folder is no longer available.'}
              <Button type="button" variant="outline" size="sm" onClick={() => { browse(''); retry() }}>Reload folders</Button>
            </div>
          ) : !results.length ? <div className="move-empty" role="status">
            <FolderOpen size={26} aria-hidden="true" />
            <strong>{searching ? 'No matching folders' : 'No subfolders'}</strong>
            {searching ? 'Try another name.' : 'You can create a folder here.'}
          </div> : results.map(folder => (
            <button type="button" key={folder.id} className="move-row" disabled={pending || creating} onClick={() => browse(folder.id)}>
              <FolderVisual folder={folder} />
              <span><b title={folder.name}>{folder.name}</b>
                {searching && <small>{index.path(folder.parentId ?? '').map(p => p.name).join(' / ')}</small>}
              </span>
              {folder.id === sourceId && <small>Current location</small>}
              <ChevronRight size={16} aria-hidden="true" />
            </button>
          ))}
        </div>
        {creating && <form className="move-create" onSubmit={event => { event.preventDefault(); void submit() }}>
          <Input autoFocus aria-label="New folder name" placeholder="New folder name" maxLength={255} required disabled={pending}
            value={name} onChange={event => setName(event.target.value)} />
          <Button disabled={pending || !name.trim()}>Create</Button>
          <Button type="button" size="icon" variant="ghost" aria-label="Cancel new folder" disabled={pending} onClick={() => setName(null)}><X size={17} /></Button>
        </form>}
        {failure && <p role="alert" className="text-sm text-danger">{failure}</p>}
        <div className="move-destination" aria-live="polite"><CornerDownRight size={16} aria-hidden="true" />Move to <b title={path}>{path}</b></div>
        <div className="move-buttons">
          <Button type="button" variant="ghost" size="sm" aria-label="New folder" disabled={unavailable || searching || creating}
            onClick={() => { setFailure(''); setName('') }}><FolderPlus size={16} /><span>New folder</span></Button>
          <Button type="button" size="sm" variant="outline" disabled={pending} onClick={onClose}>Cancel</Button>
          <Button type="button" size="sm" disabled={unavailable || current === sourceId || searching || creating} onClick={() => void submit()}>Move here</Button>
        </div>
      </div>
    </Dialog>
  )
}
