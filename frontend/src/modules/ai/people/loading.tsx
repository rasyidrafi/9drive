import { SettingsToggleRowSkeleton } from '@/modules/settings/settings-toggle-row'
import { PageHeader } from '@/components/drive/PageHeader'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { Bone, EmptySkeleton, LoadingRegion } from '@/components/ui/skeleton'
import './people.css'

export const photoGrid = 'grid grid-cols-2 gap-x-5 gap-y-7 min-[761px]:grid-cols-3 lg:grid-cols-4'
export const peopleGrid = `${photoGrid} xl:grid-cols-5`

export function PeopleSettingsLoading() {
  return (
    <LoadingRegion label="Checking People status…">
      <SettingsToggleRowSkeleton />
    </LoadingRegion>
  )
}
const DEFAULT_SKELETON_COUNT = 5
const MAX_SKELETON_COUNT = 15
const tabSkeletons = [
  { id: 'people', width: 54 },
  { id: 'review', width: 84 },
  { id: 'unassigned', width: 89 },
]

export function PeopleGridLoading({
  kind,
  count = DEFAULT_SKELETON_COUNT,
}: {
  kind: 'people' | 'faces' | 'photos'
  count?: number
}) {
  if (!count) return <EmptySkeleton label={`Loading ${kind}…`} action={false} />
  return (
    <LoadingRegion
      label={`Loading ${kind}…`}
      className={kind === 'photos' ? photoGrid : peopleGrid}
    >
      {Array.from({ length: Math.min(count, MAX_SKELETON_COUNT) }, (_slot, index) => (
        <div key={index}>
          <Bone
            className={kind === 'faces' ? 'aspect-[4/3] rounded-xl' : 'aspect-[16/10] rounded-xl'}
          />
          {kind === 'photos' ? (
            <>
              <div className="mt-1.5 flex h-4 items-center">
                <Bone w="50%" h={10} />
              </div>
              <Bone className="mt-2 size-16 rounded-lg sm:size-20" />
              <Bone className="mt-1" w={56} h={16} />
            </>
          ) : (
            <>
              <div className="mt-2 flex h-5 items-center">
                <Bone w="67%" h={12} />
              </div>
              <div className="flex h-4 items-center">
                <Bone w="40%" h={10} />
              </div>
            </>
          )}
        </div>
      ))}
    </LoadingRegion>
  )
}

export function PeopleLoading() {
  const enabled = useLayoutCount('people-enabled', { fallback: 1 })
  const slots = useLayoutCount('people', { fallback: DEFAULT_SKELETON_COUNT })
  return (
    <div className="people-page">
      <PageHeader
        title="People"
        actions={
          enabled ? (
            <div className="people-header-actions">
              <Bone className="h-[34px] w-[min(232px,49vw)] rounded-full" />
              <Bone w={40} h={40} className="shrink-0" />
            </div>
          ) : undefined
        }
      />
      {enabled ? (
        <>
          <LoadingRegion label="Checking People status…">
            <div className="people-tab-bar">
              <div className="people-tabs">
                {tabSkeletons.map(({ id, width }) => (
                  <span key={id} className="flex h-[42px] items-center max-[760px]:h-[38px]">
                    <Bone w={width} h={14} />
                  </span>
                ))}
              </div>
              <div className="people-tab-options">
                <Bone w={124} h={40} className="rounded-[10px] max-[760px]:hidden" />
              </div>
            </div>
          </LoadingRegion>
          <PeopleGridLoading kind="people" count={slots} />
        </>
      ) : (
        <EmptySkeleton label="Checking People status…" />
      )}
    </div>
  )
}
