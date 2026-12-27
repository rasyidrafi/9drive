import { useLayoutCount } from '@/components/ui/layout-counts'

const DEFAULT_LOADING_TILES = 8

export function useGalleryLoadingLayout(
  layoutKey: string | null,
  {
    count,
    leadingDay,
    loading,
    error,
    matchesParams,
  }: {
    count: number
    leadingDay?: number
    loading: boolean
    error: string | null
    matchesParams: boolean
  },
) {
  // WHY: A tab change can render the previous feed once before the controller switches.
  const hasError = (error ?? '') !== ''
  const measured = matchesParams && (count > 0 || (!loading && !hasError))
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
