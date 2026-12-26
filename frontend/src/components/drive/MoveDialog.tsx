import {
  ArrowLeft,
  ChevronRight,
  CornerDownRight,
  FolderOpen,
  FolderPlus,
  Search,
  X,
} from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { FolderVisual } from './FolderVisual'
import {
  formatFolderPath,
  type MoveBrowser,
  type MoveDialogProps as Props,
  useMoveBrowser,
} from './move-dialog-browser'
import './move-dialog.css'

function MoveSearch({ browser }: { browser: MoveBrowser }) {
  const { query, pending, creating, setQuery, setFailure } = browser
  return (
    <label className="move-search">
      <Search size={16} aria-hidden="true" />
      <input
        type="search"
        placeholder="Search all folders"
        aria-label="Search all folders"
        value={query}
        disabled={pending || creating}
        onChange={(event) => {
          setQuery(event.target.value)
          setFailure('')
        }}
        onKeyDown={(event) => {
          if (event.key === 'Escape' && query) {
            event.preventDefault()
            setQuery('')
          }
        }}
      />
    </label>
  )
}

const PARENT_PATH_OFFSET = 2

function MovePath({ browser }: { browser: MoveBrowser }) {
  const { heading, pending, current, searching, parts, browse } = browser
  return (
    <nav className="move-path" aria-label="Destination path" ref={heading} tabIndex={-1}>
      <button
        type="button"
        disabled={pending || (!current && !searching)}
        aria-label={searching ? 'Back to folder' : 'Up one level'}
        onClick={() => browse(searching ? current : (parts.at(-PARENT_PATH_OFFSET)?.id ?? ''))}
      >
        <ArrowLeft size={16} />
      </button>
      {searching
        ? 'Search results'
        : parts.map((part, position) => (
            <span key={part.id}>
              {position > 0 && <ChevronRight aria-hidden="true" size={13} />}
              <button
                type="button"
                aria-current={part.id === current ? 'location' : undefined}
                disabled={pending}
                title={part.name}
                onClick={() => browse(part.id)}
              >
                {part.name}
              </button>
            </span>
          ))}
    </nav>
  )
}

const LOADING_FOLDER_ROWS = ['first', 'second', 'third', 'fourth', 'fifth']

function LoadingFolders() {
  return (
    <LoadingRegion label="Loading folders…">
      {LOADING_FOLDER_ROWS.map((row) => (
        <div className="move-row" key={row}>
          <Bone className="folio-folder-art" />
          <span>
            <Bone h={13} w="48%" />
          </span>
          <Bone w={12} h={12} />
        </div>
      ))}
    </LoadingRegion>
  )
}

function MoveFolderResults({ browser, props }: { browser: MoveBrowser; props: Props }) {
  const { loading, error, retry, sourceId } = props
  const { index, results, parts, searching, pending, creating, browse } = browser
  if (loading) return <LoadingFolders />
  if (Boolean(error) || !parts.length) {
    const message = error === '' ? undefined : error
    return (
      <div role="alert">
        {message ?? 'This folder is no longer available.'}
        <Button
          type="button"
          variant="outline"
          size="sm"
          onClick={() => {
            browse('')
            retry()
          }}
        >
          Reload folders
        </Button>
      </div>
    )
  }
  if (!results.length) return <EmptyFolders searching={searching} />
  return results.map((folder) => (
    <button
      type="button"
      key={folder.id}
      className="move-row"
      disabled={pending || creating}
      onClick={() => browse(folder.id)}
    >
      <FolderVisual folder={folder} />
      <span>
        <b title={folder.name}>{folder.name}</b>
        {searching && <small>{formatFolderPath(index.path(folder.parentId ?? ''))}</small>}
      </span>
      {folder.id === sourceId && <small>Current location</small>}
      <ChevronRight size={16} aria-hidden="true" />
    </button>
  ))
}

function EmptyFolders({ searching }: { searching: boolean }) {
  return (
    <div className="move-empty" role="status">
      <FolderOpen size={26} aria-hidden="true" />
      <strong>{searching ? 'No matching folders' : 'No subfolders'}</strong>
      {searching ? 'Try another name.' : 'You can create a folder here.'}
    </div>
  )
}

function MoveCreateFolder({ browser }: { browser: MoveBrowser }) {
  const { name, pending, submit, setName } = browser
  if (name === null) return null
  return (
    <form
      className="move-create"
      onSubmit={(event) => {
        event.preventDefault()
        void submit()
      }}
    >
      <Input
        autoFocus
        aria-label="New folder name"
        placeholder="New folder name"
        maxLength={255}
        required
        disabled={pending}
        value={name}
        onChange={(event) => setName(event.target.value)}
      />
      <Button type="submit" loading={pending} disabled={!name.trim()}>Create</Button>
      <Button
        type="button"
        size="icon"
        variant="ghost"
        aria-label="Cancel new folder"
        disabled={pending}
        onClick={() => setName(null)}
      >
        <X size={17} />
      </Button>
    </form>
  )
}

function MoveButtons({ browser, props }: { browser: MoveBrowser; props: Props }) {
  const { unavailable, searching, creating, pending, current, setFailure, setName, submit } =
    browser
  return (
    <div className="move-buttons">
      <Button
        type="button"
        variant="ghost"
        size="sm"
        aria-label="New folder"
        disabled={unavailable || searching || creating}
        onClick={() => {
          setFailure('')
          setName('')
        }}
      >
        <FolderPlus size={16} />
        <span>New folder</span>
      </Button>
      <Button type="button" size="sm" variant="outline" disabled={pending} onClick={props.onClose}>
        Cancel
      </Button>
      <Button
        type="button"
        size="sm"
        disabled={unavailable || current === props.sourceId || searching || creating}
        loading={pending && !creating}
        onClick={() => void submit()}
      >
        Move here
      </Button>
    </div>
  )
}

export function MoveDialog(props: Props) {
  const browser = useMoveBrowser(props)
  const { sourceName, close, failure, path } = browser
  const { description } = props
  return (
    <Dialog
      open
      title="Move to folder"
      busy={browser.pending}
      className="move-dialog"
      description={Boolean(sourceName) ? `${description} · From ${sourceName}` : description}
      onClose={close}
    >
      <div className="move-browser">
        <MoveSearch browser={browser} />
        <MovePath browser={browser} />
        <div ref={browser.list} className="move-list" aria-label="Destination folders" role="group">
          <MoveFolderResults browser={browser} props={props} />
        </div>
        <MoveCreateFolder browser={browser} />
        {failure && (
          <p role="alert" className="text-sm text-danger">
            {failure}
          </p>
        )}
        <div className="move-destination" aria-live="polite">
          <CornerDownRight size={16} aria-hidden="true" />
          Move to <b title={path}>{path}</b>
        </div>
        <MoveButtons browser={browser} props={props} />
      </div>
    </Dialog>
  )
}
