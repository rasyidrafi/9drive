import { useState } from 'react'
import { useLocation } from 'react-router'
import { ProcessingLoading } from './media-settings-parts'
import { MediaJobs, MediaWorkers, MediaProcessing } from './media-settings'
import { CompressionSettings, CompressionJobsAdmin, CompressionWorkersAdmin } from './compression-settings'
import { ProcessingWorkersDashboard } from './processing-workers-dashboard'
import { adminFiltersFor, parseSettingsHash, processingHash, processingTabsFor, filteredHash, type AdminFilter, type ProcessingTab } from './navigation'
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

function useVisitedExtension(extensionOpen: boolean) {
  const [visited, setVisited] = useState(extensionOpen)
  if (extensionOpen && !visited) setVisited(true)
  return visited || extensionOpen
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
  const visitedAi = useVisitedExtension(extensionOpen)
  const extensionPanel = resolveExtensionPanel({ active, tab, effectiveFilter })
  const refreshScope = resolveRefreshScope({ active, tab, effectiveFilter })
  return { tab, processingTabs, filters, effectiveFilter, extensionOpen, visitedAi, extensionPanel, refreshScope }
}

function FilterTabs({ section, value, available }: { section: 'workers' | 'jobs'; value: AdminFilter; available: readonly AdminFilter[] }) {
  return <SettingsTabs label={section === 'workers' ? 'Worker types' : 'Job types'} value={value}
    items={available.map(id => ({ id, label: adminFilterLabel(id) }))} href={filter => filteredHash(section, filter)} />
}

export function ProcessingPanel({ tab, tabs, checkingAccess = false }: {
  tab: ProcessingTab; tabs: readonly ProcessingTab[]; checkingAccess?: boolean
}) {
  return <section className="storage-stack processing-view processing-policies">
    <SettingsDetailHeader title="Processing" description="Choose what runs automatically on new files." />
    <SettingsTabs label="Processing" value={tab} items={tabs.map(id => ({ id, label: processingTabLabel(id) }))} href={id => processingHash(id)} />
    {tab === 'thumbnails' && (checkingAccess ? <ProcessingLoading /> : <MediaProcessing />)}
    {tab === 'compression' && <CompressionSettings />}
  </section>
}

export function ProcessingAccessLoading() {
  return <ProcessingPanel tab="thumbnails" tabs={processingTabsFor(Boolean(adminSection))} checkingAccess />
}

function WorkersPanel({ filter, filters }: { filter: AdminFilter; filters: readonly AdminFilter[] }) {
  return <section className="storage-stack processing-view">
    <SettingsDetailHeader title="Workers" description="Manage where processing runs." />
    <FilterTabs section="workers" value={filter} available={filters} />
    <div hidden={filter !== 'all'}><ProcessingWorkersDashboard /></div>
    <div hidden={filter !== 'thumbnails'}><MediaWorkers /></div>
    <div hidden={filter !== 'compression'}><CompressionWorkersAdmin /></div>
  </section>
}

function JobsPanel({ filter, filters }: { filter: AdminFilter; filters: readonly AdminFilter[] }) {
  return <section className="storage-stack processing-view">
    <SettingsDetailHeader title="Jobs" description="Track progress and retry failed tasks." />
    <FilterTabs section="jobs" value={filter} available={filters} />
    <div hidden={filter !== 'thumbnails'}><MediaJobs /></div>
    <div hidden={filter !== 'compression'}><CompressionJobsAdmin /></div>
  </section>
}

export function SettingsAdministration({ active, onGoogleAvailability }: {
  active: string; onGoogleAvailability: (configured: boolean | 'unknown') => void
}) {
  const { tab, processingTabs, filters, effectiveFilter, extensionOpen, visitedAi, extensionPanel, refreshScope } = useAdministrationView(active)
  return <>
    <div hidden={active !== 'google-oauth'}><GoogleOAuthSettings onAvailability={onGoogleAvailability} /></div>
    <SettingsRefreshScope scope={refreshScope}>
      {active === 'processing' && <ProcessingPanel tab={tab} tabs={processingTabs} />}
      {active === 'workers' && <WorkersPanel filter={effectiveFilter} filters={filters} />}
      {active === 'jobs' && <JobsPanel filter={effectiveFilter} filters={filters} />}
      {visitedAi && <div className="processing-extension" hidden={!extensionOpen || extensionPanel === null}><AdminExtension panel={extensionPanel} /></div>}
    </SettingsRefreshScope>
    <div hidden={active !== 'system-health'}><SystemHealthSettings active={active === 'system-health'} /></div>
    <div hidden={active !== 'system-update'}><SystemUpdateSettings active={active === 'system-update'} /></div>
    <div hidden={active !== 'database'}><DatabaseSettings /></div>
  </>
}
