import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { Film, Image as ImageIcon, Minimize2, Replace } from 'lucide-react'
import { Button } from '@/components/ui/button'
import { Input } from '@/components/ui/input'
import { Bone, LoadingRegion } from '@/components/ui/skeleton'
import { formatBytes } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { CompressionMode, CompressionPolicy, CompressionPolicyDraft } from './compression'
import { useCompressionPolicyAutosave } from './compression-policy-autosave'
import { ProcessingStorageSummary, ProcessingSummarySkeleton } from './processing-storage-summary'
import './compression-policy-panel.css'

type PolicyEditorProps = {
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
  const { draft, updateDraft, feedback, retry, validation } = useCompressionPolicyAutosave(props)
  if (!visible) return null
  return (
    <section
      className="settings-compression-section compression-policy"
      aria-label="Compression settings"
    >
      <PolicyFields draft={draft} updateDraft={updateDraft} disabled={props.readBlocked} />
      {validation && <p role="alert" className="text-danger">{validation}</p>}
      <StorageNotice feedback={feedback} />
      {feedback?.error && (
        <Button type="button" variant="outline" disabled={props.readBlocked} onClick={retry}>
          Retry saving
        </Button>
      )}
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
      <PolicySkeletonRow control={<Bone w={168} h={35} />} />
      <div className="compression-skeleton-note"><Bone w="35%" h={14} /></div>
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
          <span className="storage-meta block">Compress new files above the limits below.</span>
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
      <p className="storage-meta compression-policy-future">Changes apply to future jobs only.</p>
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
      <label className="policy-row policy-mode">
        <Replace aria-hidden="true" size={18} />
        <span>
          After compression
          <span className="storage-meta block">
            {mode === 'review' ? (
              'Review within seven days. Originals stay until you approve.'
            ) : (
              <span className="compression-policy-danger">
                Verified files permanently replace originals. This cannot be undone.
              </span>
            )}
          </span>
        </span>
        <select value={mode} onChange={(event) => onChange(event.target.value as CompressionMode)}>
          <option value="review">Review before replacing</option>
          <option value="replace">Replace automatically</option>
        </select>
      </label>
  )
}
