import { useState, type FormEvent } from 'react'
import {
  buildCloudConfig, cloudCredentialLabel, cloudProviderKey, cloudProviderLabel, cloudModelFields,
  cloudModelKey, cloudModelNotice, findCloudModel, isRetiredCloudModel,
  type CloudConfig, type CloudConfigInput, type CloudModel,
} from './machine-learning'
import { cloudFieldsFor, cloudFormSourceKey, initialCloudForm } from './cloud-schedule-form'

export type CloudForm = ReturnType<typeof initialCloudForm>

function orderFields(requiredFields: string[]): string[] {
  return requiredFields.includes('baseUrl')
    ? ['baseUrl', ...requiredFields.filter(field => field !== 'baseUrl')]
    : [...requiredFields]
}

function groupModels(models: CloudModel[]) {
  const groups = new Map<string, { label: string; items: CloudModel[] }>()
  for (const model of models) {
    const key = cloudProviderKey(model.provider)
    const existing = groups.get(key)
    if (existing) existing.items.push(model)
    else groups.set(key, { label: cloudProviderLabel(model.provider), items: [model] })
  }
  return groups
}

function summaryNameFor(cloud: CloudConfig | null, configuredModel: CloudModel | undefined): string {
  if (cloud === null) return 'Image classification'
  if (cloud.modelName !== undefined && cloud.modelName !== '') return cloud.modelName
  if (configuredModel?.modelName !== undefined && configuredModel.modelName !== '') return configuredModel.modelName
  return cloud.modelId
}

function destinationFor({ customDestination, baseUrl, provider, cloudProvider }: { customDestination: boolean; baseUrl: string | undefined; provider: string; cloudProvider: string | undefined }) {
  if (customDestination) {
    const trimmed = baseUrl?.trim() ?? ''
    return trimmed !== '' ? trimmed : 'this custom endpoint'
  }
  const fallbackProvider = provider !== '' ? provider : (cloudProvider !== undefined && cloudProvider !== '' ? cloudProvider : 'the selected provider')
  return cloudProviderLabel(fallbackProvider)
}

export function cloudViewFor({ models, cloud, form }: { models: CloudModel[]; cloud: CloudConfig | null; form: CloudForm }) {
  const selectedModel = models.find(model => cloudModelKey(model) === form.selection)
  const provider = selectedModel?.provider ?? cloud?.provider ?? ''
  const credential = cloudCredentialLabel(provider)
  const requiredFields = cloudModelFields(selectedModel)
  const orderedFields = orderFields(requiredFields)
  const retired = isRetiredCloudModel(selectedModel)
  const notice = selectedModel ? cloudModelNotice(selectedModel) : undefined
  const configuredModel = cloud !== null ? findCloudModel(models, cloud) : undefined
  const summaryName = summaryNameFor(cloud, configuredModel)
  const customDestination = Boolean(selectedModel && (requiredFields.includes('baseUrl') || cloudProviderKey(selectedModel.provider) === 'custom'))
  const destination = destinationFor({ customDestination, baseUrl: form.fields.baseUrl, provider, cloudProvider: cloud?.provider })
  return { selectedModel, provider, credential, requiredFields, orderedFields, retired, notice, summaryName, customDestination, destination, groups: groupModels(models) }
}

async function submitCloudForm({ event, disabled, saving, deleting, selectedModel, form, onSave, setForm, setError, setOpen }: {
  event: FormEvent
  disabled: boolean
  saving: boolean
  deleting: boolean
  selectedModel: CloudModel | undefined
  form: CloudForm
  onSave: (input: CloudConfigInput) => Promise<boolean>
  setForm: (update: (previous: CloudForm) => CloudForm) => void
  setError: (value: string) => void
  setOpen: (value: boolean) => void
}) {
  event.preventDefault()
  if (disabled || saving || deleting) return
  const payload = buildCloudConfig(selectedModel, { apiKey: form.apiKey, cron: form.cron, fields: form.fields })
  if (typeof payload === 'string') { setError(payload); return }
  setError('')
  const ok = await onSave(payload)
  if (ok) {
    setForm(previous => ({ ...previous, apiKey: '' }))
    setOpen(false)
  }
}

async function disableCloudSchedule({ disabled, saving, deleting, cloud, onDelete, setForm, setError, setOpen }: {
  disabled: boolean
  saving: boolean
  deleting: boolean
  cloud: CloudConfig | null
  onDelete: () => Promise<boolean>
  setForm: (update: (previous: CloudForm) => CloudForm) => void
  setError: (value: string) => void
  setOpen: (value: boolean) => void
}) {
  if (disabled || saving || deleting || cloud === null) return
  setError('')
  const ok = await onDelete()
  if (ok) {
    setForm(previous => ({ ...previous, apiKey: '' }))
    setOpen(false)
  }
}

export function useCloudDecisionForm({ models, cloud, disabled, saving, deleting, onSave, onDelete }: {
  models: CloudModel[]
  cloud: CloudConfig | null
  disabled: boolean
  saving: boolean
  deleting: boolean
  onSave: (input: CloudConfigInput) => Promise<boolean>
  onDelete: () => Promise<boolean>
}) {
  const [open, setOpen] = useState(false)
  const [form, setForm] = useState(() => initialCloudForm(models, cloud))
  const [error, setError] = useState('')
  const sourceKey = cloudFormSourceKey(models, cloud)
  const [previousSourceKey, setPreviousSourceKey] = useState(sourceKey)
  if (previousSourceKey !== sourceKey) {
    setPreviousSourceKey(sourceKey)
    setForm(initialCloudForm(models, cloud))
    setError('')
  }
  const formIsOpen = open
  function updateField(field: string, value: string) {
    setError('')
    setForm(previous => ({ ...previous, fields: { ...previous.fields, [field]: value } }))
  }
  function selectModel(selection: string) {
    setError('')
    const model = models.find(candidate => cloudModelKey(candidate) === selection)
    setForm(previous => ({ ...previous, selection, apiKey: '', fields: cloudFieldsFor(model, cloud) }))
  }
  function toggleOpen() {
    if (formIsOpen) setForm(previous => ({ ...previous, apiKey: '' }))
    setOpen(value => !value)
  }
  const view = cloudViewFor({ models, cloud, form })
  return {
    open, form, error, setForm, setError, updateField, selectModel, toggleOpen, view,
    submit: (event: FormEvent) => submitCloudForm({ event, disabled, saving, deleting, selectedModel: view.selectedModel, form, onSave, setForm, setError, setOpen }),
    disable: () => disableCloudSchedule({ disabled, saving, deleting, cloud, onDelete, setForm, setError, setOpen }),
  }
}
