import type { ReactNode, Ref } from 'react'
import { LayoutGrid, List } from 'lucide-react'
import { ViewSwitch } from '@/components/ui/view-switch'
import type { FileViewMode } from './preferences'
import { SortPicker } from './controls'
import { fileOrderChoices } from '@/lib/file-pages'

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
        choices={fileOrderChoices}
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
  headingRef?: Ref<HTMLHeadingElement>
}

export function FilesSectionHeader({ title, pending, toolbar, headingRef }: FilesSectionProps) {
  return (
    <div className="folio-section" data-pending={pending}>
      <h2 ref={headingRef} tabIndex={headingRef === undefined ? undefined : -1}>{title}</h2>
      {toolbar}
    </div>
  )
}
