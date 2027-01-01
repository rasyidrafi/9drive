import { setTimeout as delay } from 'node:timers/promises'
import { checkSourceDigest, matchesSource, sourceHeaders, verifiedSourceTicket } from './source-ticket.js'
import { HTTP } from '../../utils/http-status.js'

type Options = { signal: AbortSignal; timeoutMs: number; range?: string }
type Transfer<T> = { rejectTicket?: (status: number) => Error; request: (headers: Record<string, string>) => Promise<Response>; receive: (response: Response) => Promise<T> }

function storageUrl(raw: string) {
  const url = URL.parse(raw)
  if (url?.protocol !== 'https:' || url.username || url.password || url.hash || (url.searchParams.get('X-Amz-Signature') ?? '') === '') return null
  return url
}

function parseTicket(value: unknown) {
  if (typeof value !== 'object' || value === null || !('url' in value) || typeof value.url !== 'string') return null
  const url = storageUrl(value.url)
  if (!url) return null
  if (!('etag' in value) && !('lastModified' in value) && !('sha256' in value)) return { url: value.url, etag: undefined, lastModified: undefined, sha256: undefined }
  const ticket = verifiedSourceTicket.safeParse(value)
  return ticket.success ? ticket.data : null
}

async function fromStorage(ticket: Response, { range, signal, timeoutMs }: Options) {
  const parsed = parseTicket(await ticket.json())
  if (!parsed) return null
  const { url } = parsed
  const headers = new Headers({ ...sourceHeaders(parsed), 'Accept-Encoding': 'identity' })
  if (range !== undefined) headers.set('Range', range)
  // WHY: Never use the authenticated worker transport for provider requests.
  const response = await fetch(url, { headers, redirect: 'error', credentials: 'omit', decompress: false,
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) })
  if (response.ok && !matchesSource(response, parsed)) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  const whole = range === undefined || (range === `bytes=0-${Number(response.headers.get('content-length')) - 1}` &&
    response.headers.get('content-range') === `bytes ${range.slice('bytes='.length)}/${response.headers.get('content-length')}`)
  return normalizeRange(whole && parsed.sha256 !== undefined ? checkSourceDigest(response, parsed.sha256) : response, range)
}

function normalizeRange(response: Response, range: string | undefined) {
  /* WHY: Filen reports 200 for bounded ranges. The consumer still verifies the exact
   * Content-Range, encoding, total and byte count on the S3 response. */
  if (range !== undefined && response.status === HTTP.OK && response.headers.has('content-range')) {
    return new Response(response.body, { status: HTTP.PARTIAL_CONTENT, headers: response.headers })
  }
  return response
}

const MAX_INPUT_ATTEMPTS = 3
const INPUT_RETRY_BASE_MS = 250

async function attemptOnce<T>(options: Options, { request, receive, rejectTicket }: Transfer<T>): Promise<T> {
  const response = await request({ 'X-9Drive-Input': 's3' })
  if (response.status !== HTTP.OK || response.headers.get('X-9Drive-Input') !== 's3') {
    await response.body?.cancel().catch(() => undefined)
    const thrown = rejectTicket?.(response.status) ?? new Error('Direct input unavailable')
    ;(thrown as { status?: number }).status = response.status
    throw thrown
  }
  const direct = await fromStorage(response, options).catch(() => null)
  options.signal.throwIfAborted()
  if (direct) return await receive(direct)
  throw new Error('Direct input unavailable')
}

const REQUEST_TIMEOUT_STATUS = 408
const TOO_EARLY_STATUS = 425

function ticketStatus(error: unknown): number | undefined {
  if (typeof error !== 'object' || error === null) return undefined
  const status = (error as { status?: unknown }).status
  return typeof status === 'number' ? status : undefined
}

/* WHY: Permanent rejections (auth/lease/not-found, deterministic protocol
 * violations) cannot heal by retrying; only transient statuses, explicitly
 * transient validation failures and provider fetch failures do. */
function isPermanentTicketError(error: unknown): boolean {
  if (typeof error === 'object' && error !== null && (error as { permanent?: unknown }).permanent === true) return true
  const status = ticketStatus(error)
  return status !== undefined && status < HTTP.INTERNAL_SERVER_ERROR &&
    status !== REQUEST_TIMEOUT_STATUS && status !== TOO_EARLY_STATUS &&
    status !== HTTP.CONFLICT && status !== HTTP.TOO_MANY_REQUESTS
}

async function backoffBeforeRetry(attempt: number, signal: AbortSignal): Promise<void> {
  try {
    await delay(INPUT_RETRY_BASE_MS * 2 ** (attempt - 1), undefined, { signal })
  } catch {
    signal.throwIfAborted()
  }
}

/* WHY: Ticket issuance and the provider fetch fail transiently (gateway
 * 502/503, slow decrypts, dropped range reads). A fresh ticket per attempt
 * re-evaluates conditionals instead of burning the leased job on attempt 1. */
export async function fetchInput<T>(options: Options, transfer: Transfer<T>): Promise<T> {
  let lastError: unknown
  for (let attempt = 1; attempt <= MAX_INPUT_ATTEMPTS; attempt++) {
    options.signal.throwIfAborted()
    try {
      return await attemptOnce(options, transfer)
    } catch (error) {
      if (options.signal.aborted || isPermanentTicketError(error)) throw error
      lastError = error
      if (attempt < MAX_INPUT_ATTEMPTS) await backoffBeforeRetry(attempt, options.signal)
    }
  }
  throw lastError
}
