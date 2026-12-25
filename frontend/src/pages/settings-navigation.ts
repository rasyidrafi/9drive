export const adminFilters = ['all', 'thumbnails', 'compression', 'ai'] as const
export type AdminFilter = (typeof adminFilters)[number]

export const adminFilterLabels: Record<AdminFilter, string> = {
  all: 'All',
  thumbnails: 'Thumbnails',
  compression: 'Compression',
  ai: 'AI',
}

export const processingTabs = ['thumbnails', 'ai', 'index'] as const
export type ProcessingTab = (typeof processingTabs)[number]

export const processingTabLabels: Record<ProcessingTab, string> = {
  thumbnails: 'Thumbnails',
  ai: 'AI features',
  index: 'Index & people',
}

export const compressionTabs = ['settings', 'review', 'history'] as const
export type CompressionTab = (typeof compressionTabs)[number]
export const compressionTabLabels: Record<CompressionTab, string> = {
  settings: 'Settings', review: 'Review', history: 'History',
}

export function compressionHash(tab: CompressionTab) {
  return tab === 'settings' ? '#compression' : `#compression-${tab}`
}

export function compressionTabForHash(rawHash: string): CompressionTab {
  const hash = rawHash.replace(/^#/, '').trim()
  return compressionTabs.find(tab => hash === `compression-${tab}` || hash === `compression/${tab}`) ?? 'settings'
}

export const adminSectionIds = [
  'google-oauth',
  'processing',
  'workers',
  'jobs',
  'system-health',
  'system-update',
  'database',
] as const
export type AdminSectionId = (typeof adminSectionIds)[number]

export type SettingsSectionId = 'profile' | 'storage' | 'compression' | AdminSectionId

export type SettingsLocation = {
  section: SettingsSectionId
  tab: ProcessingTab
  filter: AdminFilter
}

const personalSections = new Set<SettingsSectionId>(['profile', 'storage', 'compression'])
const adminSectionSet = new Set<SettingsSectionId>(adminSectionIds)

export function isAdminSection(section: SettingsSectionId): section is AdminSectionId {
  return adminSectionSet.has(section)
}

export function isPersonalSection(section: SettingsSectionId) {
  return personalSections.has(section)
}

const legacyHashes: Record<string, SettingsLocation> = {
  'media-processing': { section: 'processing', tab: 'thumbnails', filter: 'all' },
  'media-workers': { section: 'workers', tab: 'thumbnails', filter: 'thumbnails' },
  'media-jobs': { section: 'jobs', tab: 'thumbnails', filter: 'thumbnails' },
  'machine-learning': { section: 'processing', tab: 'ai', filter: 'all' },
  'ml-title': { section: 'processing', tab: 'ai', filter: 'all' },
  'ml-queue': { section: 'processing', tab: 'ai', filter: 'all' },
  'ml-index': { section: 'processing', tab: 'index', filter: 'all' },
  'ml-vector-title': { section: 'processing', tab: 'index', filter: 'all' },
  'ml-people-title': { section: 'processing', tab: 'index', filter: 'all' },
  'ml-workers': { section: 'workers', tab: 'thumbnails', filter: 'ai' },
  'ml-jobs': { section: 'jobs', tab: 'thumbnails', filter: 'ai' },
  'compression-workers': { section: 'workers', tab: 'thumbnails', filter: 'compression' },
  'compression-jobs': { section: 'jobs', tab: 'thumbnails', filter: 'compression' },
}

function isFilter(value: string): value is AdminFilter {
  return (adminFilters as readonly string[]).includes(value)
}

export function isProcessingTab(value: string): value is ProcessingTab {
  return (processingTabs as readonly string[]).includes(value)
}

export function isAdminFilter(value: string): value is AdminFilter {
  return isFilter(value)
}

function location(section: SettingsSectionId, tab: ProcessingTab = 'thumbnails', filter: AdminFilter = 'all'): SettingsLocation {
  return { section, tab, filter }
}

/**
 * Resolve canonical and legacy Settings hashes into a section plus its tab/filter.
 * Legacy hashes remain navigable without rewriting the URL.
 */
export function parseSettingsHash(rawHash: string): SettingsLocation | null {
  const hash = rawHash.replace(/^#/, '').trim()
  if (!hash) return null
  if (legacyHashes[hash]) return { ...legacyHashes[hash] }
  if (compressionTabs.some(tab => hash === `compression-${tab}` || hash === `compression/${tab}`)) return location('compression')
  if (personalSections.has(hash as SettingsSectionId)) return location(hash as SettingsSectionId)
  if (hash === 'processing') return location('processing', 'thumbnails')
  for (const tab of processingTabs) {
    if (hash === `processing-${tab}` || hash === `processing/${tab}`) return location('processing', tab)
  }
  for (const section of ['workers', 'jobs'] as const) {
    if (hash === section) return location(section, 'thumbnails', 'all')
    for (const filter of adminFilters) {
      if (hash === `${section}-${filter}` || hash === `${section}/${filter}`) return location(section, 'thumbnails', filter)
    }
  }
  if (adminSectionSet.has(hash as SettingsSectionId)) return location(hash as SettingsSectionId)
  return null
}

export function resolveSettingsSection(rawHash: string, options: { isAdmin: boolean; adminReady: boolean }): SettingsSectionId {
  const parsed = parseSettingsHash(rawHash)
  if (!parsed) return 'storage'
  if (!isAdminSection(parsed.section)) return parsed.section
  if (options.isAdmin) return parsed.section
  return options.adminReady ? 'storage' : parsed.section
}

export function settingsSectionHash(section: SettingsSectionId) {
  return `#${section}`
}

export function processingHash(tab: ProcessingTab) {
  return tab === 'thumbnails' ? '#processing' : `#processing-${tab}`
}

export function filteredHash(section: 'workers' | 'jobs', filter: AdminFilter) {
  return filter === 'all' ? `#${section}` : `#${section}-${filter}`
}

export function processingTabsFor(aiAvailable: boolean): readonly ProcessingTab[] {
  return aiAvailable ? processingTabs : processingTabs.filter((tab) => tab === 'thumbnails')
}

export function adminFiltersFor(aiAvailable: boolean): readonly AdminFilter[] {
  return adminFilters.filter((filter) => filter !== 'all' && (aiAvailable || filter !== 'ai'))
}

export function isAdminHash(rawHash: string): boolean {
  const parsed = parseSettingsHash(rawHash)
  return Boolean(parsed && isAdminSection(parsed.section))
}
