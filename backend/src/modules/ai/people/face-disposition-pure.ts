import type { Face } from './types.js'

export type FaceDispositionAction = 'ignore' | 'restore' | 'unassign' | 'resume'

export function applyFaceDisposition(face: Face, action: FaceDispositionAction): string | null {
  if (action === 'resume') {
    face.skipped = false
    return null
  }

  const previousPersonId = face.personId
  face.personId = null
  face.confirmed = false
  face.core = false
  face.suggestion = null
  face.alternative = null
  face.skipped = false

  if (action === 'ignore') face.ignored = true
  else face.ignored = false

  if (action === 'unassign' && previousPersonId !== null && !face.rejected.includes(previousPersonId))
    face.rejected = [...face.rejected, previousPersonId]

  return previousPersonId
}
