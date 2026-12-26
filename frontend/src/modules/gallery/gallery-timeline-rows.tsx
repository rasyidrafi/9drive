import { timelineDayGap, timelineRow, type timelineLayout, type timelineWindow, type TimelineData } from '@/lib/gallery-virtualization'
import { GalleryTile } from './gallery-tile'

type GalleryTimelineRowsProps = {
  data: TimelineData; layout: ReturnType<typeof timelineLayout>; slices: ReturnType<typeof timelineWindow>; shift: number
  selectedIds: ReadonlySet<string>; atLimit: boolean; openPreview: (id: string) => void; toggle: (id: string, shift: boolean) => void
}

export function GalleryTimelineRows({ data, layout, slices, shift, selectedIds, atLimit, openPreview, toggle }: GalleryTimelineRowsProps) {
  return <>
    {slices.map(({ dayIndex, rows }) => {
      const day = data.days.at(dayIndex)
      if (!day) return null
      const top = layout.dayTop(dayIndex) + timelineDayGap
      return (
        <section key={data.items[day.start].file.id} className="gallery-day" aria-label={day.label}
          style={{ top: top - shift, height: layout.dayTop(dayIndex + 1) - top }}>
          <h2><time dateTime={day.day === 'unknown-date' ? undefined : day.day}>{day.label}</time></h2>
          {rows.map((rowIndex) => {
            const row = timelineRow(layout, { dayIndex, rowIndex })
            return (
              <div key={data.items[row.start].file.id} className="gallery-grid" style={{ top: row.top - top }}>
                {data.items.slice(row.start, row.end).map((item, column) => (
                  <GalleryTile key={item.file.id} item={item} index={row.start + column} checked={selectedIds.has(item.file.id)}
                    atLimit={atLimit} onPreview={openPreview} onToggle={toggle} />
                ))}
              </div>
            )
          })}
        </section>
      )
    })}
  </>
}
