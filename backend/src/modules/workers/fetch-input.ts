import { HTTP } from '../../utils/http-status.js'

type Options = { signal: AbortSignal; timeoutMs: number; range?: string }
type Transfer<T> = { request: (headers: Record<string, string>) => Promise<Response>; receive: (response: Response) => Promise<T> }

function storageUrl(raw: string) {
  const url = URL.parse(raw)
  if (url?.protocol !== 'https:' || url.username || url.password || !url.searchParams.has('X-Amz-Signature')) return null
  return url
}

function parseTicket(value: unknown) {
  if (typeof value !== 'object' || value === null || !('url' in value) || typeof value.url !== 'string') return null
  const url = storageUrl(value.url)
  if (!url) return null
  return { url, etag: 'etag' in value ? value.etag : undefined }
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
  /* WHY: Filen reports 200 for bounded ranges. The consumer still verifies the exact
   * Content-Range, encoding, total, and byte count; never normalize the API relay. */
  if (range !== undefined && response.status === HTTP.OK && response.headers.has('content-range')) {
    return new Response(response.body, { status: HTTP.PARTIAL_CONTENT, headers: response.headers })
  }
  return response
}

export async function fetchInput<T>(options: Options, { request, receive }: Transfer<T>): Promise<T> {
  const response = await request({ 'X-9Drive-Input': 's3' })
  if (response.status !== HTTP.OK || response.headers.get('X-9Drive-Input') !== 's3') return await receive(response)
  try {
    const direct = await fromStorage(response, options)
    if (direct) return await receive(direct)
  } catch {
    options.signal.throwIfAborted()
  }
  return await receive(await request({}))
}
