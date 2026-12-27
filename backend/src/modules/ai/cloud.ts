import { CloudClassificationError, customSystemOneUrl, fail, isRecord } from './cloud-endpoint.js'
import {
  buildQuestions,
  type ChoiceQuestion,
  type CloudConfig,
  type CloudModel,
  type CloudProvider,
  cloudConfigSchema,
  cloudModels,
  parseTaxonomy,
} from './cloud-protocol.js'
import {
  type ChoiceOption,
  detectImage,
  type ImagePayload,
  INVALID_RESPONSE,
  type JsonPostRequest,
  postJson,
  selectChoice,
} from './cloud-transport.js'
import type { TaxonomyDocument, TaxonomyRoot } from './taxonomy/types.js'
import {
  type HierarchicalClassification,
  hierarchicalClassificationSchema,
  validateAgainstTaxonomy,
} from './taxonomy/validate-result.js'

export {
  CloudClassificationError,
  type CloudConfig,
  type CloudModel,
  type CloudProvider,
  cloudConfigSchema,
  cloudModels,
}

/* WHY: Every provider receives the pinned server taxonomy, and returned labels are
 * validated against that exact taxonomy before being returned as an
 * image.classification result. Requests use fixed public HTTPS endpoints, redirects
 * are disabled, and provider errors never include keys, bodies or response data. */

const MAX_IMAGE_BYTES = 16_777_216
const MAX_CLOUDFLARE_IMAGE_BYTES = 4_194_304
const MAX_JSON_BODY_BYTES = 33_554_432
const MAX_CLOUDFLARE_BODY_BYTES = 13_631_488
const MAX_LIQUID_BODY_BYTES = 4_500_000
const MAX_NACE_BODY_BYTES = 4_194_304
const STATE_TEXT = 'Classify the attached image using the taxonomy categories in the questions.'
const IMAGE_ARRAY_STATE_TEXT = 'Classify Image 1 using the taxonomy categories in the questions.'
const TYPESAFE_IMAGE_REFERENCE = '9drive-classification-image'
const JSON_HEADERS = { 'content-type': 'application/json', accept: 'application/json' }

const CLOUDFLARE_MODELS = new Map<string, string>([
  ['@cf/cloudflare/clef', 'clef'],
  ['@cf/cloudflare/clef-flash', 'clef-flash'],
  ['@cf/cloudflare/clef-omni', 'clef-omni'],
])

type ProviderInput = {
  config: CloudConfig
  image: ImagePayload
  questions: Record<string, ChoiceQuestion>
}

type ImageArrayRequest = ProviderInput & { url: string; maxBodyBytes: number }

function assertImageFits(image: ImagePayload, maxBytes: number): void {
  if (image.bytes > maxBytes) fail('Cloud classification image too large.')
}

function imageArrayRequest(request: ImageArrayRequest): JsonPostRequest {
  return {
    url: request.url,
    headers: { ...JSON_HEADERS, authorization: `Bearer ${request.config.apiKey}` },
    body: {
      model: request.config.modelId,
      state: IMAGE_ARRAY_STATE_TEXT,
      questions: request.questions,
      images: [request.image.dataUrl],
    },
    maxBodyBytes: request.maxBodyBytes,
  }
}

function googleRequest(input: ProviderInput): JsonPostRequest {
  const { config, image, questions } = input
  assertImageFits(image, MAX_IMAGE_BYTES)
  return {
    url: 'https://generativelanguage.googleapis.com/v1beta/decisions',
    headers: { ...JSON_HEADERS, 'x-goog-api-key': config.apiKey },
    body: {
      model: config.modelId,
      input: [
        { type: 'text', text: STATE_TEXT },
        { type: 'image', data: image.base64, mime_type: image.mime },
      ],
      questions,
    },
    maxBodyBytes: MAX_JSON_BODY_BYTES,
  }
}

function cloudflareRequest(input: ProviderInput): JsonPostRequest {
  const { config, image, questions } = input
  assertImageFits(image, MAX_CLOUDFLARE_IMAGE_BYTES)
  const accountId = config.accountId
  const selector = CLOUDFLARE_MODELS.get(config.modelId)
  if (accountId === undefined || accountId === '' || selector === undefined) {
    fail('Invalid cloud configuration.')
  }
  return {
    url: `https://api.cloudflare.com/client/v4/accounts/${encodeURIComponent(accountId)}/ai/run/${config.modelId}`,
    headers: { ...JSON_HEADERS, authorization: `Bearer ${config.apiKey}` },
    body: { model: selector, state: STATE_TEXT, questions, images: [image.dataUrl] },
    maxBodyBytes: MAX_CLOUDFLARE_BODY_BYTES,
  }
}

function liquidRequest(input: ProviderInput): JsonPostRequest {
  assertImageFits(input.image, MAX_IMAGE_BYTES)
  return imageArrayRequest({
    ...input,
    url: 'https://api.liquid.ai/decisions/v1/systemone',
    maxBodyBytes: MAX_LIQUID_BODY_BYTES,
  })
}

