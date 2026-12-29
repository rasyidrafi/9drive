import { useSearchParams } from 'react-router'
import { SettingsToggleRowSkeleton } from '@/modules/settings/settings-toggle-row'
import { PageHeader } from '@/components/drive/PageHeader'
import { useLayoutCount } from '@/components/ui/layout-counts'
import { Bone, EmptySkeleton, Lines, LoadingRegion } from '@/components/ui/skeleton'
import './album.css'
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
  { id: 'ignored', width: 55 },
]

function PeopleGridBones({ count }: { count: number }) {
  return Array.from({ length: Math.min(count, MAX_SKELETON_COUNT) }, (_slot, index) => (
    <div key={index}>
      <Bone className="aspect-square rounded-xl" />
      <div className="mt-2 flex h-5 items-center"><Bone w="67%" h={12} /></div>
      <div className="flex h-4 items-center"><Bone w="40%" h={10} /></div>
    </div>
  ))
}

export function PeopleGridLoading({ kind, count = DEFAULT_SKELETON_COUNT }: { kind: 'people' | 'faces'; count?: number }) {
  if (!count) return <EmptySkeleton label={`Loading ${kind}…`} action={false} />
  return <LoadingRegion label={`Loading ${kind}…`} className={peopleGrid}><PeopleGridBones count={count} /></LoadingRegion>
}

const ALBUM_SKELETON_COUNT = 4
const albumTabSkeletons = [{ id: 'media', width: 76 }, { id: 'frames', width: 118 }]

function AlbumContentBones({ frames, count = ALBUM_SKELETON_COUNT }: { frames: boolean; count?: number }) {
  const slots = Array.from({ length: Math.min(count, ALBUM_SKELETON_COUNT) }, (_slot, index) => index)
  if (frames) return (
    <div className="folio-files" data-scale="md">
      {slots.map(slot => <div key={slot} className="folio-item">
        <div className="folio-thumb"><Bone className="size-full" /></div>
        <div className="folio-details"><Bone w={18} h={18} /><Lines /></div>
      </div>)}
    </div>
  )
  return <div className="album-days">
    <div className="album-grid">
      {slots.map(slot => <div key={slot} className="album-tile aspect-square"><Bone className="size-full" /></div>)}
    </div>
  </div>
}

export function AlbumContentLoading({ frames, total }: { frames: boolean; total?: number }) {
  return <LoadingRegion label={frames ? 'Loading face frames…' : 'Loading media…'}>
    <AlbumContentBones frames={frames} count={total} />
  </LoadingRegion>
}

function PersonAlbumBones({ frames }: { frames: boolean }) {
  return <>
    <header className="mb-6 flex items-center gap-4">
      <Bone className="size-20 shrink-0 rounded-full sm:size-24" />
      <div className="min-w-0 flex-1">
        <div className="flex h-10 items-center gap-1">
          <Bone className="h-7 w-40 max-w-full" />
          <Bone w={24} h={24} className="shrink-0" />
        </div>
        <div className="flex h-5 items-center"><Bone w={82} h={12} /></div>
      </div>
      <Bone w={40} h={40} className="shrink-0" />
    </header>
    <div className="people-tabs album-tabs">
      {albumTabSkeletons.map(({ id, width }) => <span key={id} className="flex h-[42px] items-center max-[760px]:h-[38px]">
        <Bone w={width} h={14} />
      </span>)}
    </div>
    {frames && <div className="folio-selection"><Bone w={16} h={16} /><Bone w={54} h={12} /></div>}
    <AlbumContentBones frames={frames} />
  </>
}

export function PersonAlbumLoading({ frames }: { frames: boolean }) {
  return <LoadingRegion label="Loading person details…"><PersonAlbumBones frames={frames} /></LoadingRegion>
}

function PeopleDetailLoading({ frames }: { frames: boolean }) {
  return <div className="people-page">
    <LoadingRegion label="Loading person details…">
      <div className="mb-5 flex items-center justify-between gap-3">
        <div className="folio-path"><Bone w={113} h={18} /></div>
        <Bone w={40} h={40} className="mt-[15px]" />
      </div>
      <PersonAlbumBones frames={frames} />
    </LoadingRegion>
  </div>
}

export function PeopleRouteLoading() {
  const [params] = useSearchParams()
  const isDetail = ['identityId', 'clusterId'].some(key => (params.get(key) ?? '') !== '')
  return isDetail ? <PeopleDetailLoading frames={params.get('frames') === '1'} /> : <PeopleLoading />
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
          <LoadingRegion label="Loading people…">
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
            <div className="my-3 flex flex-wrap gap-3">
              <Bone w={156} h={38} /><Bone w={145} h={38} />
            </div>
            <div className={peopleGrid}><PeopleGridBones count={slots || DEFAULT_SKELETON_COUNT} /></div>
          </LoadingRegion>
        </>
      ) : (
        <EmptySkeleton label="Checking People status…" />
      )}
    </div>
  )
}
