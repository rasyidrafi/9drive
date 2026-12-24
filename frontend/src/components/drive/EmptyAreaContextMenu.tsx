import { FolderPlus, Upload } from 'lucide-react'

import { ActionMenu, MenuItem } from '@/components/ui/action-menu'

type Props = {
  x: number
  y: number
  open: boolean
  onClose: () => void
  onUpload: () => void
  onCreateFolder: () => void
}

export function EmptyAreaContextMenu({ x, y, open, onClose, onUpload, onCreateFolder }: Props) {
  if (!open) return null
  return (
    <ActionMenu x={x} y={y} label="Drive actions" onClose={onClose}>
      <MenuItem icon={Upload} label="Upload File" onClick={onUpload} />
      <MenuItem icon={FolderPlus} label="New Folder" onClick={onCreateFolder} />
    </ActionMenu>
  )
}
