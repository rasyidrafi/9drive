import { createHash, randomBytes } from 'node:crypto'
import { createWriteStream } from 'node:fs'
import { rm } from 'node:fs/promises'
import { addAbortSignal, Readable, Transform, type TransformCallback } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { threeArgumentCallback } from '../../utils/positional-callback.js'
import { matchesRecoveryCapability } from '../workers/processing-capabilities.js'
import { recoveryCapabilities } from './capabilities.js'
import { verifiedGifCoverage } from './coverage.js'
import type { RenderPresentation } from './execute.js'
import { RemoteCapacityError } from './remote-capacity-error.js'
import { verifyRemoteOutput } from './remote-verifier.js'

export { RemoteCapacityError } from './remote-capacity-error.js'

const leaseMs = 60_000
const claimWaitMs = 15_000
const outputOverhead = 12
const leaseBytes = 32
const zeroBytes = BigInt(0)
const oneByte = BigInt(1)
type Result = Awaited<ReturnType<RenderPresentation>>
type Asset = Parameters<RenderPresentation>[0]
type Options = Parameters<RenderPresentation>[1]
type Pending = {
  asset: Asset; options: Options; task: 'image.recovery' | 'video.recovery'; profile: string; digest: string
  resolve: (result: Result) => void; reject: (error: Error) => void
  worker?: string; lease?: string; expires: number; timer?: ReturnType<typeof setTimeout>
  controller: AbortController; busy: boolean; abort: () => void
}

function invalid(): never { throw new HttpError(HTTP.CONFLICT, 'LEASE_STALE', 'Lease is no longer valid.') }
function bad(): never { throw new HttpError(HTTP.BAD_REQUEST, 'VALIDATION_ERROR', 'Invalid recovery result.') }
function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}
function parseResult(value: unknown): Result {
  if (!record(value)) return bad()
  if (value.kind === 'UNCHANGED') return { kind: 'UNCHANGED' }
  return parseMediaResult(value)
}
function parseMediaResult(value: Record<string, unknown>): Result {
  if ((value.kind === 'UNAVAILABLE' || value.kind === 'NOT_MEDIA') &&
    typeof value.reason === 'string' && /^[A-Z0-9_]{1,64}$/.test(value.reason)) return { kind: value.kind, reason: value.reason }
  if ((value.kind === 'NORMAL' || value.kind === 'REPAIRED') &&
    typeof value.mime === 'string' && /^(image|video)\/[a-z0-9.+-]{1,64}$/.test(value.mime)) return { kind: value.kind, mime: value.mime }
  return parsePartialResult(value)
}
function parsePartialResult(value: Record<string, unknown>): Result {
  if (value.kind === 'PARTIAL' && value.mime === 'image/gif') {
    const coverage = verifiedGifCoverage(value.coverage)
    if (coverage !== undefined) return { kind: 'PARTIAL', mime: 'image/gif', coverage }
  }
  return bad()
}

function outputProof(metadata: Record<string, unknown>, { pending, hasOutput }: { pending: Pending; hasOutput: boolean }) {
  if (!hasOutput) {
    if (metadata.proof !== undefined) return bad()
    return { bytes: zeroBytes, digest: '' }
  }
  if (!record(metadata.proof) || typeof metadata.proof.digest !== 'string' || !/^[a-f0-9]{64}$/.test(metadata.proof.digest)) return bad()
  return validOutputProof(metadata.proof, { pending, digest: metadata.proof.digest })
}
function validOutputProof(proof: Record<string, unknown>, { pending, digest }: { pending: Pending; digest: string }) {
  const bytes = proof.bytes
  if (!((typeof bytes === 'number' && Number.isSafeInteger(bytes) && bytes > 0) ||
    (typeof bytes === 'string' && /^[1-9][0-9]{0,15}$/.test(bytes)))) return bad()
  const parsed = BigInt(bytes)
  if (parsed > pending.asset.size + BigInt(outputOverhead)) return bad()
  return { bytes: parsed, digest }
}

