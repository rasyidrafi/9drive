import { SettingsFormActions } from '@/modules/settings/detail'
import { useState } from 'react'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Button } from '@/components/ui/button'
import { Bone, Lines, LoadingRegion } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { isModelAgnosticTask, taskOrder, type AiPolicy, type AiPolicyTask, type AiProfile, type Builtins, type ImageWorker } from './machine-learning'
import { PolicyTaskRow } from './settings-ml-policy-row'
import { usePolicyEditor, type PolicyEditor } from './settings-ml-policy-state'
import type { Snapshot } from './settings-ml-snapshot'

const TEXT_HEIGHT = 14
const BADGE_HEIGHT = 24

function PolicyTaskGroup({ title, anyModel, rows, editor, workers, builtins, profiles }: {
  title: string
  anyModel: boolean
  rows: AiPolicyTask[]
  editor: PolicyEditor
  workers: ImageWorker[] | null
  builtins: Builtins | null
  profiles: readonly AiProfile[]
}) {
  const [expanded, setExpanded] = useState(() => new Set<AiPolicyTask['task']>())

  function toggle(task: AiPolicyTask['task']) {
    setExpanded(previous => {
      const next = new Set(previous)
      if (next.has(task)) next.delete(task)
      else next.add(task)
      return next
    })
  }

  return <div>
    <SettingsSectionHeader title={title} />
    <ul className={anyModel ? 'ai-policy-list ai-policy-grid' : 'ai-policy-list'}>
      {rows.map(row => <PolicyTaskRow key={row.task} row={row} editor={editor} workers={workers} builtins={builtins} profiles={profiles}
        expanded={expanded.has(row.task)} onToggle={() => toggle(row.task)} />)}
    </ul>
  </div>
}

function PolicyForm({ editor, workers, builtins, profiles }: {
  editor: PolicyEditor
  workers: ImageWorker[] | null
  builtins: Builtins | null
  profiles: readonly AiProfile[]
}) {
  const draft = editor.draft
  if (!draft) return null
  const workerSelected = draft.tasks.filter(row => isModelAgnosticTask(row.task))
  const specific = draft.tasks.filter(row => !isModelAgnosticTask(row.task))
  return <form className="storage-stack" autoComplete="off" onSubmit={(event) => { void editor.commands.save(event) }}>
    <fieldset className="storage-stack" disabled={editor.disabled}>
      <PolicyTaskGroup title="AI features" anyModel rows={workerSelected} editor={editor} workers={workers} builtins={builtins} profiles={profiles} />
      <PolicyTaskGroup title="Advanced AI features" anyModel={false} rows={specific} editor={editor} workers={workers} builtins={builtins} profiles={profiles} />
      {editor.withdrawing && <p className="storage-meta">Turning off automatic processing stops the affected automatic jobs. It does not erase saved results.</p>}
    </fieldset>
    <SettingsFormActions>
      <Button type="button" variant="outline" disabled={editor.disabled || !editor.dirty} onClick={editor.commands.resetDraft}>Reset changes</Button>
      <Button type="submit" loading={editor.saving} disabled={editor.disabled || !editor.dirty || editor.stale}>Save automatic processing</Button>
    </SettingsFormActions>
  </form>
}

function PolicyLoading() {
  return <LoadingRegion label="Loading automatic processing settings…" className="storage-stack">
    {[true, false].map(anyModel => <div key={String(anyModel)}>
      <SettingsSectionHeader title={anyModel ? 'AI features' : 'Advanced AI features'} />
      <ul className={anyModel ? 'ai-policy-list ai-policy-grid' : 'ai-policy-list'}>
        {taskOrder.filter(task => isModelAgnosticTask(task) === anyModel).map(task => <li key={task} className="ai-feature-row">
          <div className={anyModel ? 'ai-feature-toggle' : 'ai-feature-toggle col-span-full'}>
            <Bone w={17} h={17} /><Lines width="min(75%, 15rem)" />
            <span className="ai-feature-placeholder-status"><Bone w={68} h={anyModel ? TEXT_HEIGHT : BADGE_HEIGHT} /></span>
            <span className="ai-feature-placeholder-chevron"><Bone w={12} h={12} /></span>
          </div>
          {anyModel && <Bone w={38} h={22} className="rounded-full" />}
        </li>)}
      </ul>
    </div>)}
    <SettingsFormActions><Bone w={126} h={40} /><Bone w={214} h={40} /></SettingsFormActions>
  </LoadingRegion>
}

export function AutomaticPolicyPanel({ snapshot, workers, builtins, profiles, onSaved }: {
  builtins: Builtins | null
  snapshot: Snapshot<AiPolicy>
  workers: ImageWorker[] | null
  profiles: readonly AiProfile[]
  onSaved: () => void
}) {
  const editor = usePolicyEditor({ snapshot, profiles, onSaved })
  const { draft } = editor
  return <section className="storage-stack" aria-label="Automatic processing">
    {editor.toast}
    {draft === null && !editor.failed && <PolicyLoading />}
    {editor.failed && <div className="storage-row"><StorageNotice feedback={{ text: editor.data !== null ? 'Could not refresh automatic processing. Showing the last known settings — saving is paused until a refresh succeeds.' : 'Could not load automatic processing settings.', error: true }} /><Button type="button" variant="outline" size="sm" loading={editor.loading} onClick={editor.reload}>Retry</Button></div>}
    <StorageNotice feedback={editor.feedback} />
    {editor.stale && <p role="alert">The saved settings changed while you were editing. Reset changes to load the current version before editing again.</p>}
    {draft && <PolicyForm editor={editor} workers={workers} builtins={builtins} profiles={profiles} />}
  </section>
}
