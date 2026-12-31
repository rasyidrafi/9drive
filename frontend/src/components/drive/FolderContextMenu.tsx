import { Copy, Edit3, Link2, Trash2, UserPlus } from 'lucide-react'
import type { FolderItem } from '@/data/drive-data'

import { ActionMenu, MenuItem } from '@/components/ui/action-menu'

type Props = {
  x: number
  y: number
  folder: FolderItem | null
  onClose: () => void
  onRename: () => void
  onInvite: () => void
  onCopyLink: () => void
  onLinkProvider?: () => void
  onDelete: () => void
}

export function FolderContextMenu({ x: anchorX, y: anchorY, folder, onClose, onRename, onInvite, onCopyLink, onLinkProvider, onDelete }: Props) {
  if (!folder) return null
  return (
    <ActionMenu x={anchorX} y={anchorY} label={folder.name} detail="Folder" onClose={onClose}>
      <MenuItem icon={Copy} label="Copy Link" onClick={onCopyLink} />
      {onLinkProvider && <MenuItem icon={Link2} label="Link to Google Drive" onClick={onLinkProvider} />}
      <MenuItem icon={Edit3} label="Rename" onClick={onRename} />
      <MenuItem icon={UserPlus} label="Invite Member" onClick={onInvite} />
      <div className="my-1 h-px bg-line" />
      <MenuItem icon={Trash2} label="Delete Folder" onClick={onDelete} danger />
    </ActionMenu>
  )
}
