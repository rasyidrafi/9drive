import { workerCapacityCode } from '../workers/capacity.js'
import { acknowledgeUpload } from '../workers/verify-upload.js'
import { directProfiles } from './direct-profiles.js'
import { createHash } from 'node:crypto'
import { lstat, mkdtemp, open, readdir, rm, stat, statfs } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { workerRecoveryPolicy } from '../../config/recovery.js'
import { recoveryDirectHeaders, recoveryDirectUrl } from './direct-url.js'
import { identifyRecoveryCandidate, renderPresentation } from './presentation.js'
import { verifyRemoteOutput } from './remote-verifier.js'
import { stageVerifiedRecoverySource } from './staged-source.js'
import type { VerifiedOutput } from './verified-output.js'

const partSize = 16_777_216
const maxInput = 10_737_418_240
const margin = 1_073_741_824n
const maxUrlLength = 8192
const maxEtagLength = 1024
const maxMimeLength = 255
const privateModeMask = 0o077
const scratchMaxAgeMs = 86_400_000
const maxResponseBytes = 32_768
const statusOk = 200
const statusNoContent = 204
const outputOverhead = 12n
const zeroBytes = 0n
// WHY: Only the pinned input and one size-capped candidate are written. Proof and readback stream.
const capacityMultiplier = 2n

export function recoveryInputLimit(freeBytes: bigint) {
  const available = freeBytes - margin - outputOverhead
  if (available <= zeroBytes) return zeroBytes
  const limit = available / capacityMultiplier
  return limit < BigInt(maxInput) ? limit : BigInt(maxInput)
}

const claimTimeoutMs = 30_000
const attemptTimeoutMs = 7_200_000
const leaseTimeoutMs = 10_000
const transfer = z.object({ url: z.string().max(maxUrlLength), headers: z.record(z.string(), z.string()) }).strict()
const inputTransfer = z.object({ url: z.string().max(maxUrlLength), etag: z.string().regex(/^"[^"\x00-\x1f\x7f]+"$/).max(maxEtagLength) }).strict()
const claim = z.object({ lease: z.string().regex(/^[\x21-\x7e]{1,512}$/), inputBytes: z.number().int().positive().safe().max(maxInput),
  inputDigest: z.string().regex(/^[a-fA-F0-9]{64}$/), mimeType: z.string().max(maxMimeLength), input: inputTransfer }).strict()
type Job = z.infer<typeof claim>
type Options = { url: string; token: string; root: string; policy: ReturnType<typeof workerRecoveryPolicy>; signal: AbortSignal }

async function validateRoot(root: string) {
  const info = await lstat(root)
  if (!isAbsolute(root) || !info.isDirectory() || (info.mode & privateModeMask) !== 0 || info.uid !== process.getuid?.()) throw new Error('Invalid recovery scratch directory')
}

export async function cleanupDirectScratch(root: string) {
  await validateRoot(root)
  for (const name of await readdir(root)) {
    if (!/^\.direct-[a-zA-Z0-9]{6}$/.test(name)) continue
    const path = join(root, name)
    const info = await lstat(path).catch(() => undefined)
    if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & privateModeMask) === 0 && Date.now() - info.mtimeMs > scratchMaxAgeMs) await rm(path, { recursive: true, force: true })
  }
}

function coordinator(options: Options) {
  const base = new URL(options.url)
  if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) || base.username || base.password || base.search || base.hash || !/^[\x21-\x7e]{1,512}$/.test(options.token)) throw new Error('Invalid recovery coordinator configuration')
  let pending: Promise<unknown> = Promise.resolve()
  return async (path: string, { signal, lease, body }: { signal: AbortSignal; lease?: string; body?: unknown }) => {
    const operation = pending.catch(() => undefined).then(async () => {
      signal.throwIfAborted()
      return await fetch(new URL(`${base.pathname.replace(/\/$/, '')}/${path}`, base), {
        method: 'POST', redirect: 'error', signal, headers: { authorization: `Bearer ${options.token}`,
          ...(lease === undefined ? {} : { 'X-Recovery-Lease': lease }), ...(body === undefined ? {} : { 'content-type': 'application/json' }) },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      })
    })
    pending = operation
    return await operation
  }
}
type Request = ReturnType<typeof coordinator>

