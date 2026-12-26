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

export function EmptyAreaContextMenu({ x: anchorX, y: anchorY, open, onClose, onUpload, onCreateFolder }: Props) {
  if (!open) return null
  return (
    <ActionMenu x={anchorX} y={anchorY} label="Drive actions" onClose={onClose}>
      <MenuItem icon={Upload} label="Upload File" onClick={onUpload} />
      <MenuItem icon={FolderPlus} label="New Folder" onClick={onCreateFolder} />
    </ActionMenu>
  )
}
