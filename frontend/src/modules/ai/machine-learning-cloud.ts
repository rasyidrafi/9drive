export type BuiltinWorker = {
  task: string
  modelId: string
  modelRevision: string
  modelName: string
  enabled: boolean
  online: boolean
  workerId: string
}

export type CloudModel = {
  provider: string
  modelId: string
  modelName: string
  fields: string[]
  notice?: string
}

export type CloudConfig = {
  provider: string
  modelId: string
  modelName?: string
  baseUrl?: string
  accountId?: string
  cron: string
  lastRun?: string | null
  error?: string | null
}

export type Builtins = {
  local: BuiltinWorker[]
  cloudModels: CloudModel[]
  cloud: CloudConfig | null
}

export type CloudConfigInput = {
  provider: string
  modelId: string
  apiKey: string
  accountId?: string
  modelName?: string
  baseUrl?: string
  cron: string
}

export const cloudCronPresets = [
  { value: '0 2 * * *', label: 'Daily at 02:00' },
  { value: '0 * * * *', label: 'Every hour' },
  { value: '0 */6 * * *', label: 'Every 6 hours' },
  { value: '0 2 * * 0', label: 'Sundays at 02:00' },
] as const

export const defaultCloudCron = '0 2 * * *'

const cloudProviderAliases = new Map(Object.entries({
  google: 'google', googlegemini: 'google', gemini: 'google', decisionsapi: 'google',
  cloudflare: 'cloudflare', cloudflareworkersai: 'cloudflare', workersai: 'cloudflare',
  liquid: 'liquid', liquidai: 'liquid',
  typesafe: 'typesafe', typesafeai: 'typesafe',
  nace: 'nace',
  custom: 'custom', customendpoint: 'custom',
}))

function normalizedProvider(provider: string) {
  return provider.trim().toLowerCase().replace(/[^a-z0-9]/g, '')
}

export function cloudProviderKey(provider: string): string {
  const normalized = normalizedProvider(provider)
  return cloudProviderAliases.get(normalized) ?? normalized
}

export function cloudProviderLabel(provider: string): string {
  switch (cloudProviderKey(provider)) {
    case 'google': return 'Google'
    case 'cloudflare': return 'Cloudflare'
    case 'liquid': return 'Liquid'
    case 'typesafe': return 'TypeSafe'
    case 'nace': return 'Nace'
    case 'custom': return 'Custom'
    default: return provider.trim() || 'Provider'
  }
}

const cloudProviderDescriptions: Record<string, string> = {
  google: 'Decisions API · Image blocks with MIME type and base64 data.',
  cloudflare: 'Workers AI · Enter your Cloudflare account ID and an API token with Workers AI access.',
  liquid: 'System One · Image data URLs in images[].',
  typesafe: 'System One · The adapter includes the experimental image header automatically.',
  nace: 'System One · Nace retired Drex Max v1.1 and now serves those requests with v2.',
  custom: 'System One · POST /v1/systemone with Bearer auth, state, questions and images[] as data URLs.',
}

export function cloudProviderDescription(provider: string): string {
  return cloudProviderDescriptions[cloudProviderKey(provider)] ?? 'Scheduled classification in the cloud.'
}

export function isRetiredCloudModel(model: Pick<CloudModel, 'modelName' | 'notice'> | null | undefined): boolean {
  return Boolean(model && (/retired/i.test(model.modelName) || /retired/i.test(model.notice ?? '')))
}

export function cloudModelNotice(model: CloudModel): string | undefined {
  if (Boolean(model.notice)) return model.notice
  if (/retired/i.test(model.modelName)) return 'This model is retired. Select a current model to continue.'
  return undefined
}

export function cloudModelKey(model: Pick<CloudModel, 'provider' | 'modelId'>): string {
  return `${cloudProviderKey(model.provider)}:${model.modelId}`
}

export function findCloudModel(models: readonly CloudModel[], { provider, modelId }: Pick<CloudModel, 'provider' | 'modelId'>): CloudModel | undefined {
  return models.find(model => model.provider === provider && model.modelId === modelId)
    ?? models.find(model => cloudProviderKey(model.provider) === cloudProviderKey(provider) && model.modelId === modelId)
}

// WHY: The provider's required inputs still apply if omitted by the catalogue.
export function cloudModelFields(model: Pick<CloudModel, 'provider' | 'fields'> | null | undefined): string[] {
  if (!model) return []
  const fields = Array.isArray(model.fields) ? [...new Set(model.fields.filter((field): field is string => typeof field === 'string' && field !== ''))] : []
  const key = cloudProviderKey(model.provider)
  if (key === 'cloudflare' && !fields.includes('accountId')) fields.push('accountId')
  if (key === 'custom') {
    for (const field of ['baseUrl', 'modelId', 'modelName']) if (!fields.includes(field)) fields.push(field)
  }
  return fields
}

export function cloudFieldKey(field: string, provider: string): string {
  return cloudProviderKey(provider) === 'cloudflare' && field === 'accountId' ? 'Cloudflare Account ID' : field
}

export function cloudFieldLabel(field: string, provider: string): string {
  if (field === 'accountId') return cloudProviderKey(provider) === 'cloudflare' ? 'Cloudflare Account ID' : 'Account ID'
  switch (field) {
    case 'baseUrl': return 'Base URL'
    case 'modelId': return 'Model ID'
    case 'modelName': return 'Model name'
    default: return field.replace(/([a-z0-9])([A-Z])/g, '$1 $2').replace(/^./, char => char.toUpperCase())
  }
}

export function cloudCredentialLabel(provider: string): string {
  return cloudProviderKey(provider) === 'cloudflare' ? 'API token' : 'API key'
}

export type CloudDraftValues = {
  apiKey: string
  cron: string
  fields: Record<string, string>
}

