import type { ReactNode } from 'react'
import { ArrowLeft, Download, FolderInput, RefreshCw, Scaling, Trash2 } from 'lucide-react'
import type { FolderSizeScale } from '@/components/drive/FolderGrid'
import { Button } from '@/components/ui/button'
import { ToolbarSelect } from '@/components/ui/toolbar-select'
import type { FolderItem } from '@/data/drive-data'

export function SortPicker({
  label,
  choices,
  value,
  onChange,
}: {
  label: string
  choices: string[]
  value: string
  onChange: (value: string) => void
}) {
  return (
    <ToolbarSelect
      aria-label={label}
      value={value}
      onChange={(event) => onChange(event.target.value)}
    >
      {choices.map((choice) => (
        <option key={choice}>{choice}</option>
      ))}
    </ToolbarSelect>
  )
}

export function SyncButton({ syncing, onSync }: { syncing: boolean; onSync: () => void }) {
  return (
    <Button
      variant="ghost"
      size="icon"
      title="Sync Google Drive"
      aria-label="Sync Google Drive"
      disabled={syncing}
      onClick={onSync}
    >
      <RefreshCw className={syncing ? 'animate-spin' : undefined} />
    </Button>
  )
}

type DriveToolsProps = {
  showSync: boolean
  syncing: boolean
  onSync: () => void
  folderSizeScale: FolderSizeScale
  onFolderSizeChange: (scale: FolderSizeScale) => void
  sizeLabel: string
}

export function DriveTools({
  showSync,
  syncing,
  onSync,
  folderSizeScale,
  onFolderSizeChange,
  sizeLabel,
}: DriveToolsProps) {
  return (
    <span className="folio-drive-tools">
      {showSync ? <SyncButton syncing={syncing} onSync={onSync} /> : null}
      <ToolbarSelect
        aria-label={sizeLabel}
        icon={<Scaling size={16} />}
        value={folderSizeScale}
        onChange={(event) => onFolderSizeChange(event.target.value as FolderSizeScale)}
      >
        <option value="xs">Extra small</option>
        <option value="sm">Small</option>
        <option value="md">Medium</option>
        <option value="lg">Large</option>
      </ToolbarSelect>
    </span>
  )
}

type FolderPathProps = {
  breadcrumbs: FolderItem[]
  onRoot: () => void
  onFolder: (folder: FolderItem) => void
}

export function FolderPath({ breadcrumbs, onRoot, onFolder }: FolderPathProps) {
  return (
    <nav className="folio-path" aria-label="Folder path">
      <button type="button" onClick={onRoot}>
        <ArrowLeft size={15} />
        My drive
      </button>
      {breadcrumbs.slice(0, -1).map((folder) => (
        <button key={folder.id} type="button" onClick={() => onFolder(folder)}>
          / {folder.name}
        </button>
      ))}
    </nav>
  )
}

type SelectionBarProps = {
  visible: boolean
  pending: boolean
  selecting: boolean
  allVisibleSelected: boolean
  selectedCount: number
  loading: boolean
  compressButton: ReactNode
  onToggleAll: () => void
  onDownloadZip: () => void
  onMoveSelected: () => void
  onDeleteSelected: () => void
  onClear: () => void
}

export function SelectionBar({
  visible,
  pending,
  selecting,
  allVisibleSelected,
  selectedCount,
  loading,
  compressButton,
  onToggleAll,
  onDownloadZip,
  onMoveSelected,
  onDeleteSelected,
  onClear,
}: SelectionBarProps) {
  if (!visible) return null
  return (
    <div className="folio-selection" data-pending={pending}>
      <label>
        <input
          type="checkbox"
          disabled={pending || selecting}
          checked={allVisibleSelected}
          onChange={onToggleAll}
        />
        {selecting ? 'Selecting…' : 'Select all'}
      </label>
      {selectedCount > 0 ? (
        <>
          <span>{selectedCount} selected</span>
          <Button size="sm" variant="outline" disabled={loading} onClick={onDownloadZip}>
            <Download size={16} />
            ZIP
          </Button>
          {compressButton}
          <Button size="sm" variant="outline" onClick={onMoveSelected}>
            <FolderInput size={16} />
            Move
          </Button>
          <Button size="sm" variant="danger" onClick={onDeleteSelected}>
            <Trash2 size={16} />
            Delete
          </Button>
          <Button size="sm" variant="ghost" onClick={onClear}>
            Clear
          </Button>
        </>
      ) : null}
    </div>
  )
}