async function json(response: Response): Promise<unknown> {
  if (!response.ok || response.body === null) throw new Error('Recovery coordinator request failed')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      const item = await reader.read()
      if (item.done) break
      const chunk: unknown = item.value
      if (!(chunk instanceof Uint8Array)) throw new Error('Invalid recovery response')
      size += chunk.byteLength
      if (size > maxResponseBytes) throw new Error('Invalid recovery response')
      chunks.push(chunk)
    }
  } finally { await reader.cancel().catch(() => undefined) }
  return JSON.parse(Buffer.concat(chunks).toString('utf8'))
}

async function upload({ request, job, output, proof, mime, signal }: { request: Request; job: Job; output: string; proof: VerifiedOutput; mime: string; signal: AbortSignal }) {
  const file = await open(output, 'r')
  try {
    const total = Number(proof.bytes)
    for (let offset = 0, number = 1; offset < total; number++) {
      signal.throwIfAborted()
      const bytes = Math.min(partSize, total - offset)
      const data = Buffer.allocUnsafe(bytes)
      let read = 0
      while (read < bytes) {
        const result = await file.read(data, read, bytes - read, offset + read)
        if (result.bytesRead === 0) throw new Error('Recovery output truncated')
        read += result.bytesRead
      }
      const digest = createHash('sha256').update(data).digest('hex')
      const signed = transfer.parse(await json(await request('part', { signal, lease: job.lease, body: { number, bytes, digest, total, mime, outputDigest: proof.digest } })))
      const response = await fetch(recoveryDirectUrl(signed.url), { method: 'PUT', headers: recoveryDirectHeaders(signed.headers), body: data, credentials: 'omit', redirect: 'error', signal })
      await response.body?.cancel()
      if (!response.ok) throw new Error('Recovery part upload failed')
      offset += bytes
    }
  } finally { await file.close() }
}

type ProcessOptions = { request: Request; job: Job; options: Options; directory: string; signal: AbortSignal }
type Asset = Awaited<ReturnType<typeof stageVerifiedRecoverySource>>
type Identity = Awaited<ReturnType<typeof identifyRecoveryCandidate>>

async function validateOutput({ proof, job, output, asset, identity, kind, signal }: {
  proof: VerifiedOutput | undefined; job: Job; output: string; asset: Asset; identity: Identity;
  kind: 'NORMAL' | 'REPAIRED' | 'PARTIAL'; signal: AbortSignal
}): Promise<VerifiedOutput> {
  if (proof === undefined || proof.bytes <= zeroBytes || proof.bytes > BigInt(job.inputBytes) + outputOverhead || BigInt((await stat(output)).size) !== proof.bytes ||
    !await verifyRemoteOutput({ asset, profile: identity.format, inputDigest: job.inputDigest.toLowerCase(), outputDigest: proof.digest, outputBytes: proof.bytes, kind, signal })) throw new Error('Invalid recovery output')
  return proof
}

function completionMetadata({ result, identity, proof }: { result: Awaited<ReturnType<typeof renderPresentation>>; identity: Identity; proof?: VerifiedOutput }) {
  return { result, format: identity.format, detectedKind: identity.detectedKind,
    ...(proof === undefined || (result.kind !== 'NORMAL' && result.kind !== 'REPAIRED' && result.kind !== 'PARTIAL') ? {} : { proof: { bytes: Number(proof.bytes), digest: proof.digest } }) }
}

async function renderJob({ request, job, options, directory, signal }: ProcessOptions, { asset, identity }: { asset: Asset; identity: Identity }) {
  let result: Awaited<ReturnType<typeof renderPresentation>>
  let proof: VerifiedOutput | undefined
  const output = join(directory, 'candidate')
  if (!identity.attempt) result = { kind: identity.outcome, reason: identity.reason }
  else if (!options.policy.profiles.has(identity.format)) result = { kind: 'UNAVAILABLE', reason: 'RECOVERY_PROFILE_DISABLED' }
  else result = await renderPresentation(asset, { output, signal, onVerified(value) { proof = value } })
  signal.throwIfAborted()
  if (result.kind === 'NORMAL' || result.kind === 'REPAIRED' || result.kind === 'PARTIAL') {
    const verified = await validateOutput({ proof, job, output, asset, identity, kind: result.kind, signal })
    await upload({ request, job, output, proof: verified, mime: result.mime, signal })
  }
  const metadata = completionMetadata({ result, identity, proof })
  const submit = (verifiedEtag?: string) => request('complete', { signal, lease: job.lease,
    body: verifiedEtag === undefined || !proof ? metadata : { ...metadata, proof: { ...metadata.proof, verifiedEtag } } })
  const response = proof === undefined ? await submit() :
    await acknowledgeUpload({ bytes: Number(proof.bytes), digest: proof.digest, signal }, submit)
  if (response.status !== statusNoContent) throw new Error('Recovery completion failed')
}

