import { type Inventory, missing } from '../people-repository.js'
import type { Face, Person } from './types.js'

type FaceList = {
  view: 'person' | 'review' | 'unassigned'
  personId: string | undefined
  offset: number
  limit: number
}

function isUnassigned(face: Face) {
  return face.personId === null || face.personId === ''
}

function pageFaces(
  faces: Face[],
  { offset, limit, byFile }: { offset: number; limit: number; byFile: boolean },
) {
  if (!byFile) return faces.slice(offset, offset + limit)
  const files = new Set(
    [...new Set(faces.map((face) => face.fileId))].slice(offset, offset + limit),
  )
  return faces.filter((face) => files.has(face.fileId))
}

function sortedActiveFaces({ book, active, dates }: Inventory) {
  function fileTime(fileId: string) {
    const date = dates.get(fileId)
    if (date === undefined) throw new Error('Missing active file date')
    return date.getTime()
  }
  return Object.entries(book.faces)
    .filter(([id]) => active.has(id))
    .map(([, face]) => face)
    .sort(
      (left, right) =>
        fileTime(right.fileId) - fileTime(left.fileId) ||
        left.fileId.localeCompare(right.fileId) ||
        left.slot - right.slot ||
        left.id.localeCompare(right.id),
    )
}

function groupFaces(faces: Face[]) {
  const groups = new Map<string, Face[]>()
  for (const face of faces) {
    if (face.personId === null || face.personId === '') continue
    const members = groups.get(face.personId)
    if (members === undefined) groups.set(face.personId, [face])
    else members.push(face)
  }
  return groups
}

function summarizePerson(person: Person, members: Face[]) {
  const manual = members.find((member) => member.id === person.coverId)
  return {
    ...person,
    manualCover: manual !== undefined,
    coverId: (manual ?? members.find((member) => member.confirmed) ?? members.at(0))?.id ?? null,
    photoCount: new Set(members.map((face) => face.fileId)).size,
  }
}

export function views(inventory: Inventory) {
  const { book, dates } = inventory
  const faces = sortedActiveFaces(inventory)
  const groups = groupFaces(faces)
  const people = Object.values(book.people)
    .map((person) => summarizePerson(person, groups.get(person.id) ?? []))
    .sort((left, right) => right.photoCount - left.photoCount || left.id.localeCompare(right.id))
  const byId = new Map(people.map((person) => [person.id, person]))
  function suggestion(face: Face) {
    if (face.suggestion === null || face.suggestion === '') return null
    const person = byId.get(face.suggestion)
    return person !== undefined &&
      !person.hidden &&
      person.photoCount > 0 &&
      !face.skipped &&
      !face.confirmed
      ? person
      : null
  }
  const review = faces.filter(suggestion)
  function list({ view, personId, offset, limit }: FaceList) {
    const person =
      view === 'person' && personId !== undefined && personId !== '' ? byId.get(personId) : null
    if (view === 'person' && !person) throw missing()
    const all = person
      ? (groups.get(person.id) ?? [])
      : view === 'review'
        ? review
        : faces.filter(isUnassigned)
    const page = pageFaces(all, { offset, limit, byFile: person != null })
    return {
      person,
      total: person ? person.photoCount : all.length,
      items: page.map((face) => ({
        id: face.id,
        fileId: face.fileId,
        slot: face.slot,
        personId: face.personId,
        confirmed: face.confirmed,
        suggestion: suggestion(face),
        date: dates.get(face.fileId),
      })),
    }
  }
  return { people, list, review: review.length }
}
