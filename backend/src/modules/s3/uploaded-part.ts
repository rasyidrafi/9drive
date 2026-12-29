import { ListPartsCommand, type ListPartsCommandOutput, type Part, type S3Client } from '@aws-sdk/client-s3'

const maxParts = 10_000
const pageSize = 1_000

type Request = {
  target: { Bucket: string; Key: string; UploadId: string }
  number: number
  signal?: AbortSignal
}

function validateListing(reply: ListPartsCommandOutput, target: Request['target']) {
  if ((reply.Parts?.length ?? 0) > maxParts || (reply.UploadId !== undefined && reply.UploadId !== target.UploadId) ||
    (reply.Key !== undefined && reply.Key !== target.Key) || (reply.Bucket !== undefined && reply.Bucket !== target.Bucket)) {
    throw new Error('Invalid multipart response')
  }
}

function matchingPart(parts: Part[], number: number) {
  const candidates = parts.filter(part => part.PartNumber === number)
  if (candidates.length > 1) throw new Error('Ambiguous multipart acknowledgement')
  return candidates.at(0)
}

// WHY: A gateway may ignore the marker or return an entire page. Never
// WHY: treat the first row as an acknowledgement for a different part.
export async function uploadedPart(client: S3Client, { target, number, signal }: Request) {
  if (!Number.isSafeInteger(number) || number < 1 || number > maxParts) throw new Error('Invalid multipart part number')
  const list = async (query: { PartNumberMarker?: string; MaxParts?: number }) => {
    const reply = await client.send(new ListPartsCommand({ ...target, ...query }), { abortSignal: signal })
    validateListing(reply, target)
    return matchingPart(reply.Parts ?? [], number)
  }
  const part = await list({ PartNumberMarker: String(number - 1), MaxParts: 1 })
  if (part || number === 1) return part
  // WHY: Some services honor MaxParts but ignore PartNumberMarker. Ask once
  // WHY: for the page containing the requested part and fail closed if absent.
  const start = Math.floor((number - 1) / pageSize) * pageSize
  return await list(start === 0 ? {} : { PartNumberMarker: String(start) })
}
