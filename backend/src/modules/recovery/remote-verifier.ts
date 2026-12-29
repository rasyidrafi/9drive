import { planGif } from './gif-presentation.js'
import { createHash } from 'node:crypto'
import { addAbortSignal } from 'node:stream'
import { collect } from '../compression/validate-io.js'
import type { Asset } from '../compression/validate.js'
import { planBmffRecovery } from './bmff-plan.js'
import { planImageRepair } from './image-plan.js'
import { appendRasterTerminal } from './raster-terminal.js'

const zeroBytes = 0n
const oneByte = 1n
const maxRasterBytes = 16_777_216n

async function digestAsset(asset: Asset, signal: AbortSignal): Promise<string> {
  const hash = createHash('sha256')
  let count = zeroBytes
  const stream = addAbortSignal(signal, await asset.open(zeroBytes, asset.size - oneByte))
  try {
    for await (const chunk of stream) {
      const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
      count += BigInt(bytes.length)
      if (count > asset.size) throw new Error('Invalid source size')
      hash.update(bytes)
    }
  } finally { stream.destroy() }
  if (count !== asset.size) throw new Error('Invalid source size')
  return hash.digest('hex')
}

async function verifyRepair(options: { asset: Asset; profile: string; signal: AbortSignal; outputBytes: bigint; outputDigest: string }): Promise<boolean> {
  const { asset, profile, signal, outputBytes, outputDigest } = options
  if (profile === 'png' || profile === 'jpeg') {
    if (asset.size > maxRasterBytes) return false
    const source = await collect(asset, signal)
    // WHY: The pinned remote sandbox proves decodability; the coordinator only checks the deterministic edit.
    const bytes = appendRasterTerminal(source.bytes, `image/${profile}`)
    return bytes !== null && outputBytes === BigInt(bytes.length) && createHash('sha256').update(bytes).digest('hex') === outputDigest
  }
  const plan = profile === 'bmff' ? await planBmffRecovery(asset, signal) :
    profile === 'webp' ? await planImageRepair(asset, { format: profile, signal }) : null
  return plan !== null && plan.asset.size === outputBytes && await digestAsset(plan.asset, signal) === outputDigest
}

export async function verifyRemoteOutput(options: {
  asset: Asset; profile: string; inputDigest: string; outputDigest: string; outputBytes: bigint
  kind: 'NORMAL' | 'REPAIRED' | 'PARTIAL'; signal: AbortSignal
}): Promise<boolean> {
  const { asset, profile, inputDigest, outputDigest, outputBytes, kind, signal } = options
  if (await digestAsset(asset, signal) !== inputDigest) return false
  if (kind === 'NORMAL') return outputBytes === asset.size && outputDigest === inputDigest
  if (kind === 'PARTIAL') {
    if (profile !== 'gif' || asset.size > maxRasterBytes) return false
    const plan = planGif((await collect(asset, signal)).bytes)
    return plan?.coverage !== undefined && BigInt(plan.bytes.length) === outputBytes &&
      createHash('sha256').update(plan.bytes).digest('hex') === outputDigest
  }
  return await verifyRepair({ asset, profile, signal, outputBytes, outputDigest })
}
