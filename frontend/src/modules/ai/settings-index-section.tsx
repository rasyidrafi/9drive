import { useState } from 'react'
import { Button } from '@/components/ui/button'
import { CompactEmptyState } from '@/components/ui/empty-state'
import { Bone } from '@/components/ui/skeleton'
import { SettingsFormActions, SettingsRefresh } from '@/modules/settings/detail'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { AiProfile } from './machine-learning'
import { PeopleSettings, usePeopleSettings } from './people/settings'
import { VectorIndexPanel, useVectorIndexPanel } from './vector-index-panel'
import { vectorPolicyChanged, type createVectorIndexSettings } from './vector-index-settings'

type IndexSnapshot = ReturnType<typeof useVectorIndexPanel>
type PeopleSnapshot = ReturnType<typeof usePeopleSettings>['snapshot']

function faceChoice(index: IndexSnapshot, groupingStatus: PeopleSnapshot) {
  return (index.draft ?? index.status?.policy)?.face ?? groupingStatus.status?.indexing ?? false
}

function groupingChoices({ index, groupingStatus, groupingDraft }: {
  index: IndexSnapshot; groupingStatus: PeopleSnapshot; groupingDraft: boolean | null
}) {
  const savedGrouping = groupingStatus.status?.enabled ?? false
  const grouping = groupingDraft ?? savedGrouping
  const groupingDirty = grouping !== savedGrouping
  const faceIndexing = faceChoice(index, groupingStatus)
  const blockedGrouping = groupingDirty && grouping && !faceIndexing
  return { savedGrouping, grouping, groupingDirty, faceIndexing, blockedGrouping }
}

function panelState({ index, groupingStatus, saving }: {
  index: IndexSnapshot; groupingStatus: PeopleSnapshot; saving: boolean
}) {
  const loading = index.phase === 'loading' || groupingStatus.phase === 'loading'
  const busy = saving || loading || index.phase === 'saving' || groupingStatus.phase === 'saving' || groupingStatus.indexUpdating
  const hasSettings = index.status !== null || groupingStatus.status !== null
  const available = index.phase !== 'disabled' || groupingStatus.phase !== 'disabled'
  return { loading, busy, hasSettings, available }
}

function canEditGrouping(choices: ReturnType<typeof groupingChoices>) {
  return choices.faceIndexing || choices.grouping || choices.savedGrouping
}

function editPermissions({ index, groupingStatus, choices, busy }: {
  index: IndexSnapshot; groupingStatus: PeopleSnapshot; choices: ReturnType<typeof groupingChoices>; busy: boolean
}) {
  const { groupingDirty, blockedGrouping } = choices
  const indexDirty = vectorPolicyChanged(index)
  const dirty = indexDirty || groupingDirty
  const ready = (!indexDirty || index.phase === 'ready') && (!groupingDirty || groupingStatus.phase === 'ready')
  const canSave = dirty && !busy && !blockedGrouping && ready
  const canStageGrouping = !busy && groupingStatus.phase === 'ready' && canEditGrouping(choices)
  return { indexDirty, dirty, canSave, canStageGrouping }
}

function confirmedIndex(latest: IndexSnapshot, draft: IndexSnapshot['draft']) {
  return latest.phase === 'ready' && latest.status !== null && draft !== null &&
    latest.status.policy.image === draft.image && latest.status.policy.face === draft.face
}

function groupingFailure({ grouping, indexDirty }: { grouping: boolean; indexDirty: boolean }) {
  if (!indexDirty) return 'The People change could not be confirmed. Refresh before retrying.'
  return grouping ? 'Indexing choices were saved, but the People change could not be confirmed.'
    : 'Turning off People grouping could not be confirmed. Indexing changes were not submitted.'
}

