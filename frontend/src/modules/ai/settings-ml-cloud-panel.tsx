import { AlertTriangle, ChevronDown, Clock3, Cloud } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { formatDate } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import {
  cloudCronPresets, cloudFieldLabel, cloudModelKey, cloudProviderDescription, cloudProviderLabel,
  type CloudConfig, type CloudConfigInput, type CloudModel,
} from './machine-learning'
import { cloudFieldPlaceholder } from './cloud-schedule-form'
import { useCloudDecisionForm } from './settings-ml-cloud-state'

const compactSelect = 'rounded-[9px] border border-line bg-surface text-ink px-2 h-9 text-[13px] font-medium max-w-full'

type CloudState = ReturnType<typeof useCloudDecisionForm>

function CloudHeader({ open, summaryName, cloud, onToggle }: {
  open: boolean
  summaryName: string
  cloud: CloudConfig | null
  onToggle: () => void
}) {
  return <button type="button" aria-expanded={open} onClick={onToggle} className="flex items-center gap-3 py-3 w-full text-left cursor-pointer">
    <Cloud size={18} aria-hidden="true" className="shrink-0 text-accent" />
    <span className="grow font-medium">Cloud models &amp; schedule
      <span className="block text-xs text-dim font-normal">{cloud !== null ? `${summaryName} · ${cloud.cron} UTC` : 'Not configured'}</span>
    </span>
    <span className="text-xs text-dim shrink-0">{cloud !== null ? 'Scheduled' : 'Off'}</span>
    <ChevronDown size={17} aria-hidden="true" className={`shrink-0 transition-transform ${open ? 'rotate-180' : ''}`} />
  </button>
}

function CloudMeta({ cloud }: { cloud: CloudConfig | null }) {
  if (cloud === null) return null
  const lastRun = cloud.lastRun
  return <div className="flex flex-wrap gap-x-4 gap-y-1 text-xs text-dim">
    <span>Provider: {cloudProviderLabel(cloud.provider)}</span>
    <span>Schedule: <code>{cloud.cron}</code></span>
    <span>Last run: {lastRun !== null && lastRun !== undefined && lastRun !== '' ? <time dateTime={lastRun}>{formatDate(lastRun)}</time> : 'Not yet'}</span>
  </div>
}

function CloudDecisionFields({ state, cloud, disabled }: { state: CloudState; cloud: CloudConfig | null; disabled: boolean }) {
  const { view, form, selectModel, setForm, setError } = state
  return <>
    <div className="grid gap-3 sm:grid-cols-2">
      <label className="grid gap-1 min-w-0 font-medium">Decision model
        <select className={`${compactSelect} w-full`} value={form.selection} disabled={disabled} onChange={event => selectModel(event.target.value)}>
          {form.selection === '' && <option value="" disabled>Choose a model</option>}
          {[...view.groups.values()].map(group => <optgroup key={group.label} label={group.label}>
            {group.items.map(model => <option key={cloudModelKey(model)} value={cloudModelKey(model)}>{model.modelName}</option>)}
          </optgroup>)}
        </select>
      </label>
      <label className="grid gap-1 min-w-0 font-medium">{view.credential}
        <Input key={form.selection} required type="password" autoComplete="off" spellCheck={false} disabled={disabled}
          value={form.apiKey} placeholder={cloud !== null ? `Enter a new ${view.credential.toLowerCase()}` : `Enter ${view.credential.toLowerCase()}`}
          onChange={event => { setError(''); setForm(previous => ({ ...previous, apiKey: event.target.value })) }} />
      </label>
    </div>
    {cloud !== null && <p className="text-xs text-dim">Stored credentials are hidden. Re-enter your {view.credential.toLowerCase()} to update this schedule.</p>}
  </>
}

function CloudExtraFields({ state, disabled }: { state: CloudState; disabled: boolean }) {
  const { view, form, updateField } = state
  if (view.orderedFields.length === 0) return null
  const values = new Map(Object.entries(form.fields))
  return <div className="grid gap-3 sm:grid-cols-2">
    {view.orderedFields.map(field => <label key={field} className={`grid gap-1 min-w-0 font-medium${field === 'baseUrl' ? ' sm:col-span-2' : ''}`}>
      {cloudFieldLabel(field, view.provider)}
      <Input required disabled={disabled} type={field === 'baseUrl' ? 'url' : 'text'} pattern={field === 'baseUrl' ? 'https://.+' : undefined}
        autoComplete="off" spellCheck={false} placeholder={cloudFieldPlaceholder(field, view.provider)}
        value={values.get(field) ?? ''} onChange={event => updateField(field, event.target.value)} />
    </label>)}
  </div>
}

function CloudDescription({ state }: { state: CloudState }) {
  const { view } = state
  if (view.retired) return <p className="text-dim">{view.notice ?? 'This model is retired. Select a current model to continue.'}</p>
  return <>
    <p className="text-dim">{cloudProviderDescription(view.provider)}</p>
    {view.notice !== undefined && view.notice !== '' && <p className="text-dim">{view.notice}</p>}
  </>
}

