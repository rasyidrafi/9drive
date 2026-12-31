import { matchesSource, sourceHeaders, sourceTicket } from '../workers/source-ticket.js'
import { verificationFormat } from './verification-format.js'
import { createHash } from 'node:crypto'
import { setTimeout as delay } from 'node:timers/promises'
import { z } from 'zod'
import { transferUrl } from './direct-url.js'
import { verificationDeadlineMs, verificationHeartbeatHeader, verificationHeartbeatMs } from './lease-policy.js'

const maxClaimBytes = 32_768
const releaseTimeoutMs = 5_000
const renewTimeoutMs = 10_000
const statusOk = 200
const statusNoContent = 204

const claimSchema = z.object({
  lease: z.string().regex(/^[\x21-\x7e]{1,512}$/),
  inputBytes: z.number().int().nonnegative().safe(),
  input: sourceTicket,
}).strict()

async function readClaim(response: Response, signal: AbortSignal): Promise<z.infer<typeof claimSchema>> {
  if (response.status !== statusOk || !response.body) throw new Error('Invalid verification claim')
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let size = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const item = await reader.read()
      if (item.done) break
      const chunk: unknown = item.value
      if (!(chunk instanceof Uint8Array)) throw new Error('Invalid verification claim')
      size += chunk.byteLength
      if (size > maxClaimBytes) throw new Error('Invalid verification claim')
      chunks.push(chunk)
    }
    signal.throwIfAborted()
    return claimSchema.parse(JSON.parse(Buffer.concat(chunks).toString('utf8')))
  } finally {
    await reader.cancel().catch(() => undefined)
  }
}

type VerificationOptions = { url: string; token: string; signal: AbortSignal }
type Claim = z.infer<typeof claimSchema>

function coordinatorUrl(options: VerificationOptions) {
  const base = new URL(options.url)
  if ((base.protocol !== 'https:' && !(base.protocol === 'http:' && ['localhost', '127.0.0.1', '[::1]'].includes(base.hostname))) ||
    base.username || base.password || base.search || base.hash || !/^[\x21-\x7e]{1,512}$/.test(options.token)) {
    throw new Error('Invalid coordinator')
  }
  return (path: string) => new URL(`${base.pathname.replace(/\/$/, '')}/verification/${path}`, base)
}

async function fetchInput(job: Claim, signal: AbortSignal) {
  const input = await fetch(transferUrl(job.input.url), {
    credentials: 'omit', decompress: false, headers: { ...sourceHeaders(job.input), 'accept-encoding': 'identity' }, redirect: 'error', signal,
  })
  if (input.status !== statusOk || !input.body || !matchesSource(input, job.input) || ![null, 'identity'].includes(input.headers.get('content-encoding'))) {
    await input.body?.cancel().catch(() => undefined)
    throw new Error('Invalid verification input')
  }
  return input.body
}

async function digestInput(job: Claim, signal: AbortSignal) {
  const reader = (await fetchInput(job, signal)).getReader()
  const hash = createHash('sha256')
  const format = verificationFormat()
  let bytes = 0
  try {
    for (;;) {
      signal.throwIfAborted()
      const item = await reader.read()
      if (item.done) break
      const chunk: unknown = item.value
      if (!(chunk instanceof Uint8Array)) throw new Error('Invalid verification input')
      bytes += chunk.byteLength
      if (bytes > job.inputBytes) throw new Error('Invalid verification length')
      hash.update(chunk)
      format.update(chunk)
    }
  } finally {
    await reader.cancel().catch(() => undefined)
  }
  signal.throwIfAborted()
  if (bytes !== job.inputBytes) throw new Error('Invalid verification length')
  return { digest: hash.digest('hex'), detectedType: format.result() }
}

async function maintainLease({ url, token, lease, signal, stop }: {
  url: URL; token: string; lease: string; signal: AbortSignal; stop: AbortSignal
}) {
  const waiting = AbortSignal.any([signal, stop])
  for (;;) {
    await delay(verificationHeartbeatMs, undefined, { signal: waiting }).catch(() => undefined)
    if (waiting.aborted) return
    const response = await fetch(url, {
      method: 'POST', redirect: 'error', signal: AbortSignal.any([signal, AbortSignal.timeout(renewTimeoutMs)]),
      headers: { authorization: `Bearer ${token}`, 'X-Transfer-Lease': lease },
    })
    await response.body?.cancel().catch(() => undefined)
    if (response.status !== statusNoContent) throw new Error('Verification renewal failed')
  }
}

type LeaseAttempt = { endpoint: ReturnType<typeof coordinatorUrl>; token: string; job: Claim; signal: AbortSignal }

async function completeLease({ endpoint, token, job, signal }: LeaseAttempt, result: Awaited<ReturnType<typeof digestInput>>) {
  signal.throwIfAborted()
  const response = await fetch(endpoint('complete'), {
    method: 'POST', redirect: 'error', signal,
    headers: { authorization: `Bearer ${token}`, 'X-Transfer-Lease': job.lease, 'content-type': 'application/json' },
    body: JSON.stringify(result),
  })
  await response.body?.cancel().catch(() => undefined)
  signal.throwIfAborted()
  if (response.status !== statusNoContent) throw new Error('Verification completion failed')
}

async function releaseLease({ endpoint, token, job }: LeaseAttempt) {
  await fetch(endpoint('release'), {
    method: 'POST', redirect: 'error', signal: AbortSignal.timeout(releaseTimeoutMs),
    headers: { authorization: `Bearer ${token}`, 'X-Transfer-Lease': job.lease },
  }).then(async release => await release.body?.cancel()).catch(() => undefined)
}

async function verifyClaim(attempt: LeaseAttempt, { heartbeat, lost }: { heartbeat: boolean; lost: AbortController }) {
  const { endpoint, token, job, signal } = attempt
  const stop = new AbortController()
  const renewals = heartbeat
    ? maintainLease({ url: endpoint('renew'), token, lease: job.lease, signal, stop: stop.signal }).catch(() => lost.abort())
    : undefined
  try {
    const result = await digestInput(job, signal)
    // WHY: Let an in-flight renewal finish before sending completion for the same claim.
    stop.abort()
    await renewals
    await completeLease(attempt, result)
  } catch (error) {
    stop.abort()
    await renewals
    await releaseLease(attempt)
    throw error
  }
}

async function verify(options: VerificationOptions): Promise<boolean> {
  const { token } = options
  const endpoint = coordinatorUrl(options)
  const lost = new AbortController()
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(verificationDeadlineMs), lost.signal])
  signal.throwIfAborted()
  const response = await fetch(endpoint('claim'), {
    method: 'POST', redirect: 'error', signal,
    headers: { authorization: `Bearer ${token}`, [verificationHeartbeatHeader]: '1' },
  })
  if (response.status === statusNoContent) {
    signal.throwIfAborted()
    return false
  }
  const job = await readClaim(response, signal)
  await verifyClaim({ endpoint, token, job, signal }, { heartbeat: response.headers.get(verificationHeartbeatHeader) === '1', lost })
  return true
}

export async function runVerification(options: VerificationOptions): Promise<boolean> {
  // WHY: Underlying errors may contain signed URLs or credentials.
  try {
    return await verify(options)
  } catch {
    throw new Error('Upload verification failed')
  }
}
