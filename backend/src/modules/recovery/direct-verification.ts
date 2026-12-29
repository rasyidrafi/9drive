import { verificationFormat } from './verification-format.js'
import { createHash } from 'node:crypto'
import { z } from 'zod'
import { recoveryDirectUrl } from './direct-url.js'

const maxUrlLength = 8192
const maxEtagLength = 1024
const maxClaimBytes = 32_768
const releaseTimeoutMs = 5_000
const verificationDeadlineMs = 3_600_000
const statusOk = 200
const statusNoContent = 204

const claimSchema = z.object({
  lease: z.string().regex(/^[\x21-\x7e]{1,512}$/),
  inputBytes: z.number().int().nonnegative().safe(),
  input: z.object({
    url: z.string().max(maxUrlLength),
    etag: z.string().regex(/^"[^"\x00-\x1f\x7f]+"$/).max(maxEtagLength),
  }).strict(),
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
  const input = await fetch(recoveryDirectUrl(job.input.url), {
    credentials: 'omit', decompress: false, headers: { 'if-match': job.input.etag, 'accept-encoding': 'identity' }, redirect: 'error', signal,
  })
  if (input.status !== statusOk || !input.body || input.headers.get('etag') !== job.input.etag || ![null, 'identity'].includes(input.headers.get('content-encoding'))) {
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

async function verify(options: VerificationOptions): Promise<boolean> {
  const endpoint = coordinatorUrl(options)
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(verificationDeadlineMs)])
  signal.throwIfAborted()
  const response = await fetch(endpoint('claim'), {
    method: 'POST', redirect: 'error', signal, headers: { authorization: `Bearer ${options.token}` },
  })
  if (response.status === statusNoContent) {
    signal.throwIfAborted()
    return false
  }
  const job = await readClaim(response, signal)
  try {
    const result = await digestInput(job, signal)
    const complete = await fetch(endpoint('complete'), {
      method: 'POST', redirect: 'error', signal,
      headers: { authorization: `Bearer ${options.token}`, 'X-Recovery-Lease': job.lease, 'content-type': 'application/json' },
      body: JSON.stringify(result),
    })
    await complete.body?.cancel().catch(() => undefined)
    signal.throwIfAborted()
    if (complete.status !== statusNoContent) throw new Error('Verification completion failed')
    return true
  } catch (error) {
    await fetch(endpoint('release'), {
      method: 'POST', redirect: 'error', signal: AbortSignal.timeout(releaseTimeoutMs),
      headers: { authorization: `Bearer ${options.token}`, 'X-Recovery-Lease': job.lease },
    }).then(async release => await release.body?.cancel()).catch(() => undefined)
    throw error
  }
}

export async function runVerification(options: VerificationOptions): Promise<boolean> {
  // WHY: Underlying errors may contain signed URLs or credentials.
  try {
    return await verify(options)
  } catch {
    throw new Error('Recovery verification failed')
  }
}
