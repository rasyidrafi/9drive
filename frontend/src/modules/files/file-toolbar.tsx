import type { ReactNode } from 'react'
import { Info, LayoutGrid, List } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { ViewSwitch } from '@/components/ui/view-switch'
import type { FileViewMode } from './preferences'
import { SortPicker } from './controls'
import { fileOrderChoices } from '@/lib/file-pages'

type FilesToolbarProps = {
  showDriveTools: boolean
  driveTools: ReactNode
  fileOrder: string
  showSizes: boolean
  toggleSizes: () => void
  onFileOrderChange: (value: string) => void
  fileViewMode: FileViewMode
  onFileViewModeChange: (mode: FileViewMode) => void
}

export function FilesToolbar({
  showDriveTools,
  driveTools,
  fileOrder,
  showSizes,
  toggleSizes,
  onFileOrderChange,
  fileViewMode,
  onFileViewModeChange,
}: FilesToolbarProps) {
  return (
    <div className="folio-tools">
      {showDriveTools ? driveTools : null}
      <SortPicker
        label="Sort files"
        choices={fileOrderChoices}
        value={fileOrder}
        onChange={onFileOrderChange}
      />
      {fileViewMode === 'grid' && !['Largest first', 'Smallest first'].includes(fileOrder) && (
        <Button variant="ghost" size="icon" title="Show file sizes" aria-label="Show file sizes" aria-pressed={showSizes} onClick={toggleSizes}><Info /></Button>
      )}
      {fileViewMode === 'list' && <Button variant="ghost" size="sm" onClick={() => onFileOrderChange(fileOrder === 'Largest first' ? 'Smallest first' : 'Largest first')}>
        Size {fileOrder === 'Largest first' ? '↓' : fileOrder === 'Smallest first' ? '↑' : '↕'}
      </Button>}
      <ViewSwitch
        label="File view"
        value={fileViewMode}
        onChange={onFileViewModeChange}
        options={[
          { value: 'grid', label: 'Show files as grid', icon: LayoutGrid },
          { value: 'list', label: 'Show files as list', icon: List },
        ]}
      />
    </div>
  )
}

type FilesSectionProps = {
  title: ReactNode
  pending: boolean
  toolbar: ReactNode
}

export function FilesSectionHeader({ title, pending, toolbar }: FilesSectionProps) {
  return (
    <div className="folio-section" data-pending={pending}>
      <h2>{title}</h2>
      {toolbar}
    </div>
  )
}
