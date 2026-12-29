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
  const etag = 'etag' in value ? value.etag : undefined
  if (etag !== undefined && (typeof etag !== 'string' || !/^"[^"\x00-\x1f\x7f]+"$/.test(etag))) return null
  return { url, etag }
}

async function fromStorage(ticket: Response, { range, signal, timeoutMs }: Options) {
  const parsed = parseTicket(await ticket.json())
  if (!parsed) return null
  const { url, etag } = parsed
  const headers = new Headers({ 'Accept-Encoding': 'identity' })
  if (range !== undefined) headers.set('Range', range)
  if (typeof etag === 'string') headers.set('If-Match', etag)
  // WHY: Never use the authenticated worker transport for provider requests.
  const response = await fetch(url, { headers, redirect: 'error', credentials: 'omit', decompress: false,
    signal: AbortSignal.any([signal, AbortSignal.timeout(timeoutMs)]) })
  if (response.ok && etag !== undefined && response.headers.get('etag') !== etag) {
    await response.body?.cancel().catch(() => undefined)
    return null
  }
  return normalizeRange(response, range)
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
