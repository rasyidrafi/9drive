import { Star, Copy, Download, Edit3, Eye, FolderInput, Info, Link2, Trash2, UserPlus } from 'lucide-react'
import type { FileItem } from '@/data/drive-data'

import { ActionMenu, MenuItem } from '@/components/ui/action-menu'

type Props = {
  x: number
  y: number
  file: FileItem | null
  onClose: () => void
  starred: boolean
  onToggleStar: () => void
  onView: () => void
  onDownload: () => void
  onRename: () => void
  onMove: () => void
  onDetails: () => void
  onShare: () => void
  onCopyLink: () => void
  onInvite: () => void
  onDelete: () => void
}

export function FileContextMenu({ x, y, file, onClose, starred, onToggleStar, onView, onDownload, onRename, onMove, onDetails, onShare, onCopyLink, onInvite, onDelete }: Props) {
  if (!file) return null

  return (
    <ActionMenu x={x} y={y} label={file.name} detail={[file.size, file.folderName ?? 'My drive'].join(' · ')} onClose={onClose}>
      <MenuItem icon={Eye} label="Preview" onClick={onView} />
      <MenuItem icon={Star} label={starred ? 'Remove star' : 'Star on this device'} onClick={onToggleStar} />
      <MenuItem icon={Download} label="Download" onClick={onDownload} />
      <MenuItem icon={Edit3} label="Rename" onClick={onRename} />
      <MenuItem icon={FolderInput} label="Move to Folder" onClick={onMove} />
      <MenuItem icon={Info} label="Details" onClick={onDetails} />

      <div className="my-1 h-px bg-line" />

      <MenuItem icon={Link2} label="Share Link" onClick={onShare} />
      <MenuItem icon={Copy} label="Copy Link" onClick={onCopyLink} />
      <MenuItem icon={UserPlus} label="Invite Member" onClick={onInvite} />

      <div className="my-1 h-px bg-line" />

      <MenuItem icon={Trash2} label="Delete" onClick={onDelete} danger />
    </ActionMenu>
  )
}
