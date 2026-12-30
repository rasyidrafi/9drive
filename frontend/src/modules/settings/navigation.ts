export const adminFilters = ['all', 'thumbnails', 'compression', 'ai'] as const
export type AdminFilter = (typeof adminFilters)[number]

export const adminFilterLabels: Record<AdminFilter, string> = {
  all: 'All',
  thumbnails: 'Thumbnails',
  compression: 'Compression',
  ai: 'AI',
}

export const processingTabs = ['thumbnails', 'compression', 'ai', 'index'] as const
export type ProcessingTab = (typeof processingTabs)[number]

export const processingTabLabels: Record<ProcessingTab, string> = {
  thumbnails: 'Thumbnails',
  compression: 'Compression',
  ai: 'AI features',
  index: 'Index & people',
}

export const processingAiTabs = ['settings', 'profiles'] as const
export type ProcessingAiTab = (typeof processingAiTabs)[number]

export function processingAiHash(tab: ProcessingAiTab) {
  return tab === 'settings' ? '#processing-ai' : `#processing-ai-${tab}`
}

export function processingAiTabForHash(rawHash: string): ProcessingAiTab {
  const hash = rawHash.replace(/^#/, '').trim()
  return processingAiTabs.find(tab => processingAiHash(tab) === `#${hash}`) ?? 'settings'
}

export const thumbnailsTabs = ['settings', 'history'] as const
export type ThumbnailsTab = (typeof thumbnailsTabs)[number]

export function thumbnailsHash(tab: ThumbnailsTab) {
  return tab === 'settings' ? '#processing' : '#processing-history'
}

export function thumbnailsTabForHash(rawHash: string): ThumbnailsTab {
  return rawHash.replace(/^#/, '').trim() === 'processing-history' ? 'history' : 'settings'
}

export const compressionTabs = ['settings', 'review', 'history'] as const
export type CompressionTab = (typeof compressionTabs)[number]
export function compressionTabLabel(tab: CompressionTab): string {
  switch (tab) {
    case 'settings': return 'Settings'
    case 'review': return 'Review'
    case 'history': return 'History'
  }
}

export function compressionHash(tab: CompressionTab) {
  return tab === 'settings' ? '#compression' : `#compression-${tab}`
}

export function compressionTabForHash(rawHash: string): CompressionTab {
  const hash = rawHash.replace(/^#/, '').trim()
  return (
    compressionTabs.find((tab) => hash === `compression-${tab}` || hash === `compression/${tab}`) ??
    'settings'
  )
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

const legacyHashes = new Map<string, SettingsLocation>(
  Object.entries({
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
  }),
)

function isFilter(value: string): value is AdminFilter {
  return (adminFilters as readonly string[]).includes(value)
}

export function isProcessingTab(value: string): value is ProcessingTab {
  return (processingTabs as readonly string[]).includes(value)
}

export function isAdminFilter(value: string): value is AdminFilter {
  return isFilter(value)
}

type LocationOptions = {
  section: SettingsSectionId
  tab?: ProcessingTab
  filter?: AdminFilter
}

function location({
  section,
  tab = 'thumbnails',
  filter = 'all',
}: LocationOptions): SettingsLocation {
  return { section, tab, filter }
}

function matchesTab(hash: string, { prefix, value }: { prefix: string; value: string }): boolean {
  return hash === `${prefix}-${value}` || hash === `${prefix}/${value}`
}

function processingLocation(hash: string): SettingsLocation | null {
  if (hash === 'processing' || hash === 'processing-history') return location({ section: 'processing' })
  if (processingAiTabForHash(hash) !== 'settings') return location({ section: 'processing', tab: 'ai' })
  const tab = processingTabs.find((candidate) =>
    matchesTab(hash, { prefix: 'processing', value: candidate }),
  )
  return tab ? location({ section: 'processing', tab }) : null
}

function filteredLocation(hash: string): SettingsLocation | null {
  for (const section of ['workers', 'jobs'] as const) {
    if (hash === section) return location({ section })
    const filter = adminFilters.find((candidate) =>
      matchesTab(hash, { prefix: section, value: candidate }),
    )
    if (filter) return location({ section, filter })
  }
  return null
}

function adminHashLocation(hash: string): SettingsLocation | null {
  const processing = processingLocation(hash)
  if (processing) return processing
  const filtered = filteredLocation(hash)
  if (filtered) return filtered
  return adminSectionSet.has(hash as SettingsSectionId)
    ? location({ section: hash as SettingsSectionId })
    : null
}

export function parseSettingsHash(rawHash: string): SettingsLocation | null {
  const hash = rawHash.replace(/^#/, '').trim()
  if (!hash) return null
  const legacy = legacyHashes.get(hash)
  if (legacy) return { ...legacy }
  if (hash === 'compression' || compressionTabs.some((tab) => matchesTab(hash, { prefix: 'compression', value: tab }))) {
    return location({ section: 'compression', tab: 'compression' })
  }
  if (personalSections.has(hash as SettingsSectionId)) {
    return location({ section: hash as SettingsSectionId })
  }
  return adminHashLocation(hash)
}

export function resolveSettingsSection(
  rawHash: string,
  options: { isAdmin: boolean; adminReady: boolean },
): SettingsSectionId {
  const parsed = parseSettingsHash(rawHash)
  if (!parsed) return 'storage'
  if (parsed.tab === 'compression') return options.isAdmin ? 'processing' : 'compression'
  if (parsed.section === 'workers' && options.adminReady) return 'workers'
  if (!isAdminSection(parsed.section)) return parsed.section
  if (options.isAdmin) return parsed.section
  return options.adminReady ? 'storage' : parsed.section
}

export function settingsSectionHash(section: SettingsSectionId) {
  return `#${section}`
}

export function processingHash(tab: ProcessingTab) {
  if (tab === 'compression') return compressionHash('settings')
  return tab === 'thumbnails' ? '#processing' : `#processing-${tab}`
}

const lastProcessingHash = new Map<ProcessingTab, string>()

// WHY: Main-tab links preserve each tab's subtab so switching tabs and back does not reset to Settings.
function rememberedProcessingTab(parsed: SettingsLocation): ProcessingTab | null {
  if (parsed.section === 'compression') return 'compression'
  if (parsed.section !== 'processing') return null
  return parsed.tab
}

function rememberedProcessingHash(tab: ProcessingTab, hash: string): string {
  switch (tab) {
    case 'thumbnails': return thumbnailsHash(thumbnailsTabForHash(hash))
    case 'compression': return compressionHash(compressionTabForHash(hash))
    case 'ai': return processingAiHash(processingAiTabForHash(hash))
    case 'index': return '#processing-index'
  }
}

export function rememberProcessingHash(rawHash: string) {
  const hash = rawHash.replace(/^#/, '').trim()
  const parsed = parseSettingsHash(hash)
  if (parsed === null) return
  const tab = rememberedProcessingTab(parsed)
  if (tab === null) return
  lastProcessingHash.set(tab, rememberedProcessingHash(tab, hash))
}

export function processingTabHref(tab: ProcessingTab) {
  return lastProcessingHash.get(tab) ?? processingHash(tab)
}

export function filteredHash(section: 'workers' | 'jobs', filter: AdminFilter) {
  return filter === 'all' ? `#${section}` : `#${section}-${filter}`
}

export function processingTabsFor(aiAvailable: boolean): readonly ProcessingTab[] {
  return aiAvailable ? processingTabs : processingTabs.filter((tab) => tab === 'thumbnails' || tab === 'compression')
}

export function adminFiltersFor(
  aiAvailable: boolean,
  options: { includeAll?: boolean } = {},
): readonly AdminFilter[] {
  return adminFilters.filter(
    (filter) =>
      (aiAvailable || filter !== 'ai') && (options.includeAll === true || filter !== 'all'),
  )
}

export function isAdminHash(rawHash: string): boolean {
  const parsed = parseSettingsHash(rawHash)
  return Boolean(parsed && isAdminSection(parsed.section))
}