const cloudModelIdPattern = /^[A-Za-z0-9@][A-Za-z0-9@._:/-]{0,159}$/
const cloudAccountIdPattern = /^[A-Za-z0-9_-]{1,128}$/
const cloudControlChars = /[\u0000-\u001f\u007f]/
const cloudCredentialChars = /[\u0000-\u0020\u007f]/
const maxCredentialLength = 4096
const maxModelNameLength = 120

function validCloudBaseUrl(value: string): boolean {
  let url: URL
  try { url = new URL(value) } catch { return false }
  if (url.protocol !== 'https:' || !url.hostname || url.username || url.password || url.search || url.hash) return false
  return !isLocalCloudHost(url.hostname.toLowerCase().replace(/^\.+|\.+$/g, ''))
}

function isLocalCloudHost(host: string): boolean {
  return host === 'localhost' || host.endsWith('.localhost') || host === '::1' || host === '[::1]'
    || /^(?:127\.|10\.|192\.168\.|169\.254\.|172\.(?:1[6-9]|2\d|3[01])\.)/.test(host)
}

function cloudFieldError(field: string, value: string): string | undefined {
  if (field === 'baseUrl' && !validCloudBaseUrl(value)) return 'Enter a public HTTPS Base URL without credentials, query, or fragment.'
  if (field === 'accountId' && !cloudAccountIdPattern.test(value)) return 'Account ID can use letters, numbers, underscores, and hyphens.'
  if (field === 'modelName' && (value.length > maxModelNameLength || cloudControlChars.test(value))) return 'Model name is invalid.'
  return undefined
}

function readCloudFields(model: CloudModel, fields: Record<string, string | undefined>): Map<string, string> | string {
  const draftFields = new Map(Object.entries(fields))
  const inputs = new Map<string, string>()
  for (const field of cloudModelFields(model)) {
    if (field === 'apiKey' || field === 'provider' || field === 'cron') continue
    const value = (draftFields.get(field) ?? '').trim()
    if (!value) return `${cloudFieldLabel(field, model.provider)} is required.`
    const error = cloudFieldError(field, value)
    if (error !== undefined) return error
    inputs.set(field, value)
  }
  return inputs
}

function resolveCloudModelId(value: string | null | undefined): { modelId: string } | string {
  const modelId = value?.trim()
  if (modelId === undefined || modelId === '') return 'Model ID is required.'
  if (!cloudModelIdPattern.test(modelId)) return 'Model ID contains invalid characters.'
  return { modelId }
}

function cloudConfigFields(inputs: ReadonlyMap<string, string>) {
  return {
    ...(inputs.has('accountId') ? { accountId: inputs.get('accountId') } : {}),
    ...(inputs.has('modelName') ? { modelName: inputs.get('modelName') } : {}),
    ...(inputs.has('baseUrl') ? { baseUrl: inputs.get('baseUrl') } : {}),
  }
}

// WHY: The form must supply a new credential; it never reuses a stored key.
function validateCloudCredentials(provider: string, values: CloudDraftValues): Pick<CloudConfigInput, 'apiKey' | 'cron'> | string {
  const credential = cloudCredentialLabel(provider)
  const apiKey = values.apiKey.trim()
  if (!apiKey) return `Enter ${credential === 'API token' ? 'an API token' : 'an API key'}.`
  if (apiKey.length > maxCredentialLength || cloudCredentialChars.test(apiKey)) return `${credential} contains invalid characters.`
  const cron = values.cron.trim()
  if (!cron || !cloudCronPresets.some(preset => preset.value === cron)) return 'Choose a local UTC schedule.'
  return { apiKey, cron }
}

export function buildCloudConfig(model: CloudModel | null | undefined, values: CloudDraftValues): CloudConfigInput | string {
  if (!model) return 'Choose a cloud decision model.'
  if (isRetiredCloudModel(model)) return 'This model is retired. Select another model to continue.'
  const credentials = validateCloudCredentials(model.provider, values)
  if (typeof credentials === 'string') return credentials
  const inputs = readCloudFields(model, values.fields)
  if (typeof inputs === 'string') return inputs
  const modelId = resolveCloudModelId(inputs.get('modelId') ?? model.modelId)
  if (typeof modelId === 'string') return modelId
  return { provider: model.provider, ...modelId, ...credentials, ...cloudConfigFields(inputs) }
}

type BuiltinToggle = { task?: string; enabled: boolean }
function builtinPatchBody(taskOrInput: string | null | undefined | BuiltinToggle, enabledArg?: boolean) {
  const { task, enabled } = typeof taskOrInput === 'object' && taskOrInput !== null
    ? taskOrInput : { task: taskOrInput ?? undefined, enabled: Boolean(enabledArg) }
  return JSON.stringify({ task, enabled })
}

export function builtinRequests(root: string, fetchJson: <T>(path: string, options?: RequestInit) => Promise<T>) {
  const setBuiltin = (taskOrInput: string | undefined | BuiltinToggle, enabledArg?: boolean) =>
    fetchJson<void>(`${root}/builtins`, { method: 'PATCH', body: builtinPatchBody(taskOrInput, enabledArg) })
  const saveCloud = (input: CloudConfigInput) => fetchJson<void>(`${root}/builtins/cloud`, {
    method: 'PUT', body: JSON.stringify(input),
  })
  return {
    builtins: (signal: AbortSignal) => fetchJson<Builtins>(`${root}/builtins`, { signal, cache: 'no-store' }),
    setBuiltin,
    updateBuiltin: setBuiltin,
    toggleBuiltin: setBuiltin,
    saveCloud,
    setCloud: saveCloud,
    deleteCloud: () => fetchJson<void>(`${root}/builtins/cloud`, { method: 'DELETE' }),
  }
}
