import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { personLabel, type Person, type Run } from './api'
import { plural } from './people-format'
import type { MergeQuestion } from './people-status-contract'
import { ActionDialog } from './person-dialogs'
import Thumbnail from './thumbnail'
import { ProfileBadges } from './profile-labels'

function AlbumOption({ person, busy, onChoose }: { person: Person; busy: boolean; onChoose?: () => void }) {
  const name = personLabel(person)
  return (
    <div className="flex min-w-0 flex-col items-start gap-2">
      <div className="aspect-[4/3] w-28 max-w-full overflow-hidden rounded-xl bg-inset text-xs text-dim">
        {person.coverId === null
          ? <span className="grid size-full place-items-center">No cover</span>
          : <Thumbnail id={person.coverId} alt={`Cover for ${name}`} className="size-full" />}
      </div>
      <div className="min-w-0">
        <p className="break-words text-sm font-semibold">{name}</p>
        <p className="text-xs text-dim">{plural(person.photoCount, 'photo')}{person.hidden ? ' · Hidden' : ''}</p>
        <ProfileBadges profileIds={person.profileIds} />
      </div>
      {onChoose && <Button type="button" variant="outline" size="sm" className="mt-auto h-auto min-w-0 max-w-full whitespace-normal" disabled={busy} onClick={onChoose}>
        <span className="min-w-0 break-words">Merge into {name}</span>
      </Button>}
    </div>
  )
}

function hasIdentityConflict({ first, second }: MergeQuestion) {
  return first.identityId !== null && second.identityId !== null && first.identityId !== second.identityId
}

function AlbumQuestion({ question, revision, busy, run }: { question: MergeQuestion; revision: number; busy: boolean; run: Run }) {
  const { first, second } = question
  const conflicting = hasIdentityConflict(question)
  const [choice, setChoice] = useState<{ target: Person; source: Person; revision: number } | null>(null)
  const selected = choice?.revision === revision ? choice : null
  return (
    <article className="min-w-0 rounded-xl border border-line bg-surface p-4">
      <div className="grid grid-cols-2 gap-4">
        <AlbumOption person={first} busy={busy} onChoose={conflicting ? undefined : () => setChoice({ target: first, source: second, revision })} />
        <AlbumOption person={second} busy={busy} onChoose={conflicting ? undefined : () => setChoice({ target: second, source: first, revision })} />
      </div>
      <Button type="button" variant="outline" size="sm" className="mt-4" disabled={busy}
        aria-label={`Keep separate: ${personLabel(first)} and ${personLabel(second)}`}
        onClick={() => { void run({ type: 'separate', personId: first.id, sourceId: second.id }, revision) }}>
        Keep separate
      </Button>
      {conflicting && <p className="mt-2 text-sm text-dim">These groups have different linked identities. To merge them, first unlink a group in Per model.</p>}
      {!conflicting && selected !== null && <ActionDialog title="Merge named albums?" submit="Merge albums"
        impact={`“${personLabel(selected.source)}” will no longer appear separately. The merged album will keep the name “${personLabel(selected.target)}”${selected.target.hidden ? ' and stay hidden' : ''}. No photos are deleted.`}
        action={{ type: 'merge', personId: selected.target.id, sourceId: selected.source.id }}
        busy={busy} run={(action) => run(action, selected.revision)} onClose={() => setChoice(null)} />}
    </article>
  )
}

export function NamedAlbumQuestions({ questions, revision, busy, run }: { questions: MergeQuestion[]; revision: number; busy: boolean; run: Run }) {
  if (questions.length === 0) return null
  return (
    <section className="mb-6" aria-labelledby="named-album-questions-title">
      <h2 id="named-album-questions-title" className="mb-2 text-lg font-semibold text-ink">Review named albums</h2>
      <p className="mb-4 max-w-prose text-sm text-dim">
        These albums may show the same person, but their names differ. Choose which name to keep if they’re the same person, or keep the albums separate.
      </p>
      <div className="grid grid-cols-[repeat(auto-fit,minmax(min(100%,20rem),1fr))] gap-4">
        {questions.map((question) => <AlbumQuestion key={JSON.stringify([question.first.id, question.second.id])}
          question={question} revision={revision} busy={busy} run={run} />)}
      </div>
    </section>
  )
}
