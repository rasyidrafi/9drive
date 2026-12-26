import { sha256 } from '@noble/hashes/sha2.js'
import { bytesToHex } from '@noble/hashes/utils.js'

const HASH_CHUNK_BYTES = 2_097_152

export type UploadContentHash = { sha256: string }

export async function hashUploadContents(file: File): Promise<UploadContentHash> {
  const hash = sha256.create()
  for (let offset = 0; offset < file.size; offset += HASH_CHUNK_BYTES) {
    const chunk = await file.slice(offset, offset + HASH_CHUNK_BYTES).arrayBuffer()
    hash.update(new Uint8Array(chunk))
  }
  return { sha256: bytesToHex(hash.digest()) }
}
