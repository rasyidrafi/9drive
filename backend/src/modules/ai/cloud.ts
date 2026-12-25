import { lookup as dnsLookup } from 'node:dns/promises'
import { isIP } from 'node:net'
import { Agent } from 'undici'
import { z } from 'zod'
import { parseTaxonomyDocument, type TaxonomyDocument } from './taxonomy/types.js'
import {
  hierarchicalClassificationSchema,
  validateAgainstTaxonomy,
  type HierarchicalClassification,
} from './taxonomy/validate-result.js'

// Cloud decision-model adapters for image classification.
//
// Every provider is called with the pinned server taxonomy, and the returned
// labels are validated against that exact taxonomy document before returning.
// Requests are fixed to public HTTPS endpoints (custom endpoints are checked
// and DNS-pinned), redirects are disabled, responses are byte/ time bounded,
// and provider errors never include keys, request bodies, or response bodies.

export type CloudProvider = 'google' | 'cloudflare' | 'liquid' | 'typesafe' | 'nace' | 'custom'

export type CloudModel = {
  provider: string
  modelId: string
  modelName: string
  fields: string[]
  notice?: string
}

const TYPESAFE_IMAGE_NOTICE =
  'Image input is experimental and requires the TypeSafe-Danger-Zone-Images: true header.'

export const cloudModels: CloudModel[] = [
  { provider: 'google', modelId: 'gemini-decision-2', modelName: 'Gemini Decision 2', fields: [] },
  { provider: 'google', modelId: 'gemini-decision-1', modelName: 'Gemini Decision 1', fields: [] },
  { provider: 'cloudflare', modelId: '@cf/cloudflare/clef', modelName: 'Clef', fields: ['accountId'] },
  { provider: 'cloudflare', modelId: '@cf/cloudflare/clef-flash', modelName: 'Clef Flash', fields: ['accountId'] },
  { provider: 'cloudflare', modelId: '@cf/cloudflare/clef-omni', modelName: 'Clef Omni', fields: ['accountId'] },
  { provider: 'liquid', modelId: 'd1.3-ultra', modelName: 'D1.3 Ultra', fields: [] },
  { provider: 'liquid', modelId: 'd1.3', modelName: 'D1.3', fields: [] },
  { provider: 'liquid', modelId: 'd1.2-ultra', modelName: 'D1.2 Ultra', fields: [] },
  { provider: 'liquid', modelId: 'd1.2', modelName: 'D1.2', fields: [] },
  { provider: 'typesafe', modelId: 'jev-1.14.0', modelName: 'Jev 1.14', fields: [], notice: TYPESAFE_IMAGE_NOTICE },
  { provider: 'typesafe', modelId: 'jev-1.16.0', modelName: 'Jev 1.16', fields: [], notice: TYPESAFE_IMAGE_NOTICE },
  { provider: 'nace', modelId: 'drex-max-v2.5', modelName: 'Drex Max v2.5', fields: [] },
  { provider: 'nace', modelId: 'drex-max-v2', modelName: 'Drex Max v2', fields: [] },
  { provider: 'custom', modelId: 'custom', modelName: 'Custom endpoint', fields: ['baseUrl', 'modelId', 'modelName'] },
]

export class CloudClassificationError extends Error {
  constructor(message: string) {
    super(message)
    this.name = 'CloudClassificationError'
  }
}

function fail(message: string): never {
  throw new CloudClassificationError(message)
}

// ---------------------------------------------------------------------------
// SSRF protection
// ---------------------------------------------------------------------------

function parseIpv6(value: string): number[] | null {
  let text = value.toLowerCase()
  if (text.includes('%')) return null
  const v4 = text.match(/(\d+\.\d+\.\d+\.\d+)$/)?.[1]
  if (v4) {
    if (isIP(v4) !== 4) return null
    const octets = v4.split('.').map(Number)
    text = text.slice(0, -v4.length)
      + ((octets[0] << 8) | octets[1]).toString(16)
      + ':'
      + ((octets[2] << 8) | octets[3]).toString(16)
  }
  const halves = text.split('::')
  if (halves.length > 2) return null
  let groups: string[]
  if (halves.length === 2) {
    const left = halves[0] === '' ? [] : halves[0].split(':')
    const right = halves[1] === '' ? [] : halves[1].split(':')
    const missing = 8 - left.length - right.length
    if (missing < 1) return null
    groups = [...left, ...Array<string>(missing).fill('0'), ...right]
  } else {
    groups = text.split(':')
    if (groups.length !== 8) return null
  }
  if (groups.some(group => !/^[0-9a-f]{1,4}$/.test(group))) return null
  return groups.map(group => Number.parseInt(group, 16))
}

