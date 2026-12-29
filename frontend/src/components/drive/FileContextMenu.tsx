import { Star, Copy, Download, Edit3, Eye, FolderInput, Info, Link2, Minimize2, Trash2, UserPlus } from 'lucide-react'
import type { FileItem } from '@/data/drive-data'

import { ActionMenu, MenuItem } from '@/components/ui/action-menu'

type Props = {
  x: number
  y: number
  file: FileItem | null
  onClose: () => void
  starred: boolean
  starStatus?: React.ReactNode
  starSaving: boolean
  onToggleStar: () => void
  onView: () => void
  onDownload: () => void
  onCompress?: () => void
  onRename: () => void
  onMove: () => void
  onDetails: () => void
  onShare: () => void
  onCopyLink: () => void
  onInvite: () => void
  onDelete: () => void
}

export function FileContextMenu({ x: anchorX, y: anchorY, file, onClose, starred, starStatus, starSaving, onToggleStar, onView, onDownload, onCompress, onRename, onMove, onDetails, onShare, onCopyLink, onInvite, onDelete }: Props) {
  if (!file) return null
  if (file.integrityError !== undefined) {
    return (
      <ActionMenu x={anchorX} y={anchorY} label={file.name} detail="File mismatch. Upload it again." onClose={onClose}>
        <MenuItem icon={Trash2} label="Delete" onClick={onDelete} danger />
      </ActionMenu>
    )
  }
  const pending = file.verificationPending === true

  return (
    <ActionMenu x={anchorX} y={anchorY} label={file.name} detail={[file.size, file.folderName ?? 'My drive'].join(' · ')} onClose={onClose}>
      <MenuItem icon={Eye} label="Preview" disabled={pending} onClick={onView} />
      {Boolean(starStatus) ? <p className="flex min-h-10 items-center gap-3 px-3 py-2 text-sm text-dim"><Star size={16} aria-hidden="true" />{starStatus}</p>
        : <MenuItem icon={Star} iconFilled={starred} disabled={starSaving} label={starred ? 'Remove star' : 'Add star'} onClick={onToggleStar} />}
      <MenuItem icon={Download} label="Download" disabled={pending} onClick={onDownload} />
      {onCompress && <MenuItem icon={Minimize2} label="Compress" onClick={onCompress} />}
      <MenuItem icon={Edit3} label="Rename" onClick={onRename} />
      <MenuItem icon={FolderInput} label="Move to Folder" onClick={onMove} />
      <MenuItem icon={Info} label="Details" onClick={onDetails} />

      <div className="my-1 h-px bg-line" />

      <MenuItem icon={Link2} label="Share Link" disabled={pending} onClick={onShare} />
      <MenuItem icon={Copy} label="Copy Link" disabled={pending} onClick={onCopyLink} />
      <MenuItem icon={UserPlus} label="Invite Member" disabled={pending} onClick={onInvite} />

      <div className="my-1 h-px bg-line" />

      <MenuItem icon={Trash2} label="Delete" onClick={onDelete} danger />
    </ActionMenu>
  )
}
