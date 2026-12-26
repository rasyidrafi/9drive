import { useLayoutEffect, useRef } from 'react'
import { useLayoutCount } from '@/components/ui/layout-counts'

const DEFAULT_LOADING_TILES = 8

export function useGalleryLoadingLayout(
  layoutKey: string | null,
  {
    count,
    leadingDay,
    loading,
    error,
  }: {
    count: number
    leadingDay?: number
    loading: boolean
    error: string | null
  },
) {
  // WHY: A tab change can render the previous feed once before the controller switches.
  const displayedKey = useRef(layoutKey)
  const hasError = (error ?? '') !== ''
  const measured = displayedKey.current === layoutKey && (count > 0 || (!loading && !hasError))
  useLayoutEffect(() => {
    displayedKey.current = layoutKey
  }, [layoutKey])
  const slots = useLayoutCount(layoutKey, {
    resolved: measured ? count : undefined,
    fallback: DEFAULT_LOADING_TILES,
  })
  const firstDay = useLayoutCount(layoutKey === null ? null : `${layoutKey}:day`, {
    resolved: measured ? leadingDay : undefined,
    fallback: slots,
  })

  return { slots, firstDay }
}
