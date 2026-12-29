import { useState } from 'react'
import { Check, ImagePlus, Split, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { Person } from './api'
import { FaceActionWithDescription } from './face-actions'
import { PersonButtons } from './person-dialogs'
import { faceControlState } from './people-format'
import type { FaceMode, FaceProps, PersonProps } from './people-types'
import { ReviewCandidates } from './review-candidates'

const MAX_SELECTED_FACES = 100

function DecisionButtons({ busy, confirmDisabled, isReview, onConfirm, onReject, compact }: {
  busy: boolean; confirmDisabled: boolean; isReview: boolean; onConfirm: () => void; onReject: () => void; compact?: boolean
}) {
  return (
    <>
      <Button type="button" size={compact ? 'sm' : undefined} variant="outline" disabled={confirmDisabled} onClick={onConfirm}>{compact && <Check size={16} aria-hidden="true" />}{isReview ? 'Yes' : 'Confirm faces'}</Button>
      <Button type="button" size={compact ? 'sm' : undefined} variant="outline" disabled={busy} onClick={onReject}>{compact && <X size={16} aria-hidden="true" />}{isReview ? 'No' : 'Reject faces'}</Button>
    </>
  )
}

function FaceControlButtons({ busy, showDecision, confirmDisabled, moveMode, moveLabel, showCreate, showCover, canSkip, isReview, open, compact }: {
  busy: boolean; showDecision: boolean; confirmDisabled: boolean; moveMode: 'move' | 'split'; moveLabel: string
  showCreate: boolean; showCover: boolean; canSkip: boolean; isReview: boolean; open: (mode: FaceMode) => void; compact?: boolean
}) {
  return (
    <div className="flex flex-wrap gap-2" role="group" aria-label="Selected face actions">
      {showDecision && <DecisionButtons busy={busy} confirmDisabled={confirmDisabled} isReview={isReview} onConfirm={() => open('confirm')} onReject={() => open('reject')} compact={compact} />}
      <Button type="button" size={compact ? 'sm' : undefined} variant="outline" disabled={busy} onClick={() => open(moveMode)}>{compact && <Split size={16} aria-hidden="true" />}{moveLabel}</Button>
      {showCreate && <Button type="button" variant="outline" disabled={busy} onClick={() => open('create')}>Create person</Button>}
      {showCover && <Button type="button" size={compact ? 'sm' : undefined} variant="outline" disabled={busy} onClick={() => open('cover')}>{compact && <ImagePlus size={16} aria-hidden="true" />}Use as cover</Button>}
      {canSkip && <Button type="button" variant="ghost" disabled={busy} onClick={() => open('skip')}>Dismiss suggestion</Button>}
    </div>
  )
}

function ReviewPrompt({ comparison, alternative, reviewLabel, busy, onDecision }: {
  comparison: Person | null; alternative: Person | null; reviewLabel: string | null; busy: boolean
  onDecision: (mode: 'confirm' | 'reject', target: Person) => void
}) {
  if (comparison !== null) return <ReviewCandidates candidate={comparison} alternative={alternative} busy={busy} onDecision={onDecision} />
  if (reviewLabel !== null) return <p className="text-sm font-semibold break-words">Are these faces {reviewLabel}?</p>
  return null
}

function UnassignedControls({ faces, run, busy }: FaceProps) {
  const [open, setOpen] = useState(false)
  return <>
    <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setOpen(true)}>
      <Split size={16} aria-hidden="true" />Move / create faces
    </Button>
    {open && <FaceActionWithDescription faces={faces} person={null} candidate={null} mode="split" run={run} busy={busy} onClose={() => setOpen(false)} />}
  </>
}

function FaceControlsBody({ faces, person, run, busy, compact }: FaceProps & { compact?: boolean }) {
  const [active, setActive] = useState<{ mode: FaceMode; target?: Person } | null>(null)
  const control = faceControlState({ faces, person, busy })
  const { candidate, isReview, canSkip, reviewLabel } = control
  const comparison = person === null && faces.length === 1 ? candidate : null
  const open = (mode: FaceMode) => setActive({ mode })
  return (
    <div className="grid gap-2">
      <ReviewPrompt comparison={comparison} alternative={faces[0]?.alternative ?? null} reviewLabel={reviewLabel} busy={busy}
        onDecision={(mode, target) => setActive({ mode, target })} />
      {canSkip && candidate === null && <p className="text-sm text-dim">To confirm or reject a suggestion, select faces with the same suggested person.</p>}
      <FaceControlButtons busy={busy} showDecision={control.showDecision && comparison === null} confirmDisabled={control.confirmDisabled}
        moveMode={control.moveMode} moveLabel={control.moveLabel} showCreate={control.showCreate} showCover={control.showCover}
        canSkip={control.canSkip} isReview={isReview} open={open} compact={compact} />
      {active !== null && <FaceActionWithDescription faces={faces} person={person} candidate={active.target ?? candidate} mode={active.mode} run={run} busy={busy} onClose={() => setActive(null)} />}
    </div>
  )
}

export function PersonControls(props: PersonProps) {
  return <PersonButtons key={`${props.person.kind}:${props.person.id}`} {...props} />
}

export function FaceControls(props: FaceProps & { compact?: boolean }) {
  const { faces } = props
  if (faces.length === 0) return null
  if (new Set(faces.map(face => face.profileId)).size !== 1)
    return <p role="status" className="text-sm text-dim">Select faces from one model to make changes.</p>
  if (faces.length > MAX_SELECTED_FACES) return <p role="status" className="text-sm text-dim">Select at most 100 faces to make changes.</p>
  const context = JSON.stringify([props.person?.id, faces.map((face) => [face.id, face.personId, face.suggestion?.id, face.alternative?.id, face.skipped])])
  if (props.compact && props.person === null) return <UnassignedControls key={context} {...props} />
  return <FaceControlsBody key={context} {...props} />
}
