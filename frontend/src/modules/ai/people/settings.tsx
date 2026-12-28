import { ScanFace } from 'lucide-react'
import { SettingsToggleRow } from '@/modules/settings/settings-toggle-row'
import { SettingsSectionHeader } from '@/components/ui/settings-section-header'
import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { Button } from '@/components/ui/button'
import { useToast } from '@/components/ui/toast'
import { Dialog } from '@/components/ui/dialog'
import { apiFetch } from '@/lib/api'
import { StorageNotice } from '@/modules/storage/storage-ui'
import type { createVectorIndexSettings } from '../vector-index-settings'
import { PeopleSettingsLoading } from './loading'
import { createPeopleSettingsApi, isGroupingScopeAction, type PeopleSettingsAction } from './settings-api'
import { discardPeopleThumbnails } from '@/lib/thumbnail-session'
import { GroupingProgress, GroupingSummary } from './settings-grouping-status'
import { canChangePeopleSettings, createPeopleSettings, hasGroupingWorkToRetry } from './settings-state'
import { peopleApi, type PeopleProfile } from './api'
import type { GroupingScope } from './people-paths'
import { profileLabel } from './profile-label-context'
import { DetachedPeopleManager } from './detached-people-manager'

const api = createPeopleSettingsApi({ fetchJson: apiFetch, onWithdrawal: discardPeopleThumbnails })
const actions = {
  reset: {
    label: 'Delete People data',
    description:
      'This permanently deletes your People albums, names, memberships, corrections, covers, history, and grouping work and progress, and turns off grouping. Originals, saved face analysis results, and the biometric index are kept. To remove the index, turn off face indexing under Similarity indexing. To erase saved face analysis results, delete them separately under AI Jobs.',
    notice: 'People data deleted and grouping turned off.',
  },
  retry: {
    label: 'Retry or resume grouping',
    description:
      'Resume grouping in the selected scope using saved face analysis results. This does not run new face analysis or delete existing groups and corrections.',
    notice: 'People grouping requested for the selected scope.',
  },
} satisfies Record<GroupingScopeAction, { label: string; description: string; notice: string }>

type Settings = ReturnType<typeof createPeopleSettings>
type Snapshot = ReturnType<Settings['getSnapshot']>
type GroupingScopeAction = Extract<PeopleSettingsAction, 'retry' | 'reset'>

export function usePeopleSettings(vectorSettings: ReturnType<typeof createVectorIndexSettings>) {
  const [settings] = useState(() => createPeopleSettings(api))
  const snapshot = useSyncExternalStore(
    settings.subscribe,
    settings.getSnapshot,
    settings.getSnapshot,
  )

  useEffect(() => {
    const unsubscribe = settings.watchIndexConsent(vectorSettings)
    return () => {
      unsubscribe()
      settings.cancel()
    }
  }, [settings, vectorSettings])

  const loaded = snapshot.status !== null
  useEffect(() => {
    if (
      loaded &&
      (window.location.hash === '#ml-people-title' || window.location.hash === '#processing-index')
    ) {
      document.getElementById('ml-people-title')?.focus()
    }
  }, [loaded])

  return { settings, snapshot }
}

function SettingsHeader({ snapshot }: { snapshot: Snapshot }) {
  const { status, phase, indexUpdating } = snapshot
  const busy = indexUpdating || phase === 'loading' || phase === 'saving'
  return (
    <>
      <SettingsSectionHeader id="ml-people-title" tabIndex={-1} title="People grouping" />
      {busy && !status && <PeopleSettingsLoading />}
    </>
  )
}

function changeFeedback(notice: 'conflict' | 'unconfirmed') {
  if (notice === 'conflict')
    return {
      text: 'People settings changed before your action could be saved. Review the current status and confirm again if you still want to make the change.',
      error: true,
    }
  return {
    text: 'Could not confirm your action. Check the refreshed People status before trying again.',
    error: true,
  }
}

function groupingAction(action: GroupingScopeAction) {
  return action === 'reset' ? actions.reset : actions.retry
}

function GroupingActions({ settings, snapshot, disabled }: { settings: Settings; snapshot: Snapshot; disabled: boolean }) {
  const { status } = snapshot
  if (!status) return null
  const available: GroupingScopeAction[] = []
  if (hasGroupingWorkToRetry(status)) available.push('retry')
  available.push('reset')
  return (
    <div className="storage-actions">
      {status.enabled && status.indexing && !snapshot.indexUpdating && (
        <DetachedPeopleManager disabled={disabled || snapshot.phase !== 'ready'} onChange={() => { void settings.refresh() }} />
      )}
      {available.map((action) => (
        <Button
          key={action}
          type="button"
          size="sm"
          variant={action === 'reset' ? 'danger' : 'outline'}
          disabled={disabled || !canChangePeopleSettings(snapshot, action)}
          onClick={() => settings.open(action)}
        >
          {groupingAction(action).label}
        </Button>
      ))}
    </div>
  )
}

type ConfirmationProps = { confirmation: GroupingScopeAction; settings: Settings; saving: boolean; notify: (message: string) => void }

