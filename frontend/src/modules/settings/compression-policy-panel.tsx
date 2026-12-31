import { Select, SelectSkeleton } from '@/components/ui/select'
import { WorkerPreferences } from './compression-worker-preferences'
import { SettingsFormActions } from './detail'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Film, Image as ImageIcon, Minimize2, Replace } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { formatBytes } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { CompressionMode, CompressionPolicy, CompressionPolicyDraft, CompressionWorker } from './compression'
import { useCompressionPolicyEditor } from './compression-policy-editor'
import { ProcessingStorageSummary, ProcessingSummarySkeleton } from './processing-storage-summary'
import './compression-policy-panel.css'

type PolicyEditorProps = {
  workers?: CompressionWorker[]
  policy: CompressionPolicy
  setPolicy: (value: CompressionPolicy) => void
  readBlocked: boolean
  savedBytes: string
  savedImageBytes: string
  savedVideoBytes: string
}

export function CompressionPolicyPanel({
  visible,
  ...props
}: PolicyEditorProps & { visible: boolean }) {
  const editor = useCompressionPolicyEditor(props)
  if (!visible) return null
  return (
    <section
      className="settings-compression-section compression-policy"
      aria-label="Compression settings"
    >
      {props.policy.replaceConfirmationRequired === true && <p role="status">Automatic replacement is paused. Turn on automatic compression, select Replace automatically, and save to confirm deletion of originals.</p>}
      <PolicyFields draft={editor.draft} updateDraft={editor.updateDraft} disabled={editor.disabled} />
      <hr className="border-0 border-t border-line" />
      <WorkerPreferences workers={props.workers ?? []} preferences={editor.draft.preferences} disabled={editor.disabled}
        onChange={preferences => editor.updateDraft({ preferences })} />
      {editor.validation !== '' && <p role="alert" className="text-danger">{editor.validation}</p>}
      <SettingsFormActions>
        <Button variant="outline" disabled={editor.disabled || !editor.dirty} onClick={editor.reset}>Reset changes</Button>
        <Button disabled={editor.disabled || !editor.dirty || editor.validation !== ''} loading={editor.saving} onClick={() => void editor.save()}>Save compression settings</Button>
      </SettingsFormActions>
      <StorageNotice feedback={editor.feedback} />
      <hr className="border-0 border-t border-line" />
      <ProcessingStorageSummary
        heading="Space saved"
        label="Total saved"
        description="From completed replacements"
        total={formatBytes(props.savedBytes)}
        rows={[
          ['Images', formatBytes(props.savedImageBytes)],
          ['Videos', formatBytes(props.savedVideoBytes)],
        ]}
      />
    </section>
  )
}

export function CompressionPolicySkeleton() {
  return (
    <LoadingRegion label="Loading compression settings…" className="compression-policy-skeleton">
      <SettingsSectionHeader title="New uploads &amp; imports" />
      <div className="compression-skeleton-automatic"><PolicySkeletonRow control={<Bone w={38} h={22} />} /></div>
      <SettingsSectionHeader title="File size limits" />
      <PolicySkeletonRow control={<Bone w={102} h={35} />} />
      <PolicySkeletonRow control={<Bone w={102} h={35} />} />
      <PolicySkeletonRow control={<SelectSkeleton variant="sm" width="normal" />} />
      <div className="settings-policy-note"><Bone w="35%" h={14} /></div>
      <SettingsFormActions><Bone w={126} h={40} /><Bone w={202} h={40} /></SettingsFormActions>
      <hr className="border-0 border-t border-line" />
      <ProcessingSummarySkeleton heading="Space saved" rows={['Images', 'Videos']} />
    </LoadingRegion>
  )
}

function PolicySkeletonRow({ control }: { control: React.ReactNode }) {
  return (
    <div className="compression-policy-skeleton-row">
      <Bone w={18} h={18} />
      <span className="skeleton-text"><Bone w="min(120px, 90%)" h={15} /><Bone w="min(220px, 95%)" h={12} /></span>
      {control}
    </div>
  )
}

type DraftFields = {
  draft: CompressionPolicyDraft
  updateDraft: (updates: Partial<CompressionPolicyDraft>) => void
}

function PolicyFields({
  draft,
  updateDraft,
  disabled,
}: DraftFields & { disabled: boolean }) {
  return (
    <fieldset className="policy-rows" disabled={disabled}>
      <SettingsSectionHeader title="New uploads &amp; imports" />
      <label className="policy-row">
        <Minimize2 aria-hidden="true" size={18} />
        <span>
          Automatic compression
          <span className="storage-meta block">Queue new images and videos above the limits below. The original stays in place until the output is verified.</span>
        </span>
        <input
          type="checkbox"
          role="switch"
          className="policy-switch"
          aria-checked={draft.automatic}
          checked={draft.automatic}
          onChange={(event) => updateDraft({ automatic: event.target.checked })}
        />
      </label>
      <SettingsSectionHeader title="File size limits" />
      <PolicyLimit
        label="Images"
        icon={ImageIcon}
        value={draft.imageMiB}
        onChange={(imageMiB) => updateDraft({ imageMiB })}
      />
      <PolicyLimit
        label="Videos"
        icon={Film}
        value={draft.videoMiB}
        onChange={(videoMiB) => updateDraft({ videoMiB })}
      />
      <PolicyMode mode={draft.mode} onChange={(mode) => updateDraft({ mode })} />
      <p className="storage-meta settings-policy-note">Changes apply to future jobs only.</p>
    </fieldset>
  )
}

function PolicyLimit({
  label,
  icon: Icon,
  value,
  onChange,
}: {
  label: string
  icon: typeof Film
  value: string
  onChange: (value: string) => void
}) {
  return (
    <label className="policy-row">
      <Icon aria-hidden="true" size={18} />
      <span>
        {label}
        <span className="storage-meta block">Larger than</span>
      </span>
      <span className="flex items-center gap-2 font-normal">
        <Input
          className="w-20"
          aria-label={label}
          inputMode="numeric"
          pattern="[0-9]+"
          value={value}
          onChange={(event) => onChange(event.target.value)}
        />
        MiB
      </span>
    </label>
  )
}

function PolicyMode({
  mode,
  onChange,
}: {
  mode: CompressionMode
  onChange: (mode: CompressionMode) => void
}) {
  return (
      <label htmlFor="compression-policy-mode" className="policy-row policy-mode">
        <Replace aria-hidden="true" size={18} />
        <span>
          After compression
          <span className="storage-meta block">
            {mode === 'review' ? (
              'Compressed files wait up to seven days for review. Choose Replace to replace and delete the original.'
            ) : (
              'After upload and verification, the compressed file replaces the original, which is then deleted.'
            )}
          </span>
        </span>
        <Select variant="sm" width="normal" id="compression-policy-mode" value={mode} onChange={(event) => onChange(event.target.value as CompressionMode)}>
          <option value="review">Review before replacing</option>
          <option value="replace">Replace automatically</option>
        </Select>
      </label>
  )
}
