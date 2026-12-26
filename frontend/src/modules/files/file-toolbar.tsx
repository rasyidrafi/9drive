import type { ReactNode } from 'react'
import { LayoutGrid, List } from 'lucide-react'
import { ViewSwitch } from '@/components/ui/view-switch'
import type { FileViewMode } from './preferences'
import { SortPicker } from './controls'

type FilesToolbarProps = {
  showDriveTools: boolean
  driveTools: ReactNode
  fileOrder: string
  onFileOrderChange: (value: string) => void
  fileViewMode: FileViewMode
  onFileViewModeChange: (mode: FileViewMode) => void
}

export function FilesToolbar({
  showDriveTools,
  driveTools,
  fileOrder,
  onFileOrderChange,
  fileViewMode,
  onFileViewModeChange,
}: FilesToolbarProps) {
  return (
    <div className="folio-tools">
      {showDriveTools ? driveTools : null}
      <SortPicker
        label="Sort files"
        choices={['Newest first', 'Name', 'Oldest first']}
        value={fileOrder}
        onChange={onFileOrderChange}
      />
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
