import { z } from 'zod'
import { fail, MAX_CUSTOM_BASE_URL_CHARS, validateCustomBaseUrl } from './cloud-endpoint.js'
import { parseTaxonomyDocument, type TaxonomyDocument } from './taxonomy/types.js'

/* WHY: Clients may select only allowlisted providers, models and fields; provider
 * credentials stay server-side and the request schema rejects unsafe custom URLs. */

const PROVIDER_NAMES = ['google', 'cloudflare', 'liquid', 'typesafe', 'nace', 'custom'] as const

export type CloudProvider = (typeof PROVIDER_NAMES)[number]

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
  {
    provider: 'cloudflare',
    modelId: '@cf/cloudflare/clef',
    modelName: 'Clef',
    fields: ['accountId'],
  },
  {
    provider: 'cloudflare',
    modelId: '@cf/cloudflare/clef-flash',
    modelName: 'Clef Flash',
    fields: ['accountId'],
  },
  {
    provider: 'cloudflare',
    modelId: '@cf/cloudflare/clef-omni',
    modelName: 'Clef Omni',
    fields: ['accountId'],
  },
  { provider: 'liquid', modelId: 'd1.3-ultra', modelName: 'D1.3 Ultra', fields: [] },
  { provider: 'liquid', modelId: 'd1.3', modelName: 'D1.3', fields: [] },
  { provider: 'liquid', modelId: 'd1.2-ultra', modelName: 'D1.2 Ultra', fields: [] },
  { provider: 'liquid', modelId: 'd1.2', modelName: 'D1.2', fields: [] },
  {
    provider: 'typesafe',
    modelId: 'jev-1.14.0',
    modelName: 'Jev 1.14',
    fields: [],
    notice: TYPESAFE_IMAGE_NOTICE,
  },
  {
    provider: 'typesafe',
    modelId: 'jev-1.16.0',
    modelName: 'Jev 1.16',
    fields: [],
    notice: TYPESAFE_IMAGE_NOTICE,
  },
  { provider: 'nace', modelId: 'drex-max-v2.5', modelName: 'Drex Max v2.5', fields: [] },
  { provider: 'nace', modelId: 'drex-max-v2', modelName: 'Drex Max v2', fields: [] },
  {
    provider: 'custom',
    modelId: 'custom',
    modelName: 'Custom endpoint',
    fields: ['baseUrl', 'modelId', 'modelName'],
  },
]

const providerSchema = z.enum(PROVIDER_NAMES)
const modelIdPattern = /^[A-Za-z0-9@][A-Za-z0-9@._:/-]{0,159}$/
const accountIdPattern = /^[A-Za-z0-9_-]{1,128}$/
const controlChars = /[\u0000-\u001f\u007f]/
const apiKeyChars = /[\u0000-\u0020\u007f]/
const MAX_MODEL_ID_CHARS = 160
const MAX_MODEL_NAME_CHARS = 120
const MAX_API_KEY_CHARS = 4096
const MAX_ACCOUNT_ID_CHARS = 128

function knownModel(provider: CloudProvider, modelId: string): boolean {
  return cloudModels.some((model) => model.provider === provider && model.modelId === modelId)
}

const cloudConfigObject = z.strictObject({
  provider: providerSchema,
  modelId: z
    .string()
    .min(1)
    .max(MAX_MODEL_ID_CHARS)
    .refine((value) => value === value.trim() && modelIdPattern.test(value), 'Invalid model ID.'),
  modelName: z
    .string()
    .min(1)
    .max(MAX_MODEL_NAME_CHARS)
    .refine((value) => value === value.trim() && !controlChars.test(value), 'Invalid model name.')
    .optional(),
  baseUrl: z
    .string()
    .max(MAX_CUSTOM_BASE_URL_CHARS)
    .refine((value) => {
      try {
        validateCustomBaseUrl(value)
        return true
      } catch {
        return false
      }
    }, 'Invalid base URL.')
    .optional(),
  apiKey: z
    .string()
    .min(1)
    .max(MAX_API_KEY_CHARS)
    .refine((value) => value === value.trim() && !apiKeyChars.test(value), 'Invalid API key.'),
  accountId: z
    .string()
    .max(MAX_ACCOUNT_ID_CHARS)
    .refine((value) => accountIdPattern.test(value), 'Invalid account ID.')
    .optional(),
})

