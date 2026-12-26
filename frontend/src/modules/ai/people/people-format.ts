import { faceDateLabel, personLabel, type Action, type Face, type Person, type Status } from './api'
import type { MainView } from './people-types'

export const plural = (amount: number, noun: string) =>
  `${amount} ${noun}${amount === 1 ? '' : 's'}`

const SUCCESS_TEXT = new Map<Exclude<Action['type'], 'hide'>, string>([
  ['undo', 'The latest People change was undone.'],
  ['create', 'A new person was created from the selected faces.'],
  ['confirm', 'Faces confirmed.'],
  ['reject', 'Faces rejected for that person.'],
  ['move', 'Faces moved.'],
  ['split', 'Faces split from their previous group.'],
  ['skip', 'Review skipped for those faces.'],
  ['rename', 'Name saved.'],
  ['cover', 'Cover updated.'],
  ['merge', 'People merged.'],
  ['separate', 'Albums kept separate.'],
])

export function successText(action: Action): string {
  if (action.type === 'hide') return action.hidden ? 'Person hidden.' : 'Person shown again.'
  return SUCCESS_TEXT.get(action.type) ?? ''
}

export function faceStateText(face: Face): string {
  if (face.skipped) return 'Dismissed from review'
  if (face.confirmed) return face.personId !== null ? 'Confirmed in this group' : 'Confirmed'
  if (face.alternative !== null) return 'Two possible matches'
  if (face.suggestion !== null) return `Suggested: ${personLabel(face.suggestion)}`
  if (face.personId !== null) return 'In a group'
  return 'Waiting for evidence'
}

const HISTORY_LABELS = new Map<string, string>([
  ['auto-merge', 'Automatically combined duplicate albums'], ['merge', 'Merged albums'],
  ['separate', 'Kept albums separate'],
  ['create', 'Created an album'], ['confirm', 'Confirmed faces'], ['reject', 'Rejected a match'],
  ['move', 'Moved faces'], ['split', 'Split faces'], ['skip', 'Dismissed a suggestion'],
  ['rename', 'Changed a name'], ['hide', 'Changed album visibility'], ['cover', 'Changed a cover'],
])

export function historyLabel(kind: string): string {
  return HISTORY_LABELS.get(kind) ?? 'Updated People'
}

export function faceViewFor(
  detailPersonId: string | null,
  view: MainView,
): 'person' | 'review' | 'unassigned' | null {
  if (detailPersonId !== null) return 'person'
  if (view === 'review') return 'review'
  if (view === 'unassigned') return 'unassigned'
  return null
}

export function peopleLiveSummary({
  view,
  total,
  hidden,
  query,
  status,
  facesTotal,
}: {
  view: MainView
  total: number
  hidden: boolean
  query: string
  status: Status | null
  facesTotal: number
}): string {
  if (view === 'people') {
    if (total === 0) return ''
    const search = query.trim()
    const suffix = search !== '' ? ` matching “${search}”` : ''
    return `${plural(total, 'album')} ${hidden ? 'hidden' : 'shown'}${suffix}`
  }
  if (view === 'review')
    return status === null ? '' : `${plural(status.review, 'item')} waiting for review`
  return facesTotal > 0 ? plural(facesTotal, 'unassigned face') : ''
}

export function photoViewerTitle(first: Face | undefined): string {
  const dateLabel = first === undefined ? null : faceDateLabel(first.date)
  return dateLabel !== null ? `Photo from ${dateLabel}` : 'Photo'
}

export function visibleViewerFile(
  viewerFileId: string | null,
  fileIds: readonly string[],
): string | null {
  return viewerFileId !== null && fileIds.includes(viewerFileId) ? viewerFileId : null
}

export function sameSelectedPerson(faces: readonly Face[], person: Person | null): Person | null {
  return person !== null && faces.every((face) => face.personId === person.id) ? person : null
}

export function suggestedCandidate(faces: readonly Face[]): Person | null {
  const suggestion = faces.at(0)?.suggestion ?? null
  return suggestion !== null && faces.every((face) => face.suggestion?.id === suggestion.id)
    ? suggestion
    : null
}

function reviewLabelFor(selectedPerson: Person | null, candidate: Person | null): string | null {
  if (selectedPerson !== null || candidate === null) return null
  return personLabel(candidate)
}

function moveControl(
  isReview: boolean,
  grouped: boolean,
): { moveMode: 'split' | 'move'; moveLabel: string } {
  if (isReview) return { moveMode: 'move', moveLabel: 'Choose another person' }
  return grouped
    ? { moveMode: 'split', moveLabel: 'Split / move' }
    : { moveMode: 'move', moveLabel: 'Move faces' }
}

function confirmDisabled({
  busy,
  selectedPerson,
  faces,
}: {
  busy: boolean
  selectedPerson: Person | null
  faces: readonly Face[]
}): boolean {
  if (busy) return true
  return selectedPerson !== null && faces.every((face) => face.confirmed)
}

export function faceControlState({
  faces,
  person,
  busy,
}: {
  faces: readonly Face[]
  person: Person | null
  busy: boolean
}) {
  const candidate = suggestedCandidate(faces)
  const selectedPerson = sameSelectedPerson(faces, person)
  const reviewLabel = reviewLabelFor(selectedPerson, candidate)
  const isReview = reviewLabel !== null
  const grouped = faces.every((face) => face.personId !== null)
  return {
    candidate,
    selectedPerson,
    isReview,
    reviewLabel,
    canSkip: selectedPerson === null && faces.every((face) => face.suggestion !== null),
    showDecision: selectedPerson !== null || candidate !== null,
    confirmDisabled: confirmDisabled({ busy, selectedPerson, faces }),
    ...moveControl(isReview, grouped),
    showCreate: !grouped || isReview,
    showCover: selectedPerson !== null && faces.length === 1,
  }
}