export function ProcessingIndexSection({ vectorSettings, profiles }: {
  vectorSettings: ReturnType<typeof createVectorIndexSettings>
  profiles: readonly AiProfile[]
}) {
  const index = useVectorIndexPanel(vectorSettings)
  const { settings: people, snapshot: groupingStatus } = usePeopleSettings(vectorSettings)
  const [groupingDraft, setGroupingDraft] = useState<boolean | null>(null)
  const [saving, setSaving] = useState(false)
  const [error, setError] = useState('')
  const choices = groupingChoices({ index, groupingStatus, groupingDraft })
  const { grouping, savedGrouping, groupingDirty, blockedGrouping } = choices
  const { loading, busy, hasSettings, available } = panelState({ index, groupingStatus, saving })
  const { dirty, indexDirty, canStageGrouping, canSave } = editPermissions({ index, groupingStatus, choices, busy })

  function reset() {
    vectorSettings.reset()
    setGroupingDraft(null)
    setError('')
  }

  function refresh() {
    setGroupingDraft(null)
    setError('')
    if (index.phase !== 'disabled') void vectorSettings.refresh()
    if (groupingStatus.phase !== 'disabled') void people.refresh()
  }

  async function saveGrouping() {
    const previous = people.getSnapshot()
    if (previous.phase === 'ready' && previous.status?.enabled === grouping) return true
    const action = grouping ? 'enable' : 'disable'
    people.open(action)
    if (people.getSnapshot().confirmation !== action) return false
    await people.confirm()
    const result = people.getSnapshot()
    return result.phase === 'ready' && result.status?.enabled === grouping && result.notice === action
  }

  async function applyGrouping() {
    if (grouping && indexDirty) await people.refresh()
    const confirmed = await saveGrouping()
    if (confirmed) setGroupingDraft(null)
    else setError(groupingFailure({ grouping, indexDirty }))
    return confirmed
  }

  async function applyIndex() {
    await vectorSettings.save()
    const confirmed = confirmedIndex(vectorSettings.getSnapshot(), index.draft)
    if (!confirmed && groupingDirty) {
      setError(grouping ? 'Indexing changes could not be confirmed. The People change was not submitted.'
        : 'People grouping was turned off, but indexing changes could not be confirmed.')
    }
    return confirmed
  }

  async function save() {
    if (!canSave) return
    setSaving(true)
    setError('')
    try {
      // WHY: Disable grouping first so a newly enabled index cannot start unwanted grouping.
      if (groupingDirty && !grouping && !await applyGrouping()) return
      if (indexDirty && !await applyIndex()) return
      if (groupingDirty && grouping) await applyGrouping()
    } finally {
      setSaving(false)
    }
  }

  return <>
    {available && <SettingsRefresh scope="processing-index" disabled={busy} busy={loading} onClick={refresh} />}
    <div className="settings-index">
      <VectorIndexPanel settings={vectorSettings} profiles={profiles} snapshot={index} disabled={saving} />
      <PeopleSettings settings={people} snapshot={groupingStatus} grouping={grouping} saving={saving}
        canStageGrouping={canStageGrouping}
        stageGrouping={enabled => { setGroupingDraft(enabled === savedGrouping ? null : enabled); setError('') }} />
      <IndexActions {...{ hasSettings, loading, groupingDirty, indexDirty, blockedGrouping, error, dirty, busy, canSave, saving, reset, save }} />
      <div className="not-only:hidden">
        <CompactEmptyState illustration="indexing" title="Indexing and people grouping unavailable" description="These features are not enabled on this server." />
      </div>
    </div>
  </>
}

function IndexActions({ hasSettings, loading, groupingDirty, indexDirty, blockedGrouping, error, dirty, busy, canSave, saving, reset, save }: {
  hasSettings: boolean; loading: boolean; groupingDirty: boolean; indexDirty: boolean; blockedGrouping: boolean
  error: string; dirty: boolean; busy: boolean; canSave: boolean; saving: boolean; reset: () => void; save: () => Promise<void>
}) {
  if (!hasSettings) return loading && <SettingsFormActions><Bone w={126} h={40} /><Bone w={130} h={40} /></SettingsFormActions>
  return <div>
    {groupingDirty && !indexDirty && <p className="storage-meta">Refreshing discards edits.</p>}
    {blockedGrouping && <p className="storage-meta">Turn on Face matching to save People grouping.</p>}
    {error && <StorageNotice feedback={{ text: error, error: true }} />}
    <SettingsFormActions>
      <Button type="button" variant="outline" disabled={!dirty || busy} onClick={reset}>Reset changes</Button>
      <Button type="button" disabled={!canSave} loading={saving} onClick={() => void save()}>Save changes</Button>
    </SettingsFormActions>
  </div>
}