type CloudConfigFields = z.infer<typeof cloudConfigObject>
type ConfigIssuePath = 'baseUrl' | 'modelName' | 'modelId' | 'accountId'
type ConfigIssue = { path: [ConfigIssuePath]; message: string }

function customConfigIssues(config: CloudConfigFields): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  if (config.baseUrl === undefined) {
    issues.push({ path: ['baseUrl'], message: 'A custom endpoint requires a base URL.' })
  }
  if (config.modelName === undefined) {
    issues.push({ path: ['modelName'], message: 'A custom endpoint requires a model name.' })
  }
  if (config.accountId !== undefined) {
    issues.push({ path: ['accountId'], message: 'accountId is only used by Cloudflare.' })
  }
  return issues
}

function standardConfigIssues(config: CloudConfigFields): ConfigIssue[] {
  const issues: ConfigIssue[] = []
  if (config.baseUrl !== undefined) {
    issues.push({ path: ['baseUrl'], message: 'baseUrl is only allowed for custom endpoints.' })
  }
  if (config.accountId !== undefined && config.provider !== 'cloudflare') {
    issues.push({ path: ['accountId'], message: 'accountId is only used by Cloudflare.' })
  }
  if (!knownModel(config.provider, config.modelId)) {
    issues.push({ path: ['modelId'], message: 'Unsupported model for this provider.' })
  }
  return issues
}

function configIssues(config: CloudConfigFields): ConfigIssue[] {
  const issues =
    config.provider === 'custom' ? customConfigIssues(config) : standardConfigIssues(config)
  if (config.provider === 'cloudflare' && config.accountId === undefined) {
    issues.push({ path: ['accountId'], message: 'Cloudflare requires an explicit accountId.' })
  }
  return issues
}

export const cloudConfigSchema = cloudConfigObject.superRefine((config, ctx) => {
  for (const issue of configIssues(config)) {
    ctx.addIssue({ code: 'custom', path: issue.path, message: issue.message })
  }
})

export type CloudConfig = z.infer<typeof cloudConfigSchema>

export type ChoiceQuestion = {
  type: 'choice'
  instructions: string
  criteria: Record<string, string>
}

const MAX_QUESTION_OPTIONS = 255

function criteriaFor(nodes: Array<{ id: string; label: string }>): Record<string, string> {
  const entries: [string, string][] = nodes.map((node) => [node.id, node.label])
  return Object.fromEntries(entries)
}

export function parseTaxonomy(value: unknown): TaxonomyDocument {
  try {
    return parseTaxonomyDocument(value)
  } catch {
    fail('Invalid taxonomy.')
  }
}

export function buildQuestions(doc: TaxonomyDocument): Record<string, ChoiceQuestion> {
  if (doc.roots.length > MAX_QUESTION_OPTIONS) fail('Invalid taxonomy.')
  const questions: Record<string, ChoiceQuestion> = {}
  if (doc.roots.length > 1) {
    questions.root = {
      type: 'choice',
      instructions: 'Which single top-level category best describes the main subject of the image?',
      criteria: criteriaFor(doc.roots),
    }
  }
  for (const root of doc.roots) {
    if (root.terminal === true) continue
    if (root.children.length > MAX_QUESTION_OPTIONS) fail('Invalid taxonomy.')
    if (root.children.length <= 1) continue
    questions[`child_${root.id}`] = {
      type: 'choice',
      instructions: `Which single subcategory best describes the image under "${root.label}"?`,
      criteria: criteriaFor(root.children),
    }
  }
  return questions
}
