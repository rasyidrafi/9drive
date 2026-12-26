export const MAX_ARTIFACT_PATH_DEPTH = 4
const MAX_ARTIFACT_SEGMENT_FIELDS = 2

export function isArtifactSegment(part: unknown): part is string {
  if (typeof part !== 'string') return false
  const fields = part.split('.', MAX_ARTIFACT_SEGMENT_FIELDS + 1)
  const extension = fields.at(1)
  return (
    fields.length <= MAX_ARTIFACT_SEGMENT_FIELDS &&
    /^[a-zA-Z0-9_-]+$/.test(fields[0]) &&
    (extension === undefined || /^[a-z0-9]+$/.test(extension))
  )
}
