import {
  cloudModelFields,
  cloudModelKey,
  cloudProviderKey,
  defaultCloudCron,
  findCloudModel,
  type CloudConfig,
  type CloudModel,
} from './machine-learning'

function acceptsCustomModelId(fields: readonly string[]) {
  return fields.includes('modelId')
}

export function cloudFieldsFor(
  model: CloudModel | undefined,
  cloud: CloudConfig | null,
): Record<string, string> {
  if (!model) return {}
  const fields = cloudModelFields(model)
  const saved =
    cloud &&
    cloudProviderKey(cloud.provider) === cloudProviderKey(model.provider) &&
    (cloud.modelId === model.modelId || acceptsCustomModelId(fields))
      ? cloud
      : null
  const savedValues = new Map<string, string | null | undefined>([
    ['baseUrl', saved?.baseUrl],
    ['accountId', saved?.accountId],
    ['modelName', saved?.modelName],
    ['modelId', saved?.modelId],
  ])
  return Object.fromEntries<string>(fields.map((field) => [field, savedValues.get(field) ?? '']))
}

export function initialCloudForm(models: CloudModel[], cloud: CloudConfig | null) {
  const configured = cloud ? findCloudModel(models, cloud) : undefined
  const template =
    configured ??
    (cloud
      ? models.find((model) => {
          return (
            cloudProviderKey(model.provider) === cloudProviderKey(cloud.provider) &&
            acceptsCustomModelId(cloudModelFields(model))
          )
        })
      : models[0])
  const cron = cloud?.cron ?? ''
  return {
    selection: template ? cloudModelKey(template) : '',
    apiKey: '',
    fields: cloudFieldsFor(template, cloud),
    cron: cron === '' ? defaultCloudCron : cron,
  }
}

export function cloudFormSourceKey(models: CloudModel[], cloud: CloudConfig | null) {
  return JSON.stringify([
    cloud && [
      cloud.provider,
      cloud.modelId,
      cloud.modelName ?? '',
      cloud.baseUrl ?? '',
      cloud.accountId ?? '',
      cloud.cron,
    ],
    models.map(cloudModelKey),
  ])
}

export function cloudFieldPlaceholder(field: string, provider: string) {
  switch (field) {
    case 'baseUrl':
      return 'https://api.example.com'
    case 'modelId':
      return 'vision-v1'
    case 'modelName':
      return 'My classifier'
    case 'accountId':
      return cloudProviderKey(provider) === 'cloudflare' ? 'Cloudflare Account ID' : 'Account ID'
    default:
      return ''
  }
}
