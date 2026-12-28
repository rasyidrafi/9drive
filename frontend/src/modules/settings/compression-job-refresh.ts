import { useEffect } from 'react'
import { usePanelActive } from './settings-panel'
import type { useCompressionOverview } from './compression-settings-overview'

const REPORT_REFRESH_MS = 15_000
const changingStatuses = new Set(['waiting', 'queued', 'leased', 'validating'])

export function useJobRefresh(overview: ReturnType<typeof useCompressionOverview>, retrying: boolean) {
  const { reload, readBlocked, paginating, data } = overview
  const active = usePanelActive() && data?.jobs.some(job => changingStatuses.has(job.status))
  useEffect(() => {
    if (!active || readBlocked || paginating || retrying) return
    const timer = window.setInterval(() => {
      if (!document.hidden) reload()
    }, REPORT_REFRESH_MS)
    return () => window.clearInterval(timer)
  }, [active, readBlocked, paginating, retrying, reload])
}
