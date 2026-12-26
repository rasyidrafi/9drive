import { UserRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { personLabel, type Person } from './api'
import { plural } from './people-format'
import Thumbnail from './thumbnail'

type Decision = 'confirm' | 'reject'

function CandidateCard({ person, label, busy, onDecision }: {
  person: Person; label: string; busy: boolean; onDecision: (mode: Decision, person: Person) => void
}) {
  return (
    <div className="min-w-0 rounded-xl border border-line p-3">
      <div className="mb-3 flex items-center gap-3">
        {person.coverId !== null ? <Thumbnail id={person.coverId} alt="" className="size-14 shrink-0 rounded-lg" /> :
          <span className="grid size-14 shrink-0 place-items-center rounded-lg bg-inset text-dim"><UserRound aria-hidden="true" size={20} /></span>}
        <div className="min-w-0">
          <p className="text-xs text-dim">{label}</p>
          <p className="text-sm font-semibold break-words">{personLabel(person)}</p>
          <p className="text-xs text-dim">{plural(person.photoCount, 'file')}</p>
        </div>
      </div>
      <div className="flex flex-wrap gap-2">
        <Button type="button" variant="outline" size="sm" disabled={busy} aria-label={`Confirm ${label.toLowerCase()}: ${personLabel(person)}`}
          onClick={() => onDecision('confirm', person)}>Confirm</Button>
        <Button type="button" variant="outline" size="sm" disabled={busy} aria-label={`Reject ${label.toLowerCase()}: ${personLabel(person)}`}
          onClick={() => onDecision('reject', person)}>Reject</Button>
      </div>
    </div>
  )
}

export function ReviewCandidates({ candidate, alternative, busy, onDecision }: {
  candidate: Person; alternative: Person | null; busy: boolean; onDecision: (mode: Decision, person: Person) => void
}) {
  return (
    <>
      <p className="text-sm text-dim">{alternative === null
        ? 'Does this face belong in the suggested album?'
        : 'This face could belong in either album. Compare the covers before deciding.'}</p>
      <div className="grid gap-2 sm:grid-cols-2">
        <CandidateCard person={candidate} label="Suggested person" busy={busy} onDecision={onDecision} />
        {alternative !== null && <CandidateCard person={alternative} label="Alternative person" busy={busy} onDecision={onDecision} />}
      </div>
    </>
  )
}
