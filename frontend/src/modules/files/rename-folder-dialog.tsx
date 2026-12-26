import type { FormEvent, ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { FolderAppearanceFields } from './appearance-fields'

type RenameFolderDialogProps = {
  open: boolean
  pending: boolean
  folderName: string
  value: string
  color: string
  iconUrl: string
  onChange: (value: string) => void
  onColorChange: (value: string) => void
  onIconChange: (value: string) => void
  onClose: () => void
  onSubmit: (event: FormEvent) => void
  alert: ReactNode
}

export function RenameFolderDialog(props: RenameFolderDialogProps) {
  return (
    <Dialog open={props.open} className="folio-compact-dialog" title="Rename folder" description={props.folderName}
      onClose={() => { if (!props.pending) props.onClose() }}>
      <form onSubmit={props.onSubmit} className="grid gap-4">
        <label className="grid gap-2 text-sm font-semibold">
          Folder name
          <Input data-rename="name" value={props.value} onChange={(event) => props.onChange(event.target.value)} required />
        </label>
        <FolderAppearanceFields color={props.color} iconUrl={props.iconUrl}
          onColorChange={props.onColorChange} onIconChange={props.onIconChange} />
        {props.alert}
        <div className="flex justify-end gap-3">
          <Button type="button" variant="outline" disabled={props.pending} onClick={props.onClose}>Cancel</Button>
          <Button disabled={props.pending}>Rename</Button>
        </div>
      </form>
    </Dialog>
  )
}
