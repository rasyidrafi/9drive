import { useEffect, useId, useState, useSyncExternalStore } from 'react'
import { Link } from 'react-router'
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
  enable: {
    label: 'Enable People grouping',
    description:
      'I allow People to use biometric face data from existing and future face analysis results in my library to group similar faces. My private corrections are saved and used for later grouping. This does not run new face analysis, and I can turn grouping off or delete its data at any time.',
    notice: 'People grouping enabled.',
  },
  disable: {
    label: 'Turn off People grouping',
    description:
      'Grouping will stop. Existing People groups and corrections are kept; use Delete People data to erase them. Face analysis and biometric indexing choices do not change.',
    notice: 'People grouping turned off. Existing People data was kept.',
  },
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
} satisfies Record<PeopleSettingsAction, { label: string; description: string; notice: string }>

type Settings = ReturnType<typeof createPeopleSettings>
type Snapshot = ReturnType<Settings['getSnapshot']>

function getActionDetails(action: PeopleSettingsAction) {
  switch (action) {
    case 'enable':
      return actions.enable
    case 'disable':
      return actions.disable
    case 'retry':
      return actions.retry
    case 'reset':
      return actions.reset
  }
}

function usePeopleSettings(vectorSettings: ReturnType<typeof createVectorIndexSettings>) {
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

function SettingsHeader({ settings, snapshot }: { settings: Settings; snapshot: Snapshot }) {
  const { status, phase, indexUpdating } = snapshot
  const busy = indexUpdating || phase === 'loading' || phase === 'saving'
  return (
    <>
      <div className="storage-row gap-y-2">
        <div className="storage-min">
          <h4 id="ml-people-title" tabIndex={-1} className="font-semibold">
            People grouping
          </h4>
        </div>
        <div className="storage-actions">
          {status && (
            <Link to="/people" className="font-semibold text-accent underline underline-offset-4">
              Open People
            </Link>
          )}
          <Button
            type="button"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => void settings.refresh()}
          >
            {phase === 'loading' ? 'Refreshing…' : 'Refresh People status'}
          </Button>
        </div>
      </div>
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

function GroupingActions({ settings, snapshot }: { settings: Settings; snapshot: Snapshot }) {
  const { status } = snapshot
  if (!status) return null
  const available: PeopleSettingsAction[] = [status.enabled ? 'disable' : 'enable']
  if (hasGroupingWorkToRetry(status)) available.push('retry')
  available.push('reset')
  return (
    <div className="storage-actions">
      {available.map((action) => (
        <Button
          key={action === 'enable' || action === 'disable' ? 'policy' : action}
          type="button"
          size="sm"
          variant={action === 'reset' ? 'danger' : action === 'enable' ? 'default' : 'outline'}
          disabled={!canChangePeopleSettings(snapshot, action)}
          onClick={() => settings.open(action)}
        >
          {getActionDetails(action).label}
        </Button>
      ))}
    </div>
  )
}

type ConfirmationProps = { confirmation: PeopleSettingsAction; settings: Settings; saving: boolean; notify: (message: string) => void }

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

function confirmationDetails(action: PeopleSettingsAction, scope: GroupingScope | undefined) {
  const details = getActionDetails(action)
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
  const needsScope = isGroupingScopeAction(confirmation)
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
      {needsScope && <GroupingScopeField action={confirmation} value={value} setValue={setValue} saving={saving} scopes={settings.getSnapshot().status?.scopes} />}
      <div className="storage-actions storage-actions--end">
        <Button type="button" variant="outline" disabled={saving} onClick={settings.close}>
          Cancel
        </Button>
        <Button
          type="button"
          variant={confirmation === 'reset' ? 'danger' : 'default'}
          loading={saving}
          disabled={needsScope && scope === undefined}
          onClick={() => void submit()}
        >
          {label}
        </Button>
      </div>
    </Dialog>
  )
}

function SavedNameManagement({ settings, snapshot }: { settings: Settings; snapshot: Snapshot }) {
  const { status, phase, indexUpdating } = snapshot
  if (status?.enabled !== true || !status.indexing || indexUpdating) return null
  return <div className="storage-actions">
    <DetachedPeopleManager disabled={phase !== 'ready'} onChange={() => { void settings.refresh() }} />
  </div>
}

type PeopleSettingsProps = { vectorSettings: ReturnType<typeof createVectorIndexSettings> }

export function PeopleSettings({ vectorSettings }: PeopleSettingsProps) {
  const { settings, snapshot } = usePeopleSettings(vectorSettings)
  const { toast, notify } = useToast()
  const { status, phase, confirmation, indexUpdating, notice } = snapshot
  if (phase === 'disabled') return null

  return (
    <section className="storage-stack" aria-labelledby="ml-people-title">
      <SettingsHeader settings={settings} snapshot={snapshot} />
      {toast}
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
      {status && (
        <>
          <GroupingSummary status={status} isCurrent={phase === 'ready' && !indexUpdating} />
          <GroupingProgress status={status} />
          <GroupingActions settings={settings} snapshot={snapshot} />
          <SavedNameManagement settings={settings} snapshot={snapshot} />
        </>
      )}
      {confirmation && <ConfirmPeopleChange confirmation={confirmation} settings={settings} saving={phase === 'saving'} notify={notify} />}
    </section>
  )
}
