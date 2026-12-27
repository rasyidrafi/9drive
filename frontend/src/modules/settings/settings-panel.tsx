import { Activity, createContext, useContext, useState, type ReactNode } from 'react'

const PanelActive = createContext(true)

// DESIGN: Keep requests and drafts above Activity: React disconnects effects when a panel hides.
export function SettingsPanel({ active, children }: { active: boolean; children: ReactNode }) {
  const visited = useVisited(active)
  if (!visited) return null
  return <PanelActive.Provider value={active}>{children}</PanelActive.Provider>
}

export function usePanelActive() {
  return useContext(PanelActive)
}

export function PanelContent({ children }: { children: ReactNode }) {
  const active = usePanelActive()
  return <Activity mode={active ? 'visible' : 'hidden'}>{children}</Activity>
}

export function useVisited(active: boolean) {
  const [visited, setVisited] = useState(active)
  if (!visited && active) setVisited(true)
  return active || visited
}

// WHY: A one-time enrollment token must not reappear when a worker tab is restored.
export function useVisibleToken<T>() {
  const active = usePanelActive()
  const [value, setValue] = useState<T | null>(null)
  if (!active && value !== null) setValue(null)
  return [value, setValue] as const
}
