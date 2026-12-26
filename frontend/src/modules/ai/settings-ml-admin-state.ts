import { useEffect } from 'react'
import type { AdminExtensionPanel } from '@/admin-extension'

const WORKER_REFRESH_INTERVAL_MS = 30_000

export function useWorkerPolling({
  panel,
  workers,
  builtins,
}: {
  panel: AdminExtensionPanel | null | undefined
  workers: { reload: () => void }
  builtins: { reload: () => void }
}) {
  const refreshWorkers = workers.reload
  const refreshBuiltins = builtins.reload
  useEffect(() => {
    if (panel !== 'processing-ai') return
    function refresh() {
      refreshWorkers()
      refreshBuiltins()
    }
    refresh()
    const timer = window.setInterval(refresh, WORKER_REFRESH_INTERVAL_MS)
    return () => window.clearInterval(timer)
  }, [panel, refreshWorkers, refreshBuiltins])
}
