export const adminSection: { id: string; label: string; icon: import('lucide-react').LucideIcon; anchors: string[] } | null = null

export type AdminExtensionPanel = 'processing-ai' | 'processing-index' | 'workers-ai' | 'jobs-ai'
export type AdminExtensionProps = { panel?: AdminExtensionPanel | null }

// Vite resolves this slot to the optional implementation only in AI builds.
export function AdminExtension(_props: AdminExtensionProps) {
  return null
}
