export type FileLayout = { columns: number; height: number; gap: number }

export function fileWindow(count: number, layout: FileLayout, top: number, viewport: number) {
  const { columns, height, gap } = layout
  const stride = height + gap
  const rows = Math.ceil(count / columns)
  // Keep at least a partial screen on either side, including when the grid
  // starts below a large folder section or the last row is incomplete.
  const overscan = Math.max(2, Math.ceil(viewport / stride / 2))
  const start = Math.max(0, Math.min(rows - 1, Math.floor(top / stride)) - overscan)
  const end = Math.min(rows, Math.max(start + 1, Math.ceil((top + viewport) / stride) + overscan))
  return { start: start * columns, end: Math.min(count, end * columns), height: Math.max(0, rows * stride - gap) }
}

export function mountedFiles(count: number, start: number, end: number, focused: number, dragging: number) {
  const indices = new Set<number>()
  for (let index = start; index < end; index++) indices.add(index)
  // Keep the focused control and its Tab neighbours alive during a long jump.
  if (focused >= 0) {
    for (let i = Math.max(0, focused - 1); i <= focused + 1 && i < count; i++) indices.add(i)
  }
  if (dragging >= 0 && dragging < count) indices.add(dragging)
  return [...indices].sort((a, b) => a - b)
}

// Preserve the first visible file and the fractional position within its row
// when a breakpoint or density change alters the number or height of rows.
export function anchoredTop(top: number, before: FileLayout, after: FileLayout) {
  if (top <= 0) return top
  const row = top / (before.height + before.gap)
  const index = Math.floor(row) * before.columns
  return (Math.floor(index / after.columns) + (row % 1)) * (after.height + after.gap)
}