function isBlockedIpv4(address: string): boolean {
  const [a, b, c] = address.split('.').map(Number)
  if (![a, b, c].every(Number.isInteger)) return true
  if (a === 0) return true // unspecified / current network
  if (a === 10) return true // private
  if (a === 100 && b >= 64 && b <= 127) return true // carrier-grade NAT
  if (a === 127) return true // loopback
  if (address === '168.63.129.16') return true // Azure platform services
  if (a === 169 && b === 254) return true // link-local + cloud metadata
  if (a === 172 && b >= 16 && b <= 31) return true // private
  if (a === 192 && b === 0 && c === 0) return true // IETF protocol assignments
  if (a === 192 && b === 0 && c === 2) return true // TEST-NET-1
  if (a === 192 && b === 88 && c === 99) return true // 6to4 relay
  if (a === 192 && b === 168) return true // private
  if (a === 198 && (b === 18 || b === 19)) return true // benchmarking
  if (a === 198 && b === 51 && c === 100) return true // TEST-NET-2
  if (a === 203 && b === 0 && c === 113) return true // TEST-NET-3
  if (a >= 224) return true // multicast, reserved, broadcast
  return false
}

function isBlockedIp(address: string): boolean {
  const version = isIP(address)
  if (version === 4) return isBlockedIpv4(address)
  if (version !== 6) return true
  const groups = parseIpv6(address)
  if (!groups) return true
  const [first, second] = groups
  // Only global unicast (2000::/3) is eligible; loopback, mapped, ULA,
  // link-local, multicast and reserved ranges are all outside it.
  if (first < 0x2000 || first > 0x3fff) return true
  if (first === 0x2001 && second === 0x0db8) return true // documentation
  if (first === 0x2001 && second === 0x0000) return true // Teredo
  if (first === 0x2001 && (second & 0xfff0) === 0x0010) return true // ORCHID
  if (first === 0x2002) {
    // 6to4 embeds an IPv4 address in groups 1 and 2.
    const embedded = `${groups[1] >> 8}.${groups[1] & 0xff}.${groups[2] >> 8}.${groups[2] & 0xff}`
    if (isBlockedIpv4(embedded)) return true
  }
  return false
}

function isBlockedHostname(hostname: string): boolean {
  let host = hostname.trim().toLowerCase().replace(/\.$/, '')
  if (host.startsWith('[') && host.endsWith(']')) host = host.slice(1, -1)
  if (!host) return true
  const version = isIP(host)
  if (version !== 0) return isBlockedIp(host)
  if (host === 'localhost' || host.endsWith('.localhost')) return true
  for (const suffix of [
    '.local', '.internal', '.home.arpa', '.lan', '.intranet', '.corp', '.localdomain',
  ]) {
    if (host.endsWith(suffix)) return true
  }
  return false
}

function validateCustomBaseUrl(value: unknown): URL {
  if (typeof value !== 'string' || value.length < 1 || value.length > 2048) {
    fail('Invalid custom base URL.')
  }
  if (/[\u0000-\u0020\u007f]/.test(value)) fail('Invalid custom base URL.')
  let parsed: URL
  try {
    parsed = new URL(value)
  } catch {
    fail('Invalid custom base URL.')
  }
  if (parsed.protocol !== 'https:') fail('Invalid custom base URL.')
  if (!parsed.hostname || parsed.username || parsed.password || parsed.search || parsed.hash) {
    fail('Invalid custom base URL.')
  }
  if (isBlockedHostname(parsed.hostname)) fail('Invalid custom base URL.')
  return parsed
}

function customSystemOneUrl(baseUrl: string): string {
  const parsed = validateCustomBaseUrl(baseUrl)
  let path = parsed.pathname.replace(/\/+$/, '')
  if (path.endsWith('/v1/systemone')) {
    // Already the full endpoint.
  } else if (path.endsWith('/v1')) {
    path += '/systemone'
  } else {
    path += '/v1/systemone'
  }
  return parsed.origin + path
}

type ResolvedAddress = { address: string; family: number }

