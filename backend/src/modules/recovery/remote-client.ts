import { createReadStream } from 'node:fs'
import { lstat, mkdtemp, readdir, rm, stat, statfs } from 'node:fs/promises'
import { isAbsolute, join } from 'node:path'
import { Readable } from 'node:stream'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import type { workerRecoveryPolicy } from '../../config/recovery.js'
import { recoveryCapabilities } from './capabilities.js'
import { identifyRecoveryCandidate, renderPresentation } from './presentation.js'
import { stageVerifiedRecoverySource } from './staged-source.js'
import type { VerifiedOutput } from './verified-output.js'

const outputLimit = 17_179_869_184
const margin = 1_073_741_824n
const privateMask = 0o077
const leaseLimit = 1024
const claimLimit = 8192
const outputOverhead = 12
const scratchMultiplier = 4n
const noContent = 204
const ok = 200
const attemptTimeoutMs = 7_200_000
const claimTimeoutMs = 30_000
const renewIntervalMs = 10_000
const renewTimeoutMs = 10_000
const staleScratchMs = 86_400_000
const maxMimeLength = 255
const minimumInputBytes = 1n
const leaseSchema = z.object({ lease: z.string().min(1).max(leaseLimit), task: z.enum(['image.recovery', 'video.recovery']),
  profile: z.string(), recoveryVersion: z.literal(1), inputBytes: z.number().int().positive().safe(),
  inputDigest: z.string().regex(/^[a-f0-9]{64}$/), maxOutputBytes: z.number().int().positive().safe().max(outputLimit),
  mimeType: z.string().max(maxMimeLength).optional() }).strict()

type Job = z.infer<typeof leaseSchema>
type Options = { url: string; token: string; root: string; policy: ReturnType<typeof workerRecoveryPolicy>; signal: AbortSignal }
type RequestOptions = { path: string; init: RequestInit; signal: AbortSignal; lease?: string }
type Request = (options: RequestOptions) => Promise<Response>

function client(url: string, token: string): Request {
  const base = new URL(url)
  if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && ['127.0.0.1', 'localhost', '[::1]'].includes(base.hostname))) ||
    base.username !== '' || base.password !== '' || base.search !== '' || base.hash !== '' || token.trim() === '') throw new Error('Invalid remote recovery configuration')
  return ({ path, init, signal, lease }) => fetch(new URL(`${base.pathname.replace(/\/$/, '')}/${path}`, base), {
    ...init, signal, redirect: 'error', headers: { authorization: `Bearer ${token}`,
      ...(lease === undefined ? {} : { 'X-Recovery-Lease': lease }), ...init.headers },
  })
}

async function validateRoot(root: string) {
  const info = await lstat(root)
  if (!isAbsolute(root) || !info.isDirectory() || (info.mode & privateMask) !== 0 || info.uid !== process.getuid?.()) throw new Error('Invalid recovery scratch directory')
}

export async function cleanupRemoteScratch(root: string) {
  await validateRoot(root)
  for (const name of await readdir(root)) {
    if (!/^\.remote-[a-zA-Z0-9]{6}$/.test(name)) continue
    const path = join(root, name)
    const info = await lstat(path).catch(() => undefined)
    if (info?.isDirectory() && info.uid === process.getuid?.() && (info.mode & privateMask) === 0 &&
        Date.now() - info.mtimeMs > staleScratchMs) await rm(path, { recursive: true, force: true })
  }
}

function advertised(policy: Options['policy'], scratchLimit: bigint) {
  const profiles = recoveryCapabilities.filter(item => policy.profiles.has(item.format))
  const tasks = (['image.recovery', 'video.recovery'] as const).flatMap(task => {
    const items = profiles.filter(item => (item.kind === 'probe') === (task === 'video.recovery'))
    return items.length === 0 || scratchLimit < minimumInputBytes ? [] : [{ task, recoveryVersion: 1, profiles: items.map(item => item.format),
      maxInputBytes: Number(items.reduce((limit, item) => item.inputLimit < limit ? item.inputLimit : limit, scratchLimit)), maxOutputBytes: outputLimit }]
  })
  return { profiles, tasks }
}

async function readClaim(response: Response): Promise<Job> {
  if (response.body === null) throw new Error('Invalid remote recovery claim')
  const reader: { read: () => Promise<{ done: true; value?: undefined } | { done: false; value: Uint8Array }>; cancel: () => Promise<void> } = response.body.getReader()
  const chunks: Uint8Array[] = []
  let length = 0
  try {
    for (;;) {
      const chunk = await reader.read()
      if (chunk.done === true) break
      length += chunk.value.byteLength
      if (length > claimLimit) throw new Error('Invalid remote recovery claim')
      chunks.push(chunk.value)
    }
  } finally { void reader.cancel().catch(() => undefined) }
  return leaseSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
}