function completionMetadata(metadata: unknown, pending: Pending) {
  if (!record(metadata)) return bad()
  const result = parseResult(metadata.result)
  const hasOutput = result.kind === 'NORMAL' || result.kind === 'REPAIRED' || result.kind === 'PARTIAL'
  const expectedMime: Record<string, string> = { gif: 'image/gif', png: 'image/png', jpeg: 'image/jpeg', webp: 'image/webp', bmff: 'video/mp4' }
  if (hasOutput && result.mime !== expectedMime[pending.profile]) return bad()
  return { result, hasOutput, proof: outputProof(metadata, { pending, hasOutput }) }
}

type Completion = { workerId: string; lease: string; metadata: unknown; body: Readable; reauthorize?: () => Promise<void> }
type ReceivedCompletion = Omit<Completion, 'metadata'> & ReturnType<typeof completionMetadata>

async function writeOutput(request: ReceivedCompletion, { pending, limit, state }: { pending: Pending; limit: Transform; state: { created: boolean } }) {
  if (request.hasOutput) {
    const output = createWriteStream(pending.options.output, { flags: 'wx', mode: 0o600 })
    output.once('open', () => { state.created = true })
    await pipeline(request.body, limit, output, { signal: pending.controller.signal })
  } else {
    const sink = new Transform({ transform: threeArgumentCallback(([_chunk, _encoding, callback]: [Buffer, BufferEncoding, TransformCallback]) => { callback() }) })
    await pipeline(request.body, limit, sink, { signal: pending.controller.signal })
  }
}

function outputMeter(maxBytes: bigint) {
  const hash = createHash('sha256')
  let count = zeroBytes
  const stream = new Transform({ transform: threeArgumentCallback(([chunk, _encoding, callback]: [Buffer, BufferEncoding, TransformCallback]) => {
    count += BigInt(chunk.length)
    if (count > maxBytes) return callback(new HttpError(HTTP.CONTENT_TOO_LARGE, 'PROCESSING_OUTPUT_LIMIT', 'Output limit exceeded.'))
    hash.update(chunk)
    callback(null, chunk)
  }) })
  return { stream, count: () => count, digest: () => hash.digest('hex') }
}

async function verifyCompletion({ request, pending, meter }: { request: ReceivedCompletion; pending: Pending; meter: ReturnType<typeof outputMeter> }) {
  const { result, hasOutput, proof } = request
  const count = meter.count()
  if (count !== proof.bytes || (hasOutput && meter.digest() !== proof.digest)) return bad()
  if ((result.kind === 'NORMAL' || result.kind === 'REPAIRED' || result.kind === 'PARTIAL') &&
      !await verifyRemoteOutput({ asset: pending.asset, profile: pending.profile, inputDigest: pending.digest,
        outputDigest: proof.digest, outputBytes: count, kind: result.kind, signal: pending.controller.signal })) return bad()
  if (request.reauthorize !== undefined) await request.reauthorize()
  return count
}

export class RecoveryBridge {
  private pending?: Pending

  readonly render: RenderPresentation = async (asset, options) => {
    if (this.pending !== undefined) throw new RemoteCapacityError('Recovery bridge busy')
    const context = options.recovery
    if (context === undefined || !/^[a-f0-9]{64}$/.test(context.inputDigest) || asset.size <= zeroBytes || asset.size > BigInt(Number.MAX_SAFE_INTEGER - outputOverhead)) {
      throw new Error('Invalid recovery context')
    }
    const capability = recoveryCapabilities.find(item => item.format === context.format && item.kind === context.detectedKind)
    if (capability === undefined || asset.size > capability.inputLimit) throw new Error('Invalid recovery context')
    const task = capability.kind === 'probe' ? 'video.recovery' : 'image.recovery'
    return await new Promise<Result>((resolve, reject) => {
      const pending: Pending = { asset, options, task, profile: context.format, digest: context.inputDigest,
        resolve, reject, expires: Date.now() + claimWaitMs, controller: new AbortController(), busy: false,
        abort: () => this.fail(pending, new Error('Recovery cancelled')) }
      this.pending = pending
      pending.timer = setTimeout(() => this.fail(pending, new RemoteCapacityError('Recovery claim timed out')), claimWaitMs)
      pending.timer.unref()
      options.signal.addEventListener('abort', pending.abort, { once: true })
      if (options.signal.aborted) pending.abort()
    })
  }

  private fail(pending: Pending, error: Error) {
    if (this.pending !== pending) return
    this.pending = undefined
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.options.signal.removeEventListener('abort', pending.abort)
    pending.controller.abort()
    pending.reject(error)
  }

