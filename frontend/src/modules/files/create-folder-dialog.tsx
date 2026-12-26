import type { FormEvent, ReactNode } from 'react'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import { Input } from '@/components/ui/input'
import { FolderAppearanceFields } from './appearance-fields'

type FolderDialogProps = {
  open: boolean
  pending: boolean
  name: string
  color: string
  iconUrl: string
  onNameChange: (value: string) => void
  onColorChange: (value: string) => void
  onIconChange: (value: string) => void
  onClose: () => void
  onSubmit: (event: FormEvent) => void
  alert?: ReactNode
  submitLabel: string
}

export function CreateFolderDialog(props: FolderDialogProps) {
  return (
    <Dialog
      open={props.open}
      title="New folder"
      className="folio-compact-dialog"
      onClose={props.onClose}
    >
      <form onSubmit={props.onSubmit} className="grid min-w-0 grid-cols-1 gap-3">
        <label className="grid min-w-0 grid-cols-1 gap-1.5 text-sm font-semibold">
          Folder name
          <Input
            value={props.name}
            onChange={(event) => props.onNameChange(event.target.value)}
            placeholder="Project Assets"
            required
          />
        </label>
        <FolderAppearanceFields
          color={props.color}
          iconUrl={props.iconUrl}
          onColorChange={props.onColorChange}
          onIconChange={props.onIconChange}
        />
        {props.alert}
        <div className="flex flex-wrap justify-end gap-2">
          <Button type="button" variant="outline" disabled={props.pending} onClick={props.onClose}>
            Cancel
          </Button>
          <Button disabled={props.pending}>{props.submitLabel}</Button>
        </div>
      </form>
    </Dialog>
  )
}