// Resolve and validate DNS inside the socket's lookup callback, returning the
// vetted address directly so a second lookup (rebinding) cannot occur. Node
// passes `all: true` for TLS connections; return the vetted list in that case.
function safeDnsLookup(
  host: string,
  options: unknown,
  callback: (
    error: Error | null,
    address: string | ResolvedAddress[],
    family?: number,
  ) => void,
) {
  const wantsAll = typeof options === 'object' && options !== null
    && (options as { all?: boolean }).all === true
  void dnsLookup(host, { all: true, verbatim: true }).then(records => {
    if (!Array.isArray(records) || records.length === 0
      || records.some(record => isBlockedIp(record.address))) {
      callback(new Error('Blocked host resolution.'), '', 0)
      return
    }
    if (wantsAll) {
      callback(null, records.map(record => ({ address: record.address, family: record.family })))
      return
    }
    const chosen = records[0]
    callback(null, chosen.address, chosen.family)
  }, () => {
    callback(new Error('Host resolution failed.'), '', 0)
  })
}

const safeDispatcher = new Agent({
  connections: 8,
  connect: {
    timeout: 5000,
    autoSelectFamily: false,
    lookup: safeDnsLookup,
  },
})

// ---------------------------------------------------------------------------
// Configuration
// ---------------------------------------------------------------------------

const providerSchema = z.enum(['google', 'cloudflare', 'liquid', 'typesafe', 'nace', 'custom'])
type Provider = z.infer<typeof providerSchema>

const modelIdPattern = /^[A-Za-z0-9@][A-Za-z0-9@._:/-]{0,159}$/
const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/
const controlChars = /[\u0000-\u001f\u007f]/

function knownModel(provider: Provider, modelId: string): boolean {
  return cloudModels.some(model => model.provider === provider && model.modelId === modelId)
}

export const cloudConfigSchema = z.strictObject({
  provider: providerSchema,
  modelId: z.string().min(1).max(160)
    .refine(value => value === value.trim() && modelIdPattern.test(value), 'Invalid model ID.'),
  modelName: z.string().min(1).max(120)
    .refine(value => value === value.trim() && !controlChars.test(value), 'Invalid model name.')
    .optional(),
  baseUrl: z.string().max(2048)
    .refine(value => {
      try {
        validateCustomBaseUrl(value)
        return true
      } catch {
        return false
      }
    }, 'Invalid base URL.')
    .optional(),
  apiKey: z.string().min(1).max(4096)
    .refine(value => value === value.trim() && !/[\u0000-\u0020\u007f]/.test(value), 'Invalid API key.'),
  accountId: z.string().max(128)
    .refine(value => accountIdPattern.test(value), 'Invalid account ID.')
    .optional(),
}).superRefine((config, ctx) => {
  if (config.provider === 'custom') {
    if (config.baseUrl === undefined) {
      ctx.addIssue({ code: 'custom', path: ['baseUrl'], message: 'A custom endpoint requires a base URL.' })
    }
    if (config.modelName === undefined) {
      ctx.addIssue({ code: 'custom', path: ['modelName'], message: 'A custom endpoint requires a model name.' })
    }
    if (config.accountId !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['accountId'], message: 'accountId is only used by Cloudflare.' })
    }
  } else {
    if (config.baseUrl !== undefined) {
      ctx.addIssue({ code: 'custom', path: ['baseUrl'], message: 'baseUrl is only allowed for custom endpoints.' })
    }
    if (config.accountId !== undefined && config.provider !== 'cloudflare') {
      ctx.addIssue({ code: 'custom', path: ['accountId'], message: 'accountId is only used by Cloudflare.' })
    }
    if (!knownModel(config.provider, config.modelId)) {
      ctx.addIssue({ code: 'custom', path: ['modelId'], message: 'Unsupported model for this provider.' })
    }
  }
  if (config.provider === 'cloudflare') {
    if (config.accountId === undefined) {
      ctx.addIssue({ code: 'custom', path: ['accountId'], message: 'Cloudflare requires an explicit accountId.' })
    }
  }
})

export type CloudConfig = z.infer<typeof cloudConfigSchema>

// ---------------------------------------------------------------------------
// Request / response helpers
// ---------------------------------------------------------------------------

const TIMEOUT_MS = 60_000
const MAX_RESPONSE_BYTES = 1_048_576
const MAX_QUESTION_OPTIONS = 255

const MIME = {
  png: 'image/png',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
} as const
type ImageFormat = keyof typeof MIME

type ImagePayload = {
  format: ImageFormat
  mime: string
  base64: string
  dataUrl: string
  bytes: number
}

