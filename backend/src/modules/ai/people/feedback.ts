import type { Face, Person } from './types.js'

export function separate(first: Person, second: Person) {
  first.separated = [...new Set([...(first.separated ?? []), second.id])].sort()
  second.separated = [...new Set([...(second.separated ?? []), first.id])].sort()
}

export function isSeparated(first: Person, second: Person): boolean {
  return (first.separated?.includes(second.id) ?? false) || (second.separated?.includes(first.id) ?? false)
}

export function normalizeSuggestion(face: Face, people: ReadonlyMap<string, Person>) {
  const valid = (id: string | null | undefined): id is string =>
    id != null && id !== face.personId && people.has(id) && !face.rejected.includes(id)
  const suggestion = valid(face.suggestion) ? face.suggestion : null
  if (suggestion !== face.suggestion) face.skipped = false
  face.suggestion = suggestion
  if (face.alternative !== undefined && (suggestion === null || !valid(face.alternative) || face.alternative === suggestion)) {
    face.alternative = null
  }
}

export function clearReview(face: Face) {
  face.suggestion = null
  if (face.alternative !== undefined) face.alternative = null
  face.skipped = false
}
