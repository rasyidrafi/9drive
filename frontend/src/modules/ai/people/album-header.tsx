import { useState, type RefObject } from 'react'
import { Pencil, UserRound } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Bone } from '@/components/ui/skeleton'
import { personLabel, type Person, type Run } from './api'
import { plural } from './people-format'
import { PersonAction, PersonActionMenu } from './person-dialogs'
import Thumbnail from './thumbnail'

function AlbumAvatar({ faceId, loading }: { faceId: string | null; loading: boolean }) {
  if (loading) return <Bone className="size-full rounded-full" />
  if (faceId !== null && faceId !== '') return <Thumbnail id={faceId} alt="" className="size-full" />
  return <span className="flex size-full items-center justify-center text-dim"><UserRound size={32} aria-hidden="true" /></span>
}

export function AlbumHeader({ person, revision, run, busy, headingRef, onBrowse, cover }: {
  person: Person; revision: number | null; run: Run; busy: boolean
  headingRef: RefObject<HTMLHeadingElement | null>; onBrowse: (profileId: string) => void
  cover: { faceId: string | null; loading: boolean }
}) {
  const [renaming, setRenaming] = useState(false)
  return <header className="mb-6 flex items-center gap-4">
    <span className="size-20 shrink-0 overflow-hidden rounded-full bg-inset sm:size-24">
      <AlbumAvatar {...cover} />
    </span>
    <div className="min-w-0 flex-1">
      <div className="flex items-center gap-1">
        <h1 id="people-detail-title" ref={headingRef} tabIndex={-1} className="truncate font-serif text-3xl" title={personLabel(person)}>{personLabel(person)}</h1>
        <Button type="button" variant="ghost" size="icon" disabled={busy} aria-label={person.identityId === null ? 'Name group' : 'Rename person'} onClick={() => setRenaming(true)}><Pencil size={16} aria-hidden="true" /></Button>
      </div>
      <p className="text-sm text-dim">{plural(person.photoCount, 'media file')}{person.hidden && ' · Hidden from People'}{person.provisional && ' · Candidate pair'}</p>
    </div>
    <PersonActionMenu person={person} revision={revision} run={run} busy={busy} onBrowse={onBrowse} />
    {renaming && <PersonAction person={person} revision={revision} run={run} busy={busy} mode="rename" onClose={() => setRenaming(false)} />}
  </header>
}