function typesafeRequest(input: ProviderInput): JsonPostRequest {
  const { config, image, questions } = input
  assertImageFits(image, MAX_IMAGE_BYTES)
  if (image.format === 'webp') fail('Unsupported image format.')
  return {
    url: 'https://api.typesafe.ai/v1/systemone',
    headers: {
      ...JSON_HEADERS,
      authorization: `Bearer ${config.apiKey}`,
      'TypeSafe-Danger-Zone-Images': 'true',
    },
    body: {
      model: config.modelId,
      state: { image: TYPESAFE_IMAGE_REFERENCE },
      assets: {
        [TYPESAFE_IMAGE_REFERENCE]: {
          type: 'image',
          format: image.format === 'png' ? 'png' : 'jpg',
          data_base64: image.base64,
        },
      },
      questions,
    },
    maxBodyBytes: MAX_JSON_BODY_BYTES,
  }
}

function naceRequest(input: ProviderInput): JsonPostRequest {
  assertImageFits(input.image, MAX_IMAGE_BYTES)
  return imageArrayRequest({
    ...input,
    url: 'https://console.nace.ai/v1/systemone',
    maxBodyBytes: MAX_NACE_BODY_BYTES,
  })
}

function customRequest(input: ProviderInput): JsonPostRequest {
  const { baseUrl } = input.config
  assertImageFits(input.image, MAX_IMAGE_BYTES)
  if (baseUrl === undefined || baseUrl === '') fail('Invalid cloud configuration.')
  return imageArrayRequest({
    ...input,
    url: customSystemOneUrl(baseUrl),
    maxBodyBytes: MAX_JSON_BODY_BYTES,
  })
}

function buildRequest(input: ProviderInput): JsonPostRequest {
  switch (input.config.provider) {
    case 'google':
      return googleRequest(input)
    case 'cloudflare':
      return cloudflareRequest(input)
    case 'liquid':
      return liquidRequest(input)
    case 'typesafe':
      return typesafeRequest(input)
    case 'nace':
      return naceRequest(input)
    case 'custom':
      return customRequest(input)
  }
}

function optionsFor(nodes: Array<{ id: string; label: string }>): ChoiceOption[] {
  return nodes.map((node) => ({ id: node.id, label: node.label }))
}

function chooseRoot(
  doc: TaxonomyDocument,
  answers: Record<string, unknown>,
): { root: TaxonomyRoot; score: number } {
  const options = optionsFor(doc.roots)
  const selection = selectChoice({ answers, questionId: 'root', options })
  const root = doc.roots.find((candidate) => candidate.id === selection.id)
  if (root === undefined) fail(INVALID_RESPONSE)
  return { root, score: selection.score }
}

function chooseChild(
  root: TaxonomyRoot,
  answers: Record<string, unknown>,
): { label: string; score: number } | undefined {
  if (root.terminal === true || root.children.length === 0) return undefined
  const options = optionsFor(root.children)
  const selection = selectChoice({ answers, questionId: `child_${root.id}`, options })
  const child = root.children.find((candidate) => candidate.id === selection.id)
  if (child === undefined) fail(INVALID_RESPONSE)
  return { label: child.label, score: selection.score }
}

function validateClassification(doc: TaxonomyDocument, result: HierarchicalClassification): void {
  try {
    hierarchicalClassificationSchema.parse(result)
    validateAgainstTaxonomy(doc, result)
  } catch {
    fail(INVALID_RESPONSE)
  }
}

function buildClassification(
  doc: TaxonomyDocument,
  answers: Record<string, unknown>,
): HierarchicalClassification {
  const { root, score } = chooseRoot(doc, answers)
  const entry: HierarchicalClassification['labels'][number] = { label: root.label, score }
  const child = chooseChild(root, answers)
  if (child !== undefined) entry.children = [child]
  const result: HierarchicalClassification = {
    taxonomyVersion: doc.version,
    labels: [entry],
  }
  validateClassification(doc, result)
  return result
}

function extractAnswers(payload: unknown, provider: CloudProvider): Record<string, unknown> {
  let data = payload
  if (provider === 'cloudflare' && isRecord(data) && isRecord(data.result)) data = data.result
  if (!isRecord(data) || !isRecord(data.answers)) fail(INVALID_RESPONSE)
  return data.answers
}

/* WHY: The returned result is validated against the supplied taxonomy document
 * before it can be stored as an image.classification job result. */
export async function classifyCloud(
  config: CloudConfig,
  { image, taxonomy, signal }: { image: Buffer; taxonomy: TaxonomyDocument; signal?: AbortSignal },
): Promise<HierarchicalClassification> {
  const parsedConfig = cloudConfigSchema.safeParse(config)
  if (!parsedConfig.success) fail('Invalid cloud configuration.')
  const doc = parseTaxonomy(taxonomy)
  const imagePayload = detectImage(image)
  const questions = buildQuestions(doc)
  if (Object.keys(questions).length === 0) return buildClassification(doc, {})
  const request = buildRequest({ config: parsedConfig.data, image: imagePayload, questions })
  const payload = await postJson(request, signal)
  const answers = extractAnswers(payload, parsedConfig.data.provider)
  return buildClassification(doc, answers)
}
