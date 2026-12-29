import { useState } from 'react'
import { apiFetch } from '@/lib/api'
import { refreshPeopleThumbnails } from './people/thumbnail'
import { discardPeopleThumbnails } from '@/lib/thumbnail-session'
import { Button } from '@/components/ui/button'
import { Dialog } from '@/components/ui/dialog'
import type { FramePerson } from './file-image-task-state'
import { root } from './people/api'
import { FaceAssignmentDialog, type FaceAssignmentAction } from './people/face-assignment-dialog'

type Edit = { type: 'ignore' | 'restore' | 'unassign' } | { type: 'move'; personId: string } | { type: 'create'; name?: string }
export type FrameTarget = FramePerson & { frameIndex: number }
export async function saveFrameEdit(target: FrameTarget, action: Edit): Promise<void> {
  await apiFetch(`${root}/faces/${encodeURIComponent(target.id)}/frame-action`, {
    method: 'POST', body: JSON.stringify({ revision: target.revision, frameIndex: target.frameIndex, action }),
  })
  discardPeopleThumbnails()
  refreshPeopleThumbnails()
}

type ModalProps = { target: FrameTarget; onClose: () => void; onDone: () => void }

function FrameDispositionDialog({ target, onClose, onDone, mode }: ModalProps & { mode: 'ignore' | 'restore' }) {
  const [busy, setBusy] = useState(false)
  const [failed, setFailed] = useState(false)
  async function confirm() {
    setBusy(true)
    setFailed(false)
    try { await saveFrameEdit(target, { type: mode }); onDone() }
    catch { setFailed(true) }
    finally { setBusy(false) }
  }
  const ignoring = mode === 'ignore'
  const description = ignoring
    ? `Only this face in the selected frame will be ignored.${target.name !== null ? ` It will be removed from ${target.name}’s group.` : ''} Other faces and the original file are unchanged.`
    : 'Only this face in the selected frame will return to Unassigned. It may be grouped automatically when matching evidence is available. Its previous assignment will not be restored; other faces and the original file are unchanged.'
  const subject = ignoring ? 'ignore' : 'restore'
  const action = ignoring ? 'Ignore face' : 'Restore face'
  return <Dialog open busy={busy} title={`${ignoring ? 'Ignore' : 'Restore'} this face?`} onClose={onClose} description={description}>
    {failed && <p role="alert" className="mb-2 text-sm text-danger">Couldn’t {subject} this face. Refresh the results and try again.</p>}
    <div className="flex flex-wrap justify-end gap-2">
      <Button type="button" variant="outline" disabled={busy} onClick={onClose}>Cancel</Button>
      <Button type="button" variant={ignoring ? 'danger' : 'default'} loading={busy} onClick={() => void confirm()}>{action}</Button>
    </div>
  </Dialog>
}

export function IgnoreFaceDialog(props: ModalProps) { return <FrameDispositionDialog {...props} mode="ignore" /> }
export function RestoreFaceDialog(props: ModalProps) { return <FrameDispositionDialog {...props} mode="restore" /> }

function saveAssignment(target: FrameTarget, action: FaceAssignmentAction) {
  if (action.type === 'unassign') return saveFrameEdit(target, { type: 'unassign' })
  if (action.type === 'move') return saveFrameEdit(target, { type: 'move', personId: action.personId })
  return saveFrameEdit(target, { type: 'create', ...(action.name !== undefined ? { name: action.name } : {}) })
}

function FrameAssignmentDialog({ target, onClose, onDone }: ModalProps) {
  const source = target.personId == null ? undefined : {
    id: target.personId, name: target.name, coverId: target.id, profileIds: [target.profileId],
  }
  const [ignoreConfirmation, setIgnoreConfirmation] = useState(false)
  if (ignoreConfirmation) return <IgnoreFaceDialog target={target} onClose={onClose} onDone={onDone} />
  return <FaceAssignmentDialog ids={[target.id]} assigned={[target.personId !== null]} profileId={target.profileId}
    description="1 face selected in 1 frame." onClose={onClose} onComplete={onDone} onIgnore={() => setIgnoreConfirmation(true)} busy={false}
    onSubmit={async action => {
      await saveAssignment(target, action)
      return true
    }} source={source} />
}

export function AssignFaceDialog(props: ModalProps) { return <FrameAssignmentDialog {...props} /> }
