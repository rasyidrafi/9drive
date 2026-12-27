import type { Agent } from 'undici'
import { CloudClassificationError, fail, isRecord, safeDispatcher } from './cloud-endpoint.js'

/* WHY: Responses are byte and time bounded, and provider error bodies are discarded
 * so echoed credentials or request payloads never reach callers. */

const TIMEOUT_MS = 60_000
const MAX_RESPONSE_BYTES = 1_048_576
export const INVALID_RESPONSE = 'Cloud classification response was invalid.'
const PNG_SIGNATURE = '89504e470d0a1a0a'
const JPEG_SIGNATURE = 'ffd8ff'
const RIFF_MAGIC = 0x52494646
const WEBP_MAGIC = 0x57454250
const WEBP_OFFSET = 8
const WEBP_HEADER_BYTES = 12

export type ImageFormat = 'png' | 'jpeg' | 'webp'

export type ImagePayload = {
  format: ImageFormat
  mime: string
  base64: string
  dataUrl: string
  bytes: number
}

function matchesSignature(image: Buffer, signature: string): boolean {
  const bytes = signature.length / 2
  return image.length >= bytes && image.subarray(0, bytes).toString('hex') === signature
}

function isWebp(image: Buffer): boolean {
  return (
    image.length >= WEBP_HEADER_BYTES &&
    image.readUInt32BE(0) === RIFF_MAGIC &&
    image.readUInt32BE(WEBP_OFFSET) === WEBP_MAGIC
  )
}

function detectFormat(image: Buffer): ImageFormat {
  if (matchesSignature(image, PNG_SIGNATURE)) return 'png'
  if (matchesSignature(image, JPEG_SIGNATURE)) return 'jpeg'
  if (isWebp(image)) return 'webp'
  fail('Unsupported image format.')
}

function mimeFor(format: ImageFormat): string {
  if (format === 'png') return 'image/png'
  if (format === 'jpeg') return 'image/jpeg'
  return 'image/webp'
}

export function detectImage(image: Buffer): ImagePayload {
  if (!Buffer.isBuffer(image) || image.length === 0) fail('Invalid image.')
  const format = detectFormat(image)
  const mime = mimeFor(format)
  const base64 = image.toString('base64')
  return {
    format,
    mime,
    base64,
    dataUrl: `data:${mime};base64,${base64}`,
    bytes: image.length,
  }
}

async function readBoundedBody(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const result = await reader.read()
    if (result.done) break
    const value: unknown = result.value
    if (!(value instanceof Uint8Array)) {
      await reader.cancel().catch(() => undefined)
      fail('Invalid cloud classification response.')
    }
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => undefined)
      fail('Cloud classification response too large.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

function serializeBody(body: unknown, maxBodyBytes: number): string {
  let serialized: string
  try {
    serialized = JSON.stringify(body)
  } catch {
    fail('Cloud classification request failed.')
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxBodyBytes) {
    fail('Cloud classification request too large.')
  }
  return serialized
}

type FetchJsonOptions = {
  url: string
  headers: Record<string, string>
  serialized: string
  signal: AbortSignal
}

async function fetchJsonResponse(options: FetchJsonOptions): Promise<Response> {
  const init: RequestInit & { dispatcher: Agent } = {
    method: 'POST',
    headers: options.headers,
    body: options.serialized,
    redirect: 'error',
    signal: options.signal,
    dispatcher: safeDispatcher,
  }
  const response = await globalThis.fetch(options.url, init)
  if (!response.ok) {
    // WHY: Consume nothing and expose only the status; provider bodies may echo request data.
    await response.body?.cancel().catch(() => undefined)
    fail(`Cloud classification request failed (HTTP ${response.status}).`)
  }
  return response
}

function parseResponseJson(text: string): unknown {
  if (text.trim() === '') fail(INVALID_RESPONSE)
  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch {
    fail(INVALID_RESPONSE)
  }
  if (!isRecord(parsed)) fail(INVALID_RESPONSE)
  return parsed
}

export type JsonPostRequest = {
  url: string
  headers: Record<string, string>
  body: unknown
  maxBodyBytes: number
}

export async function postJson(request: JsonPostRequest, signal?: AbortSignal): Promise<unknown> {
  const serialized = serializeBody(request.body, request.maxBodyBytes)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    signal?.throwIfAborted()
    const response = await fetchJsonResponse({
      url: request.url,
      headers: request.headers,
      serialized,
      signal: signal ? AbortSignal.any([controller.signal, signal]) : controller.signal,
    })
    const text = await readBoundedBody(response)
    return parseResponseJson(text)
  } catch (error) {
    if (error instanceof CloudClassificationError) throw error
    fail('Cloud classification request failed.')
  } finally {
    clearTimeout(timer)
  }
}

export type ChoiceOption = { id: string; label: string }
type ChoiceSelection = { id: string; score: number }
type ChoiceSelectionInput = {
  answers: Record<string, unknown>
  questionId: string
  options: ChoiceOption[]
}
type ChoiceIndex = { ids: Set<string>; labels: Map<string, string> }

function choiceIndex(options: ChoiceOption[]): ChoiceIndex {
  return {
    ids: new Set(options.map((option) => option.id)),
    labels: new Map(options.map((option) => [option.label, option.id])),
  }
}

function resolveOption(index: ChoiceIndex, value: string): string | undefined {
  if (index.ids.has(value)) return value
  return index.labels.get(value)
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 && value <= 1
}

function readScores(
  probabilities: Record<string, unknown>,
  index: ChoiceIndex,
): Map<string, number> {
  const scores = new Map<string, number>()
  for (const [key, value] of Object.entries(probabilities)) {
    if (!isProbability(value)) fail(INVALID_RESPONSE)
    const id = resolveOption(index, key)
    if (id !== undefined && !scores.has(id)) scores.set(id, value)
  }
  return scores
}

function bestScoredOption(
  options: ChoiceOption[],
  scores: Map<string, number>,
): string | undefined {
  let best: string | undefined
  let bestScore = -1
  for (const option of options) {
    const score = scores.get(option.id)
    if (score !== undefined && score > bestScore) {
      best = option.id
      bestScore = score
    }
  }
  return best
}

function readChoice(input: ChoiceSelectionInput): ChoiceSelection {
  const raw = new Map(Object.entries(input.answers)).get(input.questionId)
  if (!isRecord(raw)) fail(INVALID_RESPONSE)
  if (raw.type !== undefined && raw.type !== 'choice') fail(INVALID_RESPONSE)
  const probabilities = raw.probabilities
  if (!isRecord(probabilities)) fail(INVALID_RESPONSE)

  const index = choiceIndex(input.options)
  const scores = readScores(probabilities, index)
  const explicit = typeof raw.choice === 'string' ? resolveOption(index, raw.choice) : undefined
  const chosen = explicit ?? bestScoredOption(input.options, scores)
  if (chosen === undefined) fail(INVALID_RESPONSE)
  const score = scores.get(chosen)
  if (score === undefined) fail(INVALID_RESPONSE)
  return { id: chosen, score }
}

export function selectChoice(input: ChoiceSelectionInput): ChoiceSelection {
  return input.options.length === 1 ? { id: input.options[0].id, score: 1 } : readChoice(input)
}
