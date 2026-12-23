import { ClipboardPaste, FolderPlus, Upload } from 'lucide-react'

import { ActionMenu, MenuItem } from '@/components/ui/action-menu'

type Props = {
  x: number
  y: number
  open: boolean
  canPasteFolder?: boolean
  onClose: () => void
  onUpload: () => void
  onCreateFolder: () => void
  onPasteFolder?: () => void
}

export function EmptyAreaContextMenu({ x, y, open, canPasteFolder = false, onClose, onUpload, onCreateFolder, onPasteFolder }: Props) {
  if (!open) return null
  return (
    <ActionMenu x={x} y={y} label="Drive actions" onClose={onClose}>
      <MenuItem icon={Upload} label="Upload File" onClick={onUpload} />
      <MenuItem icon={FolderPlus} label="New Folder" onClick={onCreateFolder} />
      {canPasteFolder && onPasteFolder ? (
        <>
          <div className="my-1 h-px bg-line" />
          <MenuItem icon={ClipboardPaste} label="Paste Folder Here" onClick={onPasteFolder} />
        </>
      ) : null}
    </ActionMenu>
  )
}
