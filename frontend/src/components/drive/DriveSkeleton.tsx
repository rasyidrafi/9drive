import { Bone, LoadingRegion } from '@/components/ui/skeleton'

const listSlots = 12
const gridSlots = 24
const skeletonSlots = Array.from({ length: gridSlots }, (_unused, slot) => ({
  id: `placeholder-${slot + 1}`,
  nameWidth: slot % 2 ? '58%' : '74%',
}))

export function DriveSkeleton({ label, folders = false, list = false, count, scale }: {
  label: string; folders?: boolean; list?: boolean; count: number; scale: string
}) {
  return <LoadingRegion label={label}>
    <div className={folders ? 'folio-folders' : list ? 'folio-files folio-list' : 'folio-files'} data-scale={scale}>
      {skeletonSlots.slice(0, Math.max(0, Math.min(count, list ? listSlots : gridSlots))).map(({ id, nameWidth }) => (
        <div className="folio-item" key={id}>
          <span className="folio-open">
            <Bone className={folders ? 'folio-folder-art' : 'folio-thumb'} />
            <span className="folio-details">
              {!folders && <Bone className="folio-type" />}
              <span className="folio-name">
                <b><Bone w={nameWidth} h={12} /></b>
                <small><Bone w="65%" h={10} /></small>
              </span>
            </span>
          </span>
          {list && <><Bone className="folio-select" /><span className="folio-shortcuts"><Bone w={64} h={15} /></span></>}
          <span className="folio-more"><Bone w={16} h={4} /></span>
        </div>
      ))}
    </div>
  </LoadingRegion>
}
