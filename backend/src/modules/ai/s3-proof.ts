const S3_NULL_VERSION = 'null'

export function isStrongS3Etag(etag: unknown): etag is string {
  return typeof etag === 'string' && etag !== '' && etag !== '""' && !etag.startsWith('W/')
}

export function s3ObjectProof({ etag, versionId, size }: { etag: unknown; versionId: unknown; size: number }): string | null {
  if (!isStrongS3Etag(etag) || !Number.isSafeInteger(size) || size < 0) return null
  const version =
    typeof versionId === 'string' && versionId !== S3_NULL_VERSION
      ? versionId
      : null
  return JSON.stringify(['s3', etag, version, size])
}