function detectImage(image: Buffer): ImagePayload {
  if (!Buffer.isBuffer(image) || image.length === 0) fail('Invalid image.')
  let format: ImageFormat
  if (image.length >= 8
    && image[0] === 0x89 && image[1] === 0x50 && image[2] === 0x4e && image[3] === 0x47
    && image[4] === 0x0d && image[5] === 0x0a && image[6] === 0x1a && image[7] === 0x0a) {
    format = 'png'
  } else if (image.length >= 3 && image[0] === 0xff && image[1] === 0xd8 && image[2] === 0xff) {
    format = 'jpeg'
  } else if (image.length >= 12
    && image.toString('ascii', 0, 4) === 'RIFF'
    && image.toString('ascii', 8, 12) === 'WEBP') {
    format = 'webp'
  } else {
    fail('Unsupported image format.')
  }
  const mime = MIME[format]
  const base64 = image.toString('base64')
  return {
    format,
    mime,
    base64,
    dataUrl: `data:${mime};base64,${base64}`,
    bytes: image.length,
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

async function readBoundedBody(response: Response): Promise<string> {
  if (!response.body) return ''
  const reader = response.body.getReader()
  const chunks: Uint8Array[] = []
  let total = 0
  for (;;) {
    const { value, done } = await reader.read()
    if (done) break
    total += value.byteLength
    if (total > MAX_RESPONSE_BYTES) {
      await reader.cancel().catch(() => {})
      fail('Cloud classification response too large.')
    }
    chunks.push(value)
  }
  return Buffer.concat(chunks, total).toString('utf8')
}

async function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
  maxBodyBytes: number,
): Promise<unknown> {
  let serialized: string
  try {
    serialized = JSON.stringify(body)
  } catch {
    fail('Cloud classification request failed.')
  }
  if (Buffer.byteLength(serialized, 'utf8') > maxBodyBytes) fail('Cloud classification request too large.')

  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), TIMEOUT_MS)
  try {
    const init: RequestInit & { dispatcher: Agent } = {
      method: 'POST',
      headers,
      body: serialized,
      redirect: 'error',
      signal: controller.signal,
      dispatcher: safeDispatcher,
    }
    const response = await globalThis.fetch(url, init)
    if (!response.ok) {
      // Consume nothing and expose only the status; provider bodies may echo request data.
      await response.body?.cancel().catch(() => {})
      fail(`Cloud classification request failed (HTTP ${response.status}).`)
    }
    const text = await readBoundedBody(response)
    if (text.trim() === '') fail('Cloud classification response was invalid.')
    try {
      const parsed: unknown = JSON.parse(text)
      if (!isRecord(parsed)) fail('Cloud classification response was invalid.')
      return parsed
    } catch (error) {
      if (error instanceof CloudClassificationError) throw error
      fail('Cloud classification response was invalid.')
    }
  } catch (error) {
    if (error instanceof CloudClassificationError) throw error
    fail('Cloud classification request failed.')
  } finally {
    clearTimeout(timer)
  }
}

type ChoiceQuestion = {
  type: 'choice'
  instructions: string
  criteria: Record<string, string>
}

const STATE_TEXT = 'Classify the attached image using the taxonomy categories in the questions.'
const IMAGE_ARRAY_STATE_TEXT = 'Classify Image 1 using the taxonomy categories in the questions.'

function buildQuestions(doc: TaxonomyDocument): Record<string, ChoiceQuestion> {
  if (doc.roots.length > MAX_QUESTION_OPTIONS) fail('Invalid taxonomy.')
  const questions: Record<string, ChoiceQuestion> = {}
  if (doc.roots.length > 1) {
    const criteria: Record<string, string> = {}
    for (const root of doc.roots) criteria[root.id] = root.label
    questions.root = {
      type: 'choice',
      instructions: 'Which single top-level category best describes the main subject of the image?',
      criteria,
    }
  }
  for (const root of doc.roots) {
    if (root.terminal === true) continue
    if (root.children.length > MAX_QUESTION_OPTIONS) fail('Invalid taxonomy.')
    if (root.children.length <= 1) continue
    const criteria: Record<string, string> = {}
    for (const child of root.children) criteria[child.id] = child.label
    questions[`child_${root.id}`] = {
      type: 'choice',
      instructions: `Which single subcategory best describes the image under "${root.label}"?`,
      criteria,
    }
  }
  return questions
}

