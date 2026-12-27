import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Button } from '@/components/ui/button'
import { Skeleton } from '@/components/ui/skeleton'
import { StorageNotice } from '@/modules/storage/storage-ui'
import { isModelAgnosticTask, type AiPolicy, type AiPolicyTask, type Builtins, type ImageWorker } from './machine-learning'
import { animationNotice } from './settings-ml-notices'
import { PolicyTaskDetails, PolicyTaskRow } from './settings-ml-policy-row'
import { usePolicyEditor, type PolicyEditor } from './settings-ml-policy-state'
import type { Snapshot } from './settings-ml-snapshot'

function PolicyTaskGroup({ title, anyModel, rows, editor, draft, workers, builtins }: {
  title: string
  anyModel: boolean
  rows: AiPolicyTask[]
  editor: PolicyEditor
  draft: AiPolicy
  workers: ImageWorker[] | null
  builtins: Builtins | null
}) {
  return <div className={anyModel ? 'ai-feature-group' : undefined}>
    <SettingsSectionHeader title={title} />
    <ul className={anyModel ? 'ai-policy-list ai-policy-grid' : 'ai-policy-list'}>
      {rows.map(row => <PolicyTaskRow key={row.task} editor={editor} row={row} draft={draft} workers={workers} builtins={builtins} />)}
    </ul>
    {anyModel && <PolicyTaskDetails rows={rows} workers={workers} builtins={builtins} />}
  </div>
}

function PolicyForm({ editor, workers, builtins }: {
  editor: PolicyEditor
  workers: ImageWorker[] | null
  builtins: Builtins | null
}) {
  const draft = editor.draft
  if (!draft) return null
  const workerSelected = draft.tasks.filter(row => isModelAgnosticTask(row.task))
  const specific = draft.tasks.filter(row => !isModelAgnosticTask(row.task))
  return <form className="storage-stack" autoComplete="off" onSubmit={(event) => { void editor.commands.save(event) }}>
    <fieldset className="storage-stack" disabled={editor.disabled}>
      <label className="storage-check cursor-pointer rounded-[10px] bg-inset px-3 py-2">
        <input type="checkbox" checked={draft.consent} onChange={(event) => editor.commands.setConsent(event.target.checked)} />
        <span>I allow automatic image processing for new uploads. <span className="storage-meta block">{animationNotice}</span></span>
      </label>
      <hr className="border-line" />
      <PolicyTaskGroup title="AI features" anyModel rows={workerSelected} editor={editor} draft={draft} workers={workers} builtins={builtins} />
      <PolicyTaskGroup title="Advanced AI features" anyModel={false} rows={specific} editor={editor} draft={draft} workers={workers} builtins={builtins} />
      {editor.withdrawing && <p className="storage-meta">Turning off processing or a task cancels its queued automatic jobs. Running jobs may finish. Manual jobs and saved results stay.</p>}
    </fieldset>
    {editor.dirty && <div className="storage-actions storage-actions--end">
      <Button type="button" variant="outline" disabled={editor.disabled || !editor.dirty} onClick={editor.commands.resetDraft}>Reset changes</Button>
      <Button type="submit" disabled={editor.disabled || !editor.dirty}>{editor.saving ? 'Saving…' : 'Save automatic processing'}</Button>
    </div>}
  </form>
}

export function AutomaticPolicyPanel({ snapshot, workers, builtins, onSaved }: {
  builtins: Builtins | null
  snapshot: Snapshot<AiPolicy>
  workers: ImageWorker[] | null
  onSaved: () => void
}) {
  const editor = usePolicyEditor(snapshot, onSaved)
  const { draft } = editor
  return <div className="storage-stack" aria-labelledby="ml-policy-title">
    <SettingsSectionHeader id="ml-policy-title" title="Automatic processing">
      {draft?.consent === true && <span className="storage-meta" role="status">{editor.enabledCount} of {draft.tasks.length} tasks enabled</span>}
    </SettingsSectionHeader>
    {editor.toast}
    {draft === null && !editor.failed && <Skeleton variant="checks" count={1} label="Loading automatic processing settings…" />}
    {editor.failed && <div className="storage-row"><StorageNotice feedback={{ text: editor.data !== null ? 'Could not refresh automatic processing. Showing the last known settings — saving is paused until a refresh succeeds.' : 'Could not load automatic processing settings.', error: true }} /><Button type="button" variant="outline" size="sm" disabled={editor.loading} onClick={editor.reload}>{editor.loading ? 'Retrying…' : 'Retry'}</Button></div>}
    <StorageNotice feedback={editor.feedback} />
    {draft && <PolicyForm editor={editor} workers={workers} builtins={builtins} />}
  </div>
}
