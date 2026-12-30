import { SettingsPanel, useVisited } from './settings-panel'
import type { ReactNode } from 'react'
import { useEffect } from 'react'
import { useLocation } from 'react-router'
import { ProcessingLoading } from './media-settings-parts'
import { MediaJobs, MediaWorkers, MediaProcessing } from './media-settings'
import { CompressionSettings, CompressionJobsAdmin, CompressionWorkersAdmin } from './compression-settings'
import { ProcessingWorkersDashboard } from './processing-workers-dashboard'
import { adminFiltersFor, parseSettingsHash, processingTabHref, processingTabsFor, filteredHash, rememberProcessingHash, type AdminFilter, type ProcessingTab } from './navigation'
import { AdminExtension, adminSection } from '@admin-extension'
import type { AdminExtensionProps } from '@/admin-extension'
import { SettingsDetailHeader, SettingsRefreshScope, SettingsTabs } from './detail'
import { adminFilterLabel, processingTabLabel } from './administration-sections'
import { GoogleOAuthSettings } from './administration-google-oauth'
import { SystemHealthSettings } from './administration-system-health'
import { SystemUpdateSettings } from './administration-system-update'
import { DatabaseSettings } from './administration-database'

export { adminSectionId, adminSections } from './administration-sections'

function resolveExtensionPanel({ active, tab, effectiveFilter }: { active: string; tab: ProcessingTab; effectiveFilter: AdminFilter }): AdminExtensionProps['panel'] {
  if (active === 'processing') {
    if (tab === 'ai') return 'processing-ai'
    if (tab === 'index') return 'processing-index'
    return null
  }
  if (active === 'workers' && effectiveFilter === 'ai') return 'workers-ai'
  if (active === 'jobs' && effectiveFilter === 'ai') return 'jobs-ai'
  return null
}

function resolveRefreshScope({ active, tab, effectiveFilter }: { active: string; tab: ProcessingTab; effectiveFilter: AdminFilter }) {
  if (active === 'processing') return `processing-${tab}`
  if (active === 'workers' || active === 'jobs') return `${active}-${effectiveFilter}`
  return 'inactive'
}

function isExtensionOpen(active: string, aiAvailable: boolean) {
  return aiAvailable && (active === 'processing' || active === 'workers' || active === 'jobs')
}

function useAdministrationView(active: string) {
  // WHY: Keep an active backfill running when switching sections, but don't fetch workers before first use.
  const hash = useLocation().hash.slice(1)
  const parsed = parseSettingsHash(hash)
  const aiAvailable = Boolean(adminSection)
  const requested = parsed?.tab ?? 'thumbnails'
  const filter: AdminFilter = parsed?.filter ?? 'all'
  const processingTabs = processingTabsFor(aiAvailable)
  const tab = processingTabs.includes(requested) ? requested : 'thumbnails'
  const filters = active === 'workers'
    ? adminFiltersFor(aiAvailable, { includeAll: true })
    : adminFiltersFor(aiAvailable)
  // WHY: Old unfiltered hashes remain valid, but resolve to one concrete type.
  const effectiveFilter: AdminFilter = filters.includes(filter) ? filter : 'thumbnails'
  const extensionOpen = isExtensionOpen(active, aiAvailable)
  const extensionPanel = resolveExtensionPanel({ active, tab, effectiveFilter })
  const visitedAi = useVisited(extensionPanel !== null)
  const refreshScope = resolveRefreshScope({ active, tab, effectiveFilter })
  return { tab, processingTabs, filters, effectiveFilter, extensionOpen, visitedAi, extensionPanel, refreshScope }
}

function FilterTabs({ section, value, available }: { section: 'workers' | 'jobs'; value: AdminFilter; available: readonly AdminFilter[] }) {
  return <SettingsTabs label={section === 'workers' ? 'Worker types' : 'Job types'} value={value}
    items={available.map(id => ({ id, label: adminFilterLabel(id) }))} href={filter => filteredHash(section, filter)} />
}

