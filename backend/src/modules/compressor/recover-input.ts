import { open, rm, stat } from 'node:fs/promises'
import { createHash } from 'node:crypto'
import { createReadStream } from 'node:fs'
import { identifyRecoveryCandidate, renderPresentation } from '../recovery/presentation.js'
import { localAsset } from './normalize.js'
import type { CompressionTask } from './client.js'

// WHY: Never feed the engine a presentation different from the verified worker output.
async function matchesProof(output: string, { proof, signal }: { proof: { digest: string; bytes: bigint }; signal: AbortSignal }): Promise<boolean> {
  const info = await stat(output, { bigint: true })
  if (!info.isFile() || info.size !== proof.bytes || proof.bytes <= BigInt(0)) return false
  const hash = createHash('sha256')
  const stream = createReadStream(output, { signal })
  for await (const chunk of stream) hash.update(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk as Uint8Array))
  return hash.digest('hex') === proof.digest
}

export async function recoverCompressionInput(input: string, options: {
  output: string; task: CompressionTask; signal: AbortSignal
  onPartial: (frames: number) => void
}): Promise<boolean> {
  const { output, task, signal } = options
  const source = await localAsset(input, 'application/octet-stream')
  const identity = await identifyRecoveryCandidate(source, signal)
  const matches = task === 'image.compress' ? identity.detectedKind === 'image' : identity.format === 'bmff'
  if (!identity.attempt || !matches) return false
  let proof: { digest: string; bytes: bigint } | undefined
  let accepted = false
  try {
    const result = await renderPresentation(source, { output, signal, onVerified: value => { proof = value } })
    if (!['NORMAL', 'REPAIRED', 'PARTIAL'].includes(result.kind) || proof === undefined) return false
    accepted = await matchesProof(output, { proof, signal })
    if (accepted && result.kind === 'PARTIAL') options.onPartial(result.coverage.frames)
    return accepted
  } finally {
    if (!accepted) await rm(output, { force: true })
  }
}

const pngHeader = Buffer.from('89504e470d0a1a0a', 'hex')
const pngEnd = Buffer.from('0000000049454e44ae426082', 'hex')

// WHY: Some decoders silently accept a truncated PNG. Require verified recovery first.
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
