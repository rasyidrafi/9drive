export type DetailBox = { label: string; score: number; box: [number, number, number, number] }
export type ImageTaskProps = { fileId: string; onBoxes?: (boxes: DetailBox[]) => void }

const colors = ['#99edb9', '#ffd080', '#99d5ff', '#ffabc2', '#d3baff', '#87eee9']
export const boxColor = (index: number) => colors[index % colors.length]

// Work in screen pixels so labels stay readable at every zoom level.
export function layoutBoxes(boxes: DetailBox[], width: number, height: number, aspect: number,
  zoom: number, pan: { x: number; y: number }) {
  const w = Math.min(width, height * aspect) * zoom
  const h = w / aspect
  const placed: { x: number; y: number; width: number }[] = []
  return boxes.flatMap(({ label, box: [l, t, r, b] }, index) => {
    const x = (width - w) / 2 + pan.x + l * w
    const y = (height - h) / 2 + pan.y + t * h
    const right = x + (r - l) * w
    const bottom = y + (b - t) * h
    if (right <= 0 || bottom <= 0 || x >= width || y >= height) return []
    const text = `${index + 1} · ${label}`
    const tagWidth = Math.min(width, 190, 14 + text.length * 8)
    const left = Math.max(0, Math.min(x, width - tagWidth))
    const top = Math.max(0, Math.min(y, height - 20))
    const end = Math.max(0, Math.min(bottom, height))
    // Prefer a corner on the same outline before stacking overlapping detections.
    const candidates = [top - 20, top, end - 20, end, top + 22, end - 42]
    const tagY = candidates.find(v => v >= 0 && v + 20 <= height && !placed.some(p =>
      Math.abs(p.y - v) < 21 && left < p.x + p.width && left + tagWidth > p.x)) ?? top
    const tag = { x: left, y: tagY, width: tagWidth }
    placed.push(tag)
    return [{ index, text, tag, color: boxColor(index), x, y, width: right - x, height: bottom - y }]
  })
}
