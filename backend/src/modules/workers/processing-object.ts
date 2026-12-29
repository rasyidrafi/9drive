const JOB_ID = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/i
const OUTPUT_NAME = /^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,190}$/

export function processingObjectKey({ jobId, name, digest }: { jobId: string; name: string; digest: string }): string {
  if (!JOB_ID.test(jobId) || !OUTPUT_NAME.test(name) || !/^[a-f0-9]{64}$/.test(digest)) throw new Error('Invalid processing object')
  return `.9drive-private/processing/${jobId.toLowerCase()}/${name}/${digest}`
}
