import { useState } from 'react'
import { Check, EyeOff, ImagePlus, RotateCcw, Split, X } from 'lucide-react'
import { Button } from '@/components/ui/button'
import type { Face, Person } from './api'
import { FaceActionWithDescription } from './face-actions'
import { PersonButtons } from './person-dialogs'
import { faceControlState } from './people-format'
import type { FaceActionContext, FaceMode, FaceProps, PersonProps } from './people-types'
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
    <>
      {showDecision && <DecisionButtons busy={busy} confirmDisabled={confirmDisabled} isReview={isReview} onConfirm={() => open('confirm')} onReject={() => open('reject')} compact={compact} />}
      <Button type="button" size={compact ? 'sm' : undefined} variant="outline" disabled={busy} onClick={() => open(moveMode)}>{compact && <Split size={16} aria-hidden="true" />}{moveLabel}</Button>
      {showCreate && <Button type="button" variant="outline" disabled={busy} onClick={() => open('create')}>Create person</Button>}
      {showCover && <Button type="button" size={compact ? 'sm' : undefined} variant="outline" disabled={busy} onClick={() => open('cover')}>{compact && <ImagePlus size={16} aria-hidden="true" />}Use as cover</Button>}
      {canSkip && <Button type="button" variant="ghost" disabled={busy} onClick={() => open('skip')}>Dismiss suggestion</Button>}
    </>
  )
}

function DispositionButtons({ context, faces, busy, open, compact }: {
  context: FaceActionContext; faces: FaceProps['faces']; busy: boolean; open: (mode: FaceMode) => void; compact?: boolean
}) {
  if (context === 'ignored') {
    return <Button type="button" size={compact ? 'sm' : undefined} disabled={busy} onClick={() => open('restore')}>
      <RotateCcw size={16} aria-hidden="true" />Restore faces
    </Button>
  }
  return <>
    <Button type="button" size={compact ? 'sm' : undefined} variant="outline" disabled={busy} onClick={() => open('ignore')}>
      <EyeOff size={16} aria-hidden="true" />Ignore faces
    </Button>
    {context === 'unassigned' && faces.some(face => face.skipped) &&
      <Button type="button" size={compact ? 'sm' : undefined} variant="outline" disabled={busy} onClick={() => open('resume')}>
        <RotateCcw size={16} aria-hidden="true" />Resume matching
      </Button>}
  </>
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
  const [active, setActive] = useState<FaceMode | null>(null)
  return <>
    <div className="flex flex-wrap gap-2" role="group" aria-label="Selected face actions">
      <Button type="button" size="sm" variant="outline" disabled={busy} onClick={() => setOpen(true)}>
        <Split size={16} aria-hidden="true" />Move / create faces
      </Button>
      <DispositionButtons context="unassigned" faces={faces} busy={busy} compact open={setActive} />
    </div>
    {open && <FaceActionWithDescription faces={faces} person={null} candidate={null} mode="split" run={run} busy={busy} onClose={() => setOpen(false)} />}
    {active !== null && <FaceActionWithDescription faces={faces} person={null} candidate={null} mode={active} run={run} busy={busy} onClose={() => setActive(null)} />}
  </>
}

function FaceReviewContent({ context, comparison, alternative, reviewLabel, busy, canSkip, candidate, onDecision }: {
  context: FaceActionContext; comparison: Person | null; alternative: Person | null; reviewLabel: string | null; busy: boolean
  canSkip: boolean; candidate: Person | null; onDecision: (mode: 'confirm' | 'reject', target: Person) => void
}) {
  if (context === 'ignored') return null
  return <>
    <ReviewPrompt comparison={comparison} alternative={alternative} reviewLabel={reviewLabel} busy={busy} onDecision={onDecision} />
    {canSkip && candidate === null && <p className="text-sm text-dim">To confirm or reject a suggestion, select faces with the same suggested person.</p>}
  </>
}

function StandardFaceActions({ context, control, comparison, isReview, open, compact, busy }: {
  context: FaceActionContext; control: ReturnType<typeof faceControlState>; comparison: Person | null; isReview: boolean
  open: (mode: FaceMode) => void; compact?: boolean; busy: boolean
}) {
  if (context === 'ignored') return null
  return <FaceControlButtons busy={busy} showDecision={control.showDecision && comparison === null} confirmDisabled={control.confirmDisabled}
    moveMode={control.moveMode} moveLabel={control.moveLabel} showCreate={control.showCreate} showCover={control.showCover}
    canSkip={control.canSkip} isReview={isReview} open={open} compact={compact} />
}

function ActiveFaceAction({ active, faces, person, candidate, run, busy, onClose }: {
  active: { mode: FaceMode; target?: Person } | null; faces: Face[]; person: Person | null; candidate: Person | null
  run: FaceProps['run']; busy: boolean; onClose: () => void
}) {
  if (active === null) return null
  return <FaceActionWithDescription faces={faces} person={person} candidate={active.target ?? candidate} mode={active.mode} run={run} busy={busy} onClose={onClose} />
}

function FaceControlsBody({ faces, person, run, busy, compact, context }: FaceProps & { context: FaceActionContext; compact?: boolean }) {
  const [active, setActive] = useState<{ mode: FaceMode; target?: Person } | null>(null)
  const control = faceControlState({ faces, person, busy })
  const { candidate, isReview, canSkip, reviewLabel } = control
  const comparison = person === null && faces.length === 1 ? candidate : null
  const open = (mode: FaceMode) => setActive({ mode })
  return (
    <div className="grid gap-2">
      <FaceReviewContent context={context} comparison={comparison} alternative={faces[0]?.alternative ?? null} reviewLabel={reviewLabel} busy={busy}
        canSkip={canSkip} candidate={candidate} onDecision={(mode, target) => setActive({ mode, target })} />
      <div className="flex flex-wrap gap-2" role="group" aria-label="Selected face actions">
        <StandardFaceActions context={context} control={control} comparison={comparison} isReview={isReview} open={open} compact={compact} busy={busy} />
        <DispositionButtons context={context} faces={faces} busy={busy} open={open} compact={compact} />
      </div>
      <ActiveFaceAction active={active} faces={faces} person={person} candidate={candidate} run={run} busy={busy} onClose={() => setActive(null)} />
    </div>
  )
}

export function PersonControls(props: PersonProps) {
  return <PersonButtons key={`${props.person.kind}:${props.person.id}`} {...props} />
}

function faceControlsIssue(faces: FaceProps['faces'], context: FaceActionContext): string | null {
  if (new Set(faces.map(face => face.profileId)).size !== 1) return 'Select faces from one model to make changes.'
  if (faces.length > MAX_SELECTED_FACES) return 'Select at most 100 faces to make changes.'
  if (context === 'ignored' && faces.some(face => face.ignored !== true)) return 'Refresh the list before restoring these faces.'
  if (context !== 'ignored' && faces.some(face => face.ignored === true)) return 'Refresh the list before changing these faces.'
  return null
}

export function FaceControls(props: FaceProps & { context: FaceActionContext; compact?: boolean }) {
  const { faces } = props
  if (faces.length === 0) return null
  const issue = faceControlsIssue(faces, props.context)
  if (issue !== null) return <p role="status" className="text-sm text-dim">{issue}</p>
  const contextKey = JSON.stringify([props.context, props.person?.id, faces.map((face) => [face.id, face.personId, face.suggestion?.id, face.alternative?.id, face.skipped, face.ignored])])
  if (props.compact && props.context === 'unassigned') return <UnassignedControls key={contextKey} {...props} />
  return <FaceControlsBody key={contextKey} {...props} />
}