function ProcessingTabContent({ hidden, children }: { hidden: boolean; children: ReactNode }) {
  return <div hidden={hidden} className="processing-tab-content">{children}</div>
}

export function ProcessingPanel({ tab, tabs, active = true, checkingAccess = false }: {
  tab: ProcessingTab; tabs: readonly ProcessingTab[]; active?: boolean; checkingAccess?: boolean
}) {
  const hash = useLocation().hash
  useEffect(() => { rememberProcessingHash(hash) }, [hash])
  return <section hidden={!active} className="storage-stack processing-view processing-policies">
    {active && <SettingsDetailHeader title="Processing" description="Choose what runs automatically on new files." />}
    <SettingsTabs label="Processing" value={tab} items={tabs.map(id => ({ id, label: processingTabLabel(id) }))} href={id => processingTabHref(id)} />
    <ProcessingTabContent hidden={tab !== 'thumbnails' && tab !== 'compression'}>
      <SettingsPanel active={active && tab === 'thumbnails'}>{checkingAccess ? <ProcessingLoading /> : <MediaProcessing />}</SettingsPanel>
      <SettingsPanel active={active && tab === 'compression'}><CompressionSettings /></SettingsPanel>
    </ProcessingTabContent>
  </section>
}

export function ProcessingAccessLoading() {
  return <ProcessingPanel tab="thumbnails" tabs={processingTabsFor(Boolean(adminSection))} checkingAccess />
}

function WorkersPanel({ active, filter, filters }: { active: boolean; filter: AdminFilter; filters: readonly AdminFilter[] }) {
  return <section hidden={!active} className="storage-stack processing-view">
    {active && <SettingsDetailHeader title="Workers" description="Manage where processing runs." />}
    <FilterTabs section="workers" value={filter} available={filters} />
    <SettingsPanel active={active && filter === 'all'}><ProcessingWorkersDashboard /></SettingsPanel>
    <SettingsPanel active={active && filter === 'thumbnails'}><MediaWorkers /></SettingsPanel>
    <SettingsPanel active={active && filter === 'compression'}><CompressionWorkersAdmin /></SettingsPanel>
  </section>
}

function JobsPanel({ active, filter, filters }: { active: boolean; filter: AdminFilter; filters: readonly AdminFilter[] }) {
  return <section hidden={!active} className="storage-stack processing-view">
    {active && <SettingsDetailHeader title="Jobs" description="Track progress and retry failed tasks." />}
    <FilterTabs section="jobs" value={filter} available={filters} />
    <SettingsPanel active={active && filter === 'thumbnails'}><MediaJobs /></SettingsPanel>
    <SettingsPanel active={active && filter === 'compression'}><CompressionJobsAdmin /></SettingsPanel>
  </section>
}

export function SettingsAdministration({ active, onGoogleAvailability }: {
  active: string; onGoogleAvailability: (configured: boolean | 'unknown') => void
}) {
  const { tab, processingTabs, filters, effectiveFilter, extensionOpen, visitedAi, extensionPanel, refreshScope } = useAdministrationView(active)
  return <>
    <div hidden={active !== 'google-oauth'}><GoogleOAuthSettings onAvailability={onGoogleAvailability} /></div>
    <SettingsRefreshScope scope={refreshScope}>
      <ProcessingPanel active={active === 'processing'} tab={tab} tabs={processingTabs} />
      <WorkersPanel active={active === 'workers'} filter={effectiveFilter} filters={filters} />
      <JobsPanel active={active === 'jobs'} filter={effectiveFilter} filters={filters} />
      {visitedAi && <ProcessingTabContent hidden={!extensionOpen || extensionPanel === null}><AdminExtension panel={extensionPanel} /></ProcessingTabContent>}
    </SettingsRefreshScope>
    <div hidden={active !== 'system-health'}><SystemHealthSettings active={active === 'system-health'} /></div>
    <div hidden={active !== 'system-update'}><SystemUpdateSettings active={active === 'system-update'} /></div>
    <div hidden={active !== 'database'}><DatabaseSettings /></div>
  </>
}
