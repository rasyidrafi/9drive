import {
  Activity,
  Archive,
  ArrowUpCircle,
  Images,
  KeyRound,
  ListChecks,
  Server,
} from 'lucide-react'
import {
  adminFilterLabels,
  parseSettingsHash,
  processingTabLabels,
  type AdminFilter,
  type ProcessingTab,
} from './navigation'

export const adminSections = [
  { id: 'google-oauth', label: 'Google OAuth', icon: KeyRound },
  { id: 'processing', label: 'Processing', icon: Images },
  { id: 'workers', label: 'Workers', icon: Server },
  { id: 'jobs', label: 'Jobs', icon: ListChecks },
  { id: 'system-health', label: 'System health', icon: Activity },
  { id: 'system-update', label: 'System update', icon: ArrowUpCircle },
  { id: 'database', label: 'Backup & restore', icon: Archive },
]

export function adminSectionId(hash: string) {
  return parseSettingsHash(hash.startsWith('#') ? hash : `#${hash}`)?.section ?? undefined
}

const adminFilterLabelMap = new Map(Object.entries(adminFilterLabels))
const processingTabLabelMap = new Map(Object.entries(processingTabLabels))

export function adminFilterLabel(filter: AdminFilter) {
  return adminFilterLabelMap.get(filter) ?? filter
}

export function processingTabLabel(tab: ProcessingTab) {
  return processingTabLabelMap.get(tab) ?? tab
}
