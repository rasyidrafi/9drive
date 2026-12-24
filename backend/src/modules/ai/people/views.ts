import { missing, type Inventory } from './repository.js'
import type { Face, Person } from './types.js'

export function views({ book, active, dates }: Inventory) {
  const faces = [...active].map(id => book.faces[id]).sort((a, b) =>
    dates.get(b.fileId)!.getTime() - dates.get(a.fileId)!.getTime() || a.fileId.localeCompare(b.fileId) || a.slot - b.slot || a.id.localeCompare(b.id))
  const groups = new Map<string, Face[]>()
  for (const face of faces) {
    if (!face.personId) continue
    if (!groups.has(face.personId)) groups.set(face.personId, [])
    groups.get(face.personId)!.push(face)
  }
  function summary(person: Person) {
    const members = groups.get(person.id) ?? []
    const manual = members.find(m => m.id === person.coverId)
    return { ...person, manualCover: !!manual, coverId: (manual ?? members.find(m => m.confirmed) ?? members[0])?.id ?? null,
      photoCount: new Set(members.map(f => f.fileId)).size }
  }
  const people = Object.values(book.people).map(summary).sort((a, b) => b.photoCount - a.photoCount || a.id.localeCompare(b.id))
  const byId = new Map(people.map(person => [person.id, person]))
  function suggestion(face: Face) {
    const person = face.suggestion && byId.get(face.suggestion)
    return person && !person.hidden && person.photoCount && !face.skipped && !face.confirmed ? person : null
  }
  const review = faces.filter(suggestion)
  function list(view: 'person' | 'review' | 'unassigned', personId: string | undefined, offset: number, limit: number) {
    const person = view === 'person' && personId ? byId.get(personId) : null
    if (view === 'person' && !person) throw missing()
    const all = person ? groups.get(person.id) ?? [] : view === 'review' ? review : faces.filter(f => !f.personId)
    const files = new Set(person ? [...new Set(all.map(f => f.fileId))].slice(offset, offset + limit) : [])
    const page = person ? all.filter(f => files.has(f.fileId)) : all.slice(offset, offset + limit)
    return { person, total: person ? person.photoCount : all.length,
      items: page.map(f => ({ id: f.id, fileId: f.fileId, slot: f.slot, personId: f.personId, confirmed: f.confirmed,
        suggestion: suggestion(f), date: dates.get(f.fileId) })) }
  }
  return { people, list, review: review.length }
}