async function claimJob(request: Request, options: Options): Promise<Job | undefined> {
  const fs = await statfs(options.root, { bigint: true })
  const available = fs.bavail * fs.bsize - margin - BigInt(outputOverhead)
  const { profiles, tasks } = advertised(options.policy, available / scratchMultiplier)
  if (tasks.length === 0) return undefined
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(claimTimeoutMs)])
  const claim = await request({ path: 'claim', init: { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ tasks }) }, signal })
  if (claim.status === noContent) return undefined
  if (!claim.ok) throw new Error('Remote recovery claim failed')
  const job = await readClaim(claim)
  const capability = profiles.find(item => item.format === job.profile && (item.kind === 'probe') === (job.task === 'video.recovery'))
  const task = tasks.find(item => item.task === job.task)
  if (capability === undefined || task === undefined || job.inputBytes > task.maxInputBytes || BigInt(job.inputBytes) > capability.inputLimit || job.maxOutputBytes < job.inputBytes + outputOverhead) throw new Error('Unadvertised recovery claim')
  return job
}

async function renewLease({ request, job, active, lost }: { request: Request; job: Job; active: AbortSignal; lost: AbortController }) {
  try {
    while (!active.aborted) {
      await delay(renewIntervalMs, undefined, { signal: active })
      const signal = AbortSignal.any([active, AbortSignal.timeout(renewTimeoutMs)])
      const response = await request({ path: 'renew', init: { method: 'POST' }, signal, lease: job.lease })
      if (response.status !== noContent) throw new Error('Recovery lease lost')
    }
  } catch { if (!active.aborted) lost.abort() }
}

async function download({ request, job, directory, signal }: { request: Request; job: Job; directory: string; signal: AbortSignal }) {
  const input = await request({ path: 'input', init: { method: 'GET', headers: { 'accept-encoding': 'identity' } }, signal, lease: job.lease })
  if (input.status !== ok || input.body === null || ![null, 'identity'].includes(input.headers.get('content-encoding'))) throw new Error('Remote recovery input failed')
  const body = input.body
  const source = { size: BigInt(job.inputBytes), mimeType: job.mimeType ?? 'application/octet-stream',
    open: () => Promise.resolve(Readable.fromWeb(body)) }
  return await stageVerifiedRecoverySource(source, { destination: join(directory, 'source'), digest: job.inputDigest, signal })
}

async function validateOutput({ hasOutput, proof, job, output }: { hasOutput: boolean; proof: VerifiedOutput | undefined; job: Job; output: string }) {
  if (hasOutput && (proof === undefined || proof.bytes <= BigInt(0) || proof.bytes > BigInt(job.maxOutputBytes) || BigInt((await stat(output)).size) !== proof.bytes)) throw new Error('Invalid recovery output')
}

function outputProof(hasOutput: boolean, proof: VerifiedOutput | undefined) {
  return hasOutput && proof !== undefined ? { proof: { digest: proof.digest, bytes: Number(proof.bytes) } } : {}
}

async function processJob({ request, job, options, signal, directory }: { request: Request; job: Job; options: Options; signal: AbortSignal; directory: string }) {
  const asset = await download({ request, job, directory, signal })
  const identity = await identifyRecoveryCandidate(asset, signal)
  if (!identity.attempt || identity.format !== job.profile) throw new Error('Recovery profile mismatch')
  const output = join(directory, 'candidate')
  let proof: VerifiedOutput | undefined
  const result = await renderPresentation(asset, { output, signal, onVerified(value) { proof = value } })
  signal.throwIfAborted()
  if (result.kind === 'PARTIAL' && !options.policy.partialGif) throw new Error('Partial recovery disabled')
  const hasOutput = result.kind === 'NORMAL' || result.kind === 'REPAIRED' || result.kind === 'PARTIAL'
  await validateOutput({ hasOutput, proof, job, output })
  const metadata = { result, ...outputProof(hasOutput, proof) }
  const headers = { 'content-type': 'application/octet-stream', 'X-Recovery-Result': Buffer.from(JSON.stringify(metadata)).toString('base64url') }
  const body = hasOutput ? Readable.toWeb(createReadStream(output)) : new Uint8Array()
  const response = await request({ path: 'complete', init: { method: 'POST', headers, body, duplex: 'half' }, signal, lease: job.lease })
  if (response.status !== noContent) throw new Error('Remote recovery completion failed')
}

async function executeJob({ request, job, options }: { request: Request; job: Job; options: Options }) {
  const lost = new AbortController()
  const finished = new AbortController()
  const active = AbortSignal.any([options.signal, lost.signal, finished.signal, AbortSignal.timeout(attemptTimeoutMs)])
  const renew = renewLease({ request, job, active, lost })
  let directory: string | undefined
  try {
    const fs = await statfs(options.root, { bigint: true })
    if (fs.bavail * fs.bsize < BigInt(job.inputBytes) * scratchMultiplier + BigInt(outputOverhead) + margin) throw new Error('Insufficient recovery scratch')
    directory = await mkdtemp(join(options.root, '.remote-'))
    await processJob({ request, job, options, signal: active, directory })
    active.throwIfAborted()
  } finally {
    finished.abort()
    await renew
    if (directory !== undefined) await rm(directory, { recursive: true, force: true })
  }
}

export async function runRemoteAttempt(options: Options): Promise<boolean> {
  const request = client(options.url, options.token)
  await validateRoot(options.root)
  const job = await claimJob(request, options)
  if (job === undefined) return false
  await executeJob({ request, job, options })
  return true
}