function readChoice(
  answers: Record<string, unknown>,
  questionId: string,
  options: { id: string; label: string }[],
): { id: string; score: number } {
  const raw = answers[questionId]
  if (!isRecord(raw)) fail('Cloud classification response was invalid.')
  if (raw.type !== undefined && raw.type !== 'choice') fail('Cloud classification response was invalid.')
  if (!isRecord(raw.probabilities)) fail('Cloud classification response was invalid.')

  const byId = new Map(options.map(option => [option.id, option]))
  const labelToId = new Map(options.map(option => [option.label, option.id]))
  const scores = new Map<string, number>()
  for (const [key, value] of Object.entries(raw.probabilities)) {
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0 || value > 1) {
      fail('Cloud classification response was invalid.')
    }
    const id = byId.has(key) ? key : labelToId.get(key)
    if (id !== undefined && !scores.has(id)) scores.set(id, value)
  }

  let chosen: string | undefined
  if (typeof raw.choice === 'string') {
    if (byId.has(raw.choice)) chosen = raw.choice
    else if (labelToId.has(raw.choice)) chosen = labelToId.get(raw.choice)
  }
  if (chosen === undefined) {
    let best = -1
    for (const option of options) {
      const score = scores.get(option.id)
      if (score !== undefined && score > best) {
        best = score
        chosen = option.id
      }
    }
  }
  if (chosen === undefined) fail('Cloud classification response was invalid.')
  const score = scores.get(chosen)
  if (score === undefined) fail('Cloud classification response was invalid.')
  return { id: chosen, score }
}

function extractAnswers(payload: unknown, provider: Provider): Record<string, unknown> {
  let data = payload
  if (provider === 'cloudflare' && isRecord(data) && isRecord(data.result)) data = data.result
  if (!isRecord(data) || !isRecord(data.answers)) fail('Cloud classification response was invalid.')
  return data.answers
}

function buildClassification(
  doc: TaxonomyDocument,
  answers: Record<string, unknown>,
): HierarchicalClassification {
  const rootOptions = doc.roots.map(root => ({ id: root.id, label: root.label }))
  let rootId: string
  let rootScore: number
  if (doc.roots.length === 1) {
    rootId = doc.roots[0].id
    rootScore = 1
  } else {
    const answer = readChoice(answers, 'root', rootOptions)
    rootId = answer.id
    rootScore = answer.score
  }
  const root = doc.roots.find(candidate => candidate.id === rootId)
  if (!root) fail('Cloud classification response was invalid.')

  const entry: HierarchicalClassification['labels'][number] = { label: root.label, score: rootScore }
  if (root.terminal !== true && root.children.length > 0) {
    let childId: string
    let childScore: number
    if (root.children.length === 1) {
      childId = root.children[0].id
      childScore = 1
    } else {
      const childAnswer = readChoice(
        answers,
        `child_${root.id}`,
        root.children.map(child => ({ id: child.id, label: child.label })),
      )
      childId = childAnswer.id
      childScore = childAnswer.score
    }
    const child = root.children.find(candidate => candidate.id === childId)
    if (!child) fail('Cloud classification response was invalid.')
    entry.children = [{ label: child.label, score: childScore }]
  }

  const result: HierarchicalClassification = {
    taxonomyVersion: doc.version,
    labels: [entry],
  }
  try {
    hierarchicalClassificationSchema.parse(result)
    validateAgainstTaxonomy(doc, result)
  } catch {
    fail('Cloud classification response was invalid.')
  }
  return result
}

// ---------------------------------------------------------------------------
// Provider adapters
// ---------------------------------------------------------------------------

const CLOUDFLARE_MODELS: Record<string, string> = {
  '@cf/cloudflare/clef': 'clef',
  '@cf/cloudflare/clef-flash': 'clef-flash',
  '@cf/cloudflare/clef-omni': 'clef-omni',
}

type ProviderRequest = {
  url: string
  headers: Record<string, string>
  body: unknown
  maxBodyBytes: number
}