async function processJob(context: ProcessOptions) {
  const { job, directory, signal } = context
  const headers = recoveryDirectHeaders({ 'if-match': job.input.etag, 'accept-encoding': 'identity' })
  const response = await fetch(recoveryDirectUrl(job.input.url), { headers, credentials: 'omit', decompress: false, redirect: 'error', signal })
  if (response.status !== statusOk || response.body === null || response.headers.get('etag') !== job.input.etag ||
    ![null, 'identity'].includes(response.headers.get('content-encoding'))) {
    await response.body?.cancel().catch(() => undefined)
    throw new Error('Recovery input download failed')
  }
  const body = response.body
  const asset = await stageVerifiedRecoverySource({ size: BigInt(job.inputBytes), mimeType: job.mimeType,
    open: () => Promise.resolve(Readable.fromWeb(body)) }, { destination: join(directory, 'source'), digest: job.inputDigest.toLowerCase(), signal })
  const identity = await identifyRecoveryCandidate(asset, signal)
  await renderJob(context, { asset, identity })
}

async function runClaimed({ options, request, job, maxInputBytes }: { options: Options; request: Request; job: Job; maxInputBytes: number }) {
  const lost = new AbortController()
  const done = new AbortController()
  const active = AbortSignal.any([options.signal, lost.signal, done.signal, AbortSignal.timeout(attemptTimeoutMs)])
  const renew = (async () => {
    try {
      while (!active.aborted) {
        await delay(leaseTimeoutMs, undefined, { signal: active })
        if ((await request('renew', { signal: AbortSignal.any([active, AbortSignal.timeout(leaseTimeoutMs)]), lease: job.lease })).status !== statusNoContent) throw new Error('Lease lost')
      }
    } catch { if (!active.aborted) lost.abort() }
  })()
  let directory: string | undefined
  let capacityFailure = false
  try {
    const current = await statfs(options.root, { bigint: true })
    if (job.inputBytes > maxInputBytes || recoveryInputLimit(current.bavail * current.bsize) < BigInt(job.inputBytes)) {
      capacityFailure = true
      throw new Error('Insufficient recovery capacity')
    }
    directory = await mkdtemp(join(options.root, '.direct-'))
    await processJob({ request, job, options, directory, signal: active })
    active.throwIfAborted()
  } catch (error) {
    if (workerCapacityCode(error)) capacityFailure = true
    await request(capacityFailure ? 'capacity' : 'fail', { signal: AbortSignal.timeout(leaseTimeoutMs), lease: job.lease }).catch(() => undefined)
    throw error
  } finally {
    done.abort()
    await renew
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
}

export async function runDirectAttempt(options: Options): Promise<boolean> {
  await validateRoot(options.root)
  if (!directProfiles.every(profile => options.policy.profiles.has(profile)) || !options.policy.partialGif) throw new Error('Incomplete recovery capabilities')
  const request = coordinator(options)
  const fs = await statfs(options.root, { bigint: true })
  const capacity = recoveryInputLimit(fs.bavail * fs.bsize)
  if (capacity <= zeroBytes) return false
  const maxInputBytes = Number(capacity)
  const response = await request('claim', { signal: AbortSignal.any([options.signal, AbortSignal.timeout(claimTimeoutMs)]), body: { recoveryVersion: 2, profiles: directProfiles, maxInputBytes } })
  if (response.status === statusNoContent) return false
  const job = claim.parse(await json(response))
  await runClaimed({ options, request, job, maxInputBytes })
  return true
}