function GroupingScopeField({ action, value, setValue, saving, scopes }: {
  action: 'reset' | 'retry'; value: string; setValue: (value: string) => void; saving: boolean; scopes: NonNullable<Snapshot['status']>['scopes']
}) {
  const field = useId()
  const [profiles, setProfiles] = useState<PeopleProfile[] | null>(null)
  const [failed, setFailed] = useState(false)
  useEffect(() => {
    const controller = new AbortController()
    const { signal } = controller
    peopleApi.listProfiles({ signal }).then(items => {
      if (!signal.aborted) setProfiles(items.filter(item => item.peoplePolicy !== null || item.clusters > 0))
    }).catch(() => { if (!signal.aborted) setFailed(true) })
    return () => controller.abort()
  }, [])
  return <div className="mb-3 grid gap-2">
    <label htmlFor={field} className="text-sm font-semibold">Grouping scope</label>
    <select id={field} className="rounded-md border border-line bg-surface px-2 py-2" value={value} disabled={saving} onChange={event => setValue(event.target.value)}>
      <option value="">Choose a scope</option>
      {profiles?.filter(profile => (scopes === undefined || scopes.some(scope => scope.profileId === profile.id)) &&
        profile.disposition !== 'erasing' && (action === 'reset' || profile.disposition === 'available')).map(profile =>
        <option key={profile.id} value={profile.id}>{profileLabel(profile)}</option>)}
      <option value="all">All models</option>
    </select>
    {failed && <p role="status" className="text-sm text-dim">Couldn’t load the model list. Close and reopen this dialog to try again.</p>}
    {action === 'reset' && value !== '' && value !== 'all' && <p className="text-sm text-dim">Only this model’s groups, links and corrections will be removed. Grouping stops for this model. Other models and saved face analysis remain.</p>}
  </div>
}

function parseGroupingScope(value: string): GroupingScope | undefined {
  if (value === '') return undefined
  return value === 'all' ? { scope: 'all' } : { scope: 'profile', profileId: value }
}

function confirmationDetails(action: GroupingScopeAction, scope: GroupingScope | undefined) {
  const details = groupingAction(action)
  if (action !== 'reset' || scope?.scope === 'all') return details
  return {
    ...details,
    description: 'Choose a model to delete its People grouping data, or choose All models to delete all People data. Files, analysis results and the index are kept.',
    notice: 'People data deleted for the selected model.',
  }
}

function ConfirmPeopleChange({ confirmation, settings, saving, notify }: ConfirmationProps) {
  const [value, setValue] = useState('')
  const scope = parseGroupingScope(value)
  const { label, description, notice } = confirmationDetails(confirmation, scope)
  async function submit() {
    await settings.confirm(scope)
    if (settings.getSnapshot().notice === confirmation) notify(notice)
  }
  return (
    <Dialog
      open
      title={`${label}?`}
      busy={saving}
      description={description}
      className="storage-dialog"
      onClose={settings.close}
    >
      <GroupingScopeField action={confirmation} value={value} setValue={setValue} saving={saving} scopes={settings.getSnapshot().status?.scopes} />
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={saving} onClick={settings.close}>
          Cancel
        </Button>
        <Button
          type="button"
          variant={confirmation === 'reset' ? 'danger' : 'default'}
          loading={saving}
          disabled={scope === undefined}
          onClick={() => void submit()}
        >
          {label}
        </Button>
      </div>
    </Dialog>
  )
}

function PeopleFeedback({ snapshot }: { snapshot: Snapshot }) {
  const { notice, phase, status } = snapshot
  return <>
      {(notice === 'conflict' || notice === 'unconfirmed') && <StorageNotice feedback={changeFeedback(notice)} />}
      {phase === 'failed' && (
        <StorageNotice
          feedback={{
            text: status
              ? 'Could not refresh People. Refresh before making changes.'
              : 'Could not load People status. Try refreshing.',
            error: true,
          }}
        />
      )}
  </>
}

export function PeopleSettings({ settings, snapshot, grouping, canStageGrouping, stageGrouping, saving }: ReturnType<typeof usePeopleSettings> & {
  grouping: boolean; canStageGrouping: boolean; stageGrouping: (enabled: boolean) => void; saving: boolean
}) {
  const { toast, notify } = useToast()
  const { status, phase, confirmation, indexUpdating } = snapshot
  if (phase === 'disabled') return null

  return (
    <section aria-labelledby="ml-people-title">
      <SettingsHeader snapshot={snapshot} />
      {toast}
      <PeopleFeedback snapshot={snapshot} />
      {status && <SettingsToggleRow icon={<ScanFace size={18} />} title="Group similar faces"
        description="Use biometric face data to group similar faces privately."
        warning={!status.healthy ? 'Grouping service unavailable' : undefined}
        switchDescription={!status.enabled && !status.indexing ? 'Requires biometric face indexing.' : undefined}
        checked={grouping} disabled={!canStageGrouping}
        onChange={stageGrouping}>
        <div className="storage-stack rounded-lg bg-inset p-3">
          <GroupingSummary status={status} isCurrent={phase === 'ready' && !indexUpdating} />
          <GroupingProgress status={status} />
          <GroupingActions settings={settings} snapshot={snapshot} disabled={saving} />
        </div>
      </SettingsToggleRow>}
      {confirmation && isGroupingScopeAction(confirmation) && <ConfirmPeopleChange confirmation={confirmation} settings={settings} saving={phase === 'saving'} notify={notify} />}
    </section>
  )
}
