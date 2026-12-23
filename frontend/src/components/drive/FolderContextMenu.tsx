import { Copy, Edit3, Scissors, Trash2, UserPlus } from 'lucide-react'
import type { FolderItem } from '@/data/drive-data'

import { ActionMenu, MenuItem } from '@/components/ui/action-menu'

type Props = {
  x: number
  y: number
  folder: FolderItem | null
  onClose: () => void
  onCut: () => void
  onRename: () => void
  onInvite: () => void
  onCopyLink: () => void
  onDelete: () => void
}

export function FolderContextMenu({ x, y, folder, onClose, onCut, onRename, onInvite, onCopyLink, onDelete }: Props) {
  if (!folder) return null
  return (
    <ActionMenu x={x} y={y} label={folder.name} detail="Folder" onClose={onClose}>
      <MenuItem icon={Copy} label="Copy Link" onClick={onCopyLink} />
      <MenuItem icon={Scissors} label="Cut" onClick={onCut} />
      <MenuItem icon={Edit3} label="Rename" onClick={onRename} />
      <MenuItem icon={UserPlus} label="Invite Member" onClick={onInvite} />
      <div className="my-1 h-px bg-line" />
      <MenuItem icon={Trash2} label="Delete Folder" onClick={onDelete} danger />
    </ActionMenu>
  )
}
