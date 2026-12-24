import { CalendarClock, Database, Folder, HardDrive, Mail, Tag } from 'lucide-react'
import { Dialog } from '@/components/ui/dialog'
import { formatBytes, formatDate } from '@/lib/api'
import type { FileItem } from '@/data/drive-data'
import { FileImageTasks, isImageFile } from '@file-image-tasks'

function DetailRow({ icon: Icon, label, value }: { icon: typeof Tag; label: string; value: string }) {
  return (
    <div className="border-t border-line py-3">
      <dt className="flex items-center gap-2 text-xs text-dim"><Icon size={15} aria-hidden="true" />{label}</dt>
      <dd className="mt-1 pl-[23px] text-sm font-semibold [overflow-wrap:anywhere]">{value}</dd>
    </div>
  )
}

export function FileDetailsDrawer({ open, file, onClose }: { open: boolean; file: FileItem | null; onClose: () => void }) {
  if (!file) return null
  return (
    <Dialog open={open} title="File details" onClose={onClose} className="my-0 mr-0 h-dvh max-h-dvh rounded-none border-y-0 border-r-0">
      <dl>
        <DetailRow icon={Tag} label="Name" value={file.name} />
        <DetailRow icon={Database} label="Size" value={file.sizeBytes ? formatBytes(file.sizeBytes) : file.size} />
        <DetailRow icon={CalendarClock} label="Uploaded" value={file.createdAt ? formatDate(file.createdAt) : file.date} />
        <DetailRow icon={Mail} label="Storage account" value={file.accountEmail ?? file.access} />
        <DetailRow icon={HardDrive} label="Provider" value={file.accountProvider ?? 'Unknown'} />
        <DetailRow icon={Folder} label="Folder" value={file.folderName ?? 'My drive'} />
        <DetailRow icon={Tag} label="MIME type" value={file.mimeType ?? 'Unknown'} />
      </dl>
      {open && file.id && isImageFile(file) && <div className="border-t border-line py-4"><FileImageTasks key={file.id} fileId={file.id} /></div>}
    </Dialog>
  )
}
