export type ArtifactAttempt = { kind: 'processing' | 'media'; id: string }

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
const processingKeyPattern =
  /^\.9drive-private\/processing\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/([A-Za-z0-9][A-Za-z0-9_.-]{0,190})\/([a-f0-9]{64})$/
const mediaKeyPattern =
  /^\.9drive-private\/thumb\/([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\/[a-f0-9]{64}\/([a-f0-9]{64})\.webp$/

export function artifactAttemptForKey(options: {
  key: string
  digest: string
  intent?: ArtifactAttempt
}): ArtifactAttempt | undefined {
  const processing = processingKeyPattern.exec(options.key)
  const media = mediaKeyPattern.exec(options.key)
  const inferred: ArtifactAttempt | undefined =
    processing !== null && processing[3] === options.digest
      ? { kind: 'processing', id: processing[1].toLowerCase() }
      : media !== null && media[2] === options.digest
        ? { kind: 'media', id: media[1].toLowerCase() }
        : undefined
  if (options.intent === undefined) return inferred
  const id = options.intent.id.toLowerCase()
  if (!uuid.test(id) || inferred === undefined || inferred.kind !== options.intent.kind || inferred.id !== id) {
    throw new Error('Invalid artifact intent')
  }
  return inferred
}