function buildRequest(
  config: CloudConfig,
  image: ImagePayload,
  questions: Record<string, ChoiceQuestion>,
): ProviderRequest {
  const jsonHeaders = { 'content-type': 'application/json', accept: 'application/json' }

  switch (config.provider) {
    case 'google': {
      if (image.bytes > 16 * 1024 * 1024) fail('Cloud classification image too large.')
      return {
        url: 'https://generativelanguage.googleapis.com/v1beta/decisions',
        headers: { ...jsonHeaders, 'x-goog-api-key': config.apiKey },
        body: {
          model: config.modelId,
          input: [
            { type: 'text', text: STATE_TEXT },
            { type: 'image', data: image.base64, mime_type: image.mime },
          ],
          questions,
        },
        maxBodyBytes: 32 * 1024 * 1024,
      }
    }
    case 'cloudflare': {
      if (image.bytes > 4 * 1024 * 1024) fail('Cloud classification image too large.')
      const accountId = config.accountId
      const selector = CLOUDFLARE_MODELS[config.modelId]
      if (!accountId || !selector) fail('Invalid cloud configuration.')
      return {
        url: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${config.modelId}`,
        headers: { ...jsonHeaders, authorization: `Bearer ${config.apiKey}` },
        body: {
          model: selector,
          state: STATE_TEXT,
          questions,
          images: [image.dataUrl],
        },
        maxBodyBytes: 13 * 1024 * 1024,
      }
    }
    case 'liquid': {
      if (image.bytes > 16 * 1024 * 1024) fail('Cloud classification image too large.')
      return {
        url: 'https://api.liquid.ai/decisions/v1/systemone',
        headers: { ...jsonHeaders, authorization: `Bearer ${config.apiKey}` },
        body: {
          model: config.modelId,
          state: IMAGE_ARRAY_STATE_TEXT,
          questions,
          images: [image.dataUrl],
        },
        maxBodyBytes: 4_500_000,
      }
    }
    case 'typesafe': {
      if (image.bytes > 16 * 1024 * 1024) fail('Cloud classification image too large.')
      if (image.format === 'webp') fail('Unsupported image format.')
      const reference = '9drive-classification-image'
      return {
        url: 'https://api.typesafe.ai/v1/systemone',
        headers: {
          ...jsonHeaders,
          authorization: `Bearer ${config.apiKey}`,
          'TypeSafe-Danger-Zone-Images': 'true',
        },
        body: {
          model: config.modelId,
          state: { image: reference },
          assets: {
            [reference]: {
              type: 'image',
              format: image.format === 'png' ? 'png' : 'jpg',
              data_base64: image.base64,
            },
          },
          questions,
        },
        maxBodyBytes: 32 * 1024 * 1024,
      }
    }
    case 'nace': {
      if (image.bytes > 16 * 1024 * 1024) fail('Cloud classification image too large.')
      return {
        url: 'https://console.nace.ai/v1/systemone',
        headers: { ...jsonHeaders, authorization: `Bearer ${config.apiKey}` },
        body: {
          model: config.modelId,
          state: IMAGE_ARRAY_STATE_TEXT,
          questions,
          images: [image.dataUrl],
        },
        maxBodyBytes: 4_194_304,
      }
    }
    case 'custom': {
      if (image.bytes > 16 * 1024 * 1024) fail('Cloud classification image too large.')
      if (!config.baseUrl) fail('Invalid cloud configuration.')
      return {
        url: customSystemOneUrl(config.baseUrl),
        headers: { ...jsonHeaders, authorization: `Bearer ${config.apiKey}` },
        body: {
          model: config.modelId,
          state: IMAGE_ARRAY_STATE_TEXT,
          questions,
          images: [image.dataUrl],
        },
        maxBodyBytes: 32 * 1024 * 1024,
      }
    }
  }
}

/**
 * Classify one image with a cloud decision model using the supplied taxonomy
 * document. The returned result is validated against that exact taxonomy
 * version and is ready to be stored as an image.classification job result.
 */
export async function classifyCloud(
  config: CloudConfig,
  image: Buffer,
  taxonomy: TaxonomyDocument,
): Promise<HierarchicalClassification> {
  const parsedConfig = cloudConfigSchema.safeParse(config)
  if (!parsedConfig.success) fail('Invalid cloud configuration.')
  const docResult = (() => {
    try {
      return parseTaxonomyDocument(taxonomy)
    } catch {
      fail('Invalid taxonomy.')
    }
  })()
  const doc = docResult
  const imagePayload = detectImage(image)
  const questions = buildQuestions(doc)
  if (Object.keys(questions).length === 0) return buildClassification(doc, {})
  const request = buildRequest(parsedConfig.data, imagePayload, questions)
  const payload = await postJson(request.url, request.headers, request.body, request.maxBodyBytes)
  const answers = extractAnswers(payload, parsedConfig.data.provider)
  return buildClassification(doc, answers)
}