  private active(worker: string, lease: string): Pending {
    const pending = this.pending
    if (pending === undefined || pending.worker !== worker || pending.lease !== lease || Date.now() >= pending.expires) {
      if (pending !== undefined && pending.lease !== undefined && Date.now() >= pending.expires) this.fail(pending, new RemoteCapacityError('Recovery lease expired'))
      return invalid()
    }
    return pending
  }

  taskFor(workerId: string, lease: string): string { return this.active(workerId, lease).task }

  claim(workerId: string, capabilities: unknown): object | null {
    const pending = this.pending
    if (pending !== undefined && pending.lease === undefined && Date.now() >= pending.expires) {
      this.fail(pending, new RemoteCapacityError('Recovery claim timed out'))
      return null
    }
    if (!workerId || pending === undefined || pending.lease !== undefined || !record(capabilities) || !Array.isArray(capabilities.tasks)) return null
    const inputBytes = Number(pending.asset.size)
    const maxOutputBytes = inputBytes + outputOverhead
    const job = { task: pending.task, inputBytes: pending.asset.size,
      params: { recoveryVersion: 1, profile: pending.profile, maxOutputBytes } }
    if (!capabilities.tasks.some(entry => matchesRecoveryCapability(entry, job))) return null
    pending.worker = workerId
    pending.lease = randomBytes(leaseBytes).toString('hex')
    this.extend(pending)
    return { lease: pending.lease, task: pending.task, profile: pending.profile, recoveryVersion: 1,
      inputBytes, inputDigest: pending.digest, maxOutputBytes, mimeType: pending.asset.mimeType }
  }

  private extend(pending: Pending) {
    if (pending.timer !== undefined) clearTimeout(pending.timer)
    pending.expires = Date.now() + leaseMs
    pending.timer = setTimeout(() => this.fail(pending, new RemoteCapacityError('Recovery lease expired')), leaseMs)
    pending.timer.unref()
  }

  renew(workerId: string, lease: string): void { this.extend(this.active(workerId, lease)) }

  async input(workerId: string, lease: string): Promise<Readable> {
    const pending = this.active(workerId, lease)
    const stream = await pending.asset.open(zeroBytes, pending.asset.size - oneByte)
    try { this.active(workerId, lease) } catch (error) { stream.destroy(); throw error }
    addAbortSignal(pending.controller.signal, stream)
    const bounded = async function* () {
      let count = zeroBytes
      try {
        for await (const chunk of stream) {
          const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk)
          count += BigInt(bytes.length)
          if (count > pending.asset.size) throw new Error('Recovery input exceeded its declared size')
          yield bytes
        }
        if (count !== pending.asset.size) throw new Error('Recovery input was truncated')
      } finally { stream.destroy() }
    }
    return addAbortSignal(pending.controller.signal, Readable.from(bounded()))
  }

  async complete({ workerId, lease, metadata, body, reauthorize }: Completion): Promise<void> {
    const pending = this.active(workerId, lease)
    if (pending.busy) throw new HttpError(HTTP.CONFLICT, 'WORKSPACE_BUSY', 'Workspace is busy.')
    const { result, hasOutput, proof } = completionMetadata(metadata, pending)
    await this.receiveOutput({ workerId, lease, body, reauthorize, result, hasOutput, proof }, pending)
  }

  private async receiveOutput(request: ReceivedCompletion, pending: Pending): Promise<void> {
    const { workerId, lease } = request
    const { result, hasOutput, proof } = request
    pending.busy = true
    const meter = outputMeter(proof.bytes)
    const outputState = { created: false }
    try {
      await writeOutput(request, { pending, limit: meter.stream, state: outputState })
      this.active(workerId, lease)
      const count = await verifyCompletion({ request, pending, meter })
      this.active(workerId, lease)
      if (hasOutput) pending.options.onVerified?.({ digest: proof.digest, bytes: count })
      this.pending = undefined
      if (pending.timer !== undefined) clearTimeout(pending.timer)
      pending.options.signal.removeEventListener('abort', pending.abort)
      pending.controller.abort()
      pending.resolve(result)
    } catch (error) {
      if (outputState.created) await rm(pending.options.output, { force: true })
      throw error
    } finally { pending.busy = false }
  }
}
