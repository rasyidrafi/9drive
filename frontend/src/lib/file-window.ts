export type FileLayout = { columns: number; height: number; gap: number }

export function fileWindow(count: number, { layout, top, viewport }: { layout: FileLayout; top: number; viewport: number }) {
  const { columns, height, gap } = layout
  const stride = height + gap
  const rows = Math.ceil(count / columns)
  // WHY: Keep nearby rows mounted even beyond the grid's first or last row.
  const overscan = Math.max(2, Math.ceil(viewport / stride / 2))
  const firstRow = Math.min(rows - 1, Math.floor(top / stride))
  const start = Math.max(0, firstRow - overscan)
  const end = Math.min(rows, Math.max(start + 1, Math.ceil((top + viewport) / stride) + overscan))
  return { start: start * columns, end: Math.min(count, end * columns), height: Math.max(0, rows * stride - gap) }
}

export function mountedFiles(count: number, { start, end, focused, dragging }: { start: number; end: number; focused: number; dragging: number }) {
  const indices = new Set<number>()
  for (let index = start; index < end; index++) indices.add(index)
  // WHY: Keep keyboard focus and its Tab neighbours mounted during long jumps.
  if (focused >= 0) {
    for (let index = Math.max(0, focused - 1); index <= focused + 1 && index < count; index++) indices.add(index)
  }
  if (dragging >= 0 && dragging < count) indices.add(dragging)
  return [...indices].sort((left, right) => left - right)
}

// WHY: Reflows retain the first visible file and its fractional row offset.
export function anchoredTop({ top, before, after }: { top: number; before: FileLayout; after: FileLayout }) {
  if (top <= 0) return top
  const row = top / (before.height + before.gap)
  const index = Math.floor(row) * before.columns
  return (Math.floor(index / after.columns) + (row % 1)) * (after.height + after.gap)
}
