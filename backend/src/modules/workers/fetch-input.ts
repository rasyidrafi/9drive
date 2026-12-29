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

export async function fetchInput<T>(options: Options, { request, receive, rejectTicket }: Transfer<T>): Promise<T> {
  const response = await request({ 'X-9Drive-Input': 's3' })
  if (response.status !== HTTP.OK || response.headers.get('X-9Drive-Input') !== 's3') {
    await response.body?.cancel().catch(() => undefined)
    throw rejectTicket?.(response.status) ?? new Error('Direct input unavailable')
  }
  const direct = await fromStorage(response, options).catch(() => null)
  options.signal.throwIfAborted()
  if (direct) return await receive(direct)
  throw new Error('Direct input unavailable')
}
