import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { FaceActionWithDescription } from './face-actions'
import { PersonButtons } from './person-dialogs'
import { faceControlState } from './people-format'
import type { FaceMode, FaceProps, PersonProps } from './people-types'

const MAX_SELECTED_FACES = 100

function DecisionButtons({ busy, confirmDisabled, isReview, onConfirm, onReject }: {
  busy: boolean; confirmDisabled: boolean; isReview: boolean; onConfirm: () => void; onReject: () => void
}) {
  return (
    <>
      <Button type="button" variant="outline" disabled={confirmDisabled} onClick={onConfirm}>{isReview ? 'Yes' : 'Confirm faces'}</Button>
      <Button type="button" variant="outline" disabled={busy} onClick={onReject}>{isReview ? 'No' : 'Reject faces'}</Button>
    </>
  )
}

function FaceControlButtons({ busy, showDecision, confirmDisabled, moveMode, moveLabel, showCreate, showCover, canSkip, isReview, open }: {
  busy: boolean; showDecision: boolean; confirmDisabled: boolean; moveMode: 'move' | 'split'; moveLabel: string
  showCreate: boolean; showCover: boolean; canSkip: boolean; isReview: boolean; open: (mode: FaceMode) => void
}) {
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Selected face actions">
      {showDecision && <DecisionButtons busy={busy} confirmDisabled={confirmDisabled} isReview={isReview} onConfirm={() => open('confirm')} onReject={() => open('reject')} />}
      <Button type="button" variant="outline" disabled={busy} onClick={() => open(moveMode)}>{moveLabel}</Button>
      {showCreate && <Button type="button" variant="outline" disabled={busy} onClick={() => open('create')}>Create person</Button>}
      {showCover && <Button type="button" variant="outline" disabled={busy} onClick={() => open('cover')}>Use as cover</Button>}
      {canSkip && <Button type="button" variant="ghost" disabled={busy} onClick={() => open('skip')}>Skip</Button>}
    </div>
  )
}

function FaceControlsBody({ faces, person, run, busy }: FaceProps) {
  const [active, setActive] = useState<FaceMode | null>(null)
  const control = faceControlState({ faces, person, busy })
  const { candidate, isReview, canSkip, reviewLabel } = control
  const open = (mode: FaceMode) => setActive(mode)
  return (
    <div className="grid gap-2">
      {reviewLabel !== null && <p className="text-sm font-semibold break-words">{faces.length === 1 ? 'Is this' : 'Are these faces'} {reviewLabel}?</p>}
      {canSkip && candidate === null && <p className="text-sm text-dim">To confirm or reject a suggestion, select faces with the same suggested person.</p>}
      <FaceControlButtons busy={busy} showDecision={control.showDecision} confirmDisabled={control.confirmDisabled}
        moveMode={control.moveMode} moveLabel={control.moveLabel} showCreate={control.showCreate} showCover={control.showCover}
        canSkip={control.canSkip} isReview={isReview} open={open} />
      {active !== null && <FaceActionWithDescription faces={faces} person={person} candidate={candidate} mode={active} run={run} busy={busy} onClose={() => setActive(null)} />}
    </div>
  )
}

export function PersonControls(props: PersonProps) {
  return <PersonButtons key={props.person.id} {...props} />
}

export function FaceControls(props: FaceProps) {
  const { faces } = props
  if (faces.length === 0) return null
  if (faces.length > MAX_SELECTED_FACES) return <p role="status" className="text-sm text-dim">Select at most 100 faces to make changes.</p>
  const context = JSON.stringify([props.person?.id, faces.map((face) => [face.id, face.personId, face.suggestion?.id])])
  return <FaceControlsBody key={context} {...props} />
}
