import { open } from 'node:fs/promises'

const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex')
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex')

// WHY: Some decoders silently accept a truncated PNG. Reject it before encoding.
export async function missingPngEnd(path: string): Promise<boolean> {
  const file = await open(path, 'r')
  try {
    const head = Buffer.alloc(pngHeader.length)
    await file.read(head, 0, head.length, 0)
    if (!head.equals(pngHeader)) return false
    const { size } = await file.stat()
    if (size < pngEnd.length) return true
    const tail = Buffer.alloc(pngEnd.length)
    await file.read(tail, 0, tail.length, size - tail.length)
    return !tail.equals(pngEnd)
  } finally {
    await file.close()
  }
}