function CloudCronField({ state, disabled }: { state: CloudState; disabled: boolean }) {
  const { form, setForm, setError } = state
  return <div className="flex flex-wrap items-center gap-2">
    <Clock3 size={16} aria-hidden="true" />
    <label htmlFor="builtin-cloud-cron" className="font-medium">Local cron · UTC</label>
    <select id="builtin-cloud-cron" className={compactSelect} value={form.cron} disabled={disabled} onChange={event => { setError(''); setForm(previous => ({ ...previous, cron: event.target.value })) }}>
      {cloudCronPresets.map(preset => <option key={preset.value} value={preset.value}>{preset.label}</option>)}
      {form.cron !== '' && !cloudCronPresets.some(preset => preset.value === form.cron) && <option value={form.cron}>{form.cron}</option>}
    </select>
    <code className="text-xs text-dim">{form.cron}</code>
  </div>
}

function CloudReviewNotice({ destination }: { destination: string }) {
  return <div role="note" className="flex items-start gap-2.5 rounded-[10px] border border-[color-mix(in_srgb,var(--focus)_45%,var(--line))] bg-[color-mix(in_srgb,var(--focus)_8%,var(--surface))] p-3">
    <AlertTriangle size={17} aria-hidden="true" className="mt-0.5 shrink-0 text-[color:var(--focus)]" />
    <p>
      <strong className="font-semibold">Review before enabling:</strong> Scheduled runs send image previews (up to 384 px, not originals) from existing and future classification jobs to {destination}. Animated GIF and WebP may send up to four frames per job. Previews may reveal private information. The provider’s retention policies and charges apply.
    </p>
  </div>
}

function CloudSubmitActions({ state, cloud, disabled, saving, deleting }: {
  state: CloudState
  cloud: CloudConfig | null
  disabled: boolean
  saving: boolean
  deleting: boolean
}) {
  const confirmDisabled = disabled || state.view.retired || state.view.selectedModel === undefined
  return <div className="flex items-center gap-3 flex-wrap">
    <Button size="sm" disabled={confirmDisabled} type="submit">{saving ? 'Saving…' : cloud !== null ? 'Update cloud schedule' : 'Enable cloud schedule'}</Button>
    {cloud !== null && <Button type="button" size="sm" variant="outline" disabled={disabled} onClick={() => void state.disable()}>{deleting ? 'Disabling…' : 'Disable cloud schedule'}</Button>}
  </div>
}

function CloudSelectedFields({ state, cloud, disabled, saving, deleting }: {
  state: CloudState
  cloud: CloudConfig | null
  disabled: boolean
  saving: boolean
  deleting: boolean
}) {
  return <>
    <CloudExtraFields state={state} disabled={disabled} />
    <CloudDescription state={state} />
    <CloudCronField state={state} disabled={disabled} />
    <CloudReviewNotice destination={state.view.destination} />
    <StorageNotice feedback={state.error !== '' ? { text: state.error, error: true } : null} />
    <CloudSubmitActions state={state} cloud={cloud} disabled={disabled} saving={saving} deleting={deleting} />
  </>
}

function CloudFormBody({ state, models, cloud, disabled, saving, deleting }: {
  state: CloudState
  models: CloudModel[]
  cloud: CloudConfig | null
  disabled: boolean
  saving: boolean
  deleting: boolean
}) {
  const cloudError = cloud?.error ?? ''
  return <form className="pb-4 text-[13px] space-y-3" onSubmit={(event) => { void state.submit(event) }} autoComplete="off">
    <p className="text-dim">When enabled, this schedule replaces local classification for up to 100 queued images per run. Other tasks and upload permissions stay unchanged.</p>
    <CloudMeta cloud={cloud} />
    {cloudError !== '' && <StorageNotice feedback={{ text: cloudError, error: true }} />}
    {models.length === 0
      ? <p role="status" className="text-dim">No cloud decision models are available on this server.</p>
      : <>
        <CloudDecisionFields state={state} cloud={cloud} disabled={disabled} />
        {state.view.selectedModel === undefined
          ? <p role="status" className="text-dim">Choose a cloud decision model.</p>
          : <CloudSelectedFields state={state} cloud={cloud} disabled={disabled} saving={saving} deleting={deleting} />}
      </>}
  </form>
}

export function CloudDecisionPanel({ models, cloud, disabled, saving, deleting, onSave, onDelete }: {
  models: CloudModel[]
  cloud: CloudConfig | null
  disabled: boolean
  saving: boolean
  deleting: boolean
  onSave: (input: CloudConfigInput) => Promise<boolean>
  onDelete: () => Promise<boolean>
}) {
  const state = useCloudDecisionForm({ models, cloud, disabled, saving, deleting, onSave, onDelete })
  return <div className="border-b border-line">
    <CloudHeader open={state.open} summaryName={state.view.summaryName} cloud={cloud} onToggle={state.toggleOpen} />
    {state.open && <CloudFormBody state={state} models={models} cloud={cloud} disabled={disabled} saving={saving} deleting={deleting} />}
  </div>
}
