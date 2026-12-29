import { useState } from 'react'
import { apiFetch } from '@/lib/api'
import { refreshPeopleThumbnails } from './people/thumbnail'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import type { FramePerson } from './file-image-task-state'
import { root, type Person } from './people/api'
import { buildDestinationAction, DestinationChooser, type Destination } from './people/face-actions'
import { ActionDialog } from './people/person-dialogs'

type Edit = { type: 'ignore' | 'restore' | 'unassign' } | { type: 'move'; personId: string } | { type: 'create'; name?: string }
export type FrameTarget = FramePerson & { frameIndex: number }
export async function saveFrameEdit(target: FrameTarget, action: Edit): Promise<void> {
  await apiFetch(`${root}/faces/${encodeURIComponent(target.id)}/frame-action`, {
    method: 'POST', body: JSON.stringify({ revision: target.revision, frameIndex: target.frameIndex, action }),
  })
  refreshPeopleThumbnails()
}

type ModalProps = { target: FrameTarget; onClose: () => void; onDone: () => void }

export function IgnoreFaceDialog({ target, onClose, onDone }: ModalProps) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  async function confirm() {
    setBusy(true)
    setFailed(false)
    try { await saveFrameEdit(target, { type: 'ignore' }); onDone() }
    catch { setFailed(true) }
    finally { setBusy(false) }
  }
  const detach = target.name !== null ? ` It will be removed from ${target.name}’s group.` : ''
  return <Dialog open busy={busy} title="Ignore this face?" onClose={onClose}
    description={`Only this face in the selected frame will be ignored.${detach} Other faces and the original file are unchanged.`}>
    {failed && <p role="alert" className="mb-2 text-sm text-danger">Couldn’t ignore this face. Refresh the results and try again.</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="button" variant="danger" loading={busy} onClick={() => void confirm()}>Ignore face</Button>
    </div>
  </Dialog>
}

export function AssignFaceDialog({ target, onClose, onDone }: ModalProps) {
  const source = target.personId == null ? undefined : {
    id: target.personId, name: target.name, coverId: target.id, profileIds: [target.profileId],
  }
  const [choice, setChoice] = useState<Destination | null>(source ? 'existing' : null)
  const [person, setPerson] = useState<Person | null>(null)
  const [name, setName] = useState('')
  const action = choice === 'unassigned' && target.personId === null ? null : buildDestinationAction({ choice, ids: [target.id], target: person, newPerson: name.trim() })
  return <ActionDialog title="Assign faces" description="1 face selected in 1 frame." submit="Assign faces" action={action} busy={false}
    onClose={onClose} run={async picked => {
      if (picked.type === 'split') await saveFrameEdit(target, { type: 'unassign' })
      else if (picked.type === 'move') await saveFrameEdit(target, { type: 'move', personId: picked.personId })
      else if (picked.type === 'create') await saveFrameEdit(target, { type: 'create', ...(picked.name !== undefined ? { name: picked.name } : {}) })
      else return false
      onDone()
      return true
    }}>
    <DestinationChooser mode="split" choice={choice} target={person} name={name} excluded={[]} profileId={target.profileId} source={source}
      onDestination={value => { setChoice(value); setPerson(null) }} onTarget={setPerson} onName={setName} />
  </ActionDialog>
}
