export type DetailBox = { label: string; score: number; box: [number, number, number, number] }
export type ImageTaskProps = { fileId: string; onBoxes?: (boxes: DetailBox[]) => void }

const colors = ['#99edb9', '#ffd080', '#99d5ff', '#ffabc2', '#d3baff', '#87eee9']
export const boxColor = (index: number) => colors[index % colors.length]

const tagHeightPx = 20
const tagStackGapPx = 2
const tagMaxWidthPx = 190
const tagPaddingPx = 14
const tagCharacterWidthPx = 8

type Tag = { left: number; top: number; width: number }

function placeTag(
  {
    text,
    boxX,
    boxY,
    bottom,
    width,
    height,
  }: {
    text: string
    boxX: number
    boxY: number
    bottom: number
    width: number
    height: number
  },
  placed: Tag[],
): Tag {
  const tagWidth = Math.min(width, tagMaxWidthPx, tagPaddingPx + text.length * tagCharacterWidthPx)
  const left = Math.max(0, Math.min(boxX, width - tagWidth))
  const top = Math.max(0, Math.min(boxY, height - tagHeightPx))
  const end = Math.max(0, Math.min(bottom, height))
  const candidates = [
    top - tagHeightPx,
    top,
    end - tagHeightPx,
    end,
    top + tagHeightPx + tagStackGapPx,
    end - 2 * tagHeightPx - tagStackGapPx,
  ]
  const tagY =
    candidates.find(
      (candidate) =>
        candidate >= 0 &&
        candidate + tagHeightPx <= height &&
        !placed.some(
          (other) =>
            Math.abs(other.top - candidate) < tagHeightPx + 1 &&
            left < other.left + other.width &&
            left + tagWidth > other.left,
        ),
    ) ?? top
  return { left, top: tagY, width: tagWidth }
}

export function layoutBoxes({
  boxes,
  width,
  height,
  aspect,
  zoom,
  pan,
}: {
  boxes: DetailBox[]
  width: number
  height: number
  aspect: number
  zoom: number
  pan: { left: number; top: number }
}) {
  const imageWidth = Math.min(width, height * aspect) * zoom
  const imageHeight = imageWidth / aspect
  const placed: Tag[] = []
  return boxes.flatMap(({ label, box: [minX, minY, maxX, maxY] }, index) => {
    const boxX = (width - imageWidth) / 2 + pan.left + minX * imageWidth
    const boxY = (height - imageHeight) / 2 + pan.top + minY * imageHeight
    const right = boxX + (maxX - minX) * imageWidth
    const bottom = boxY + (maxY - minY) * imageHeight
    if (right <= 0 || bottom <= 0 || boxX >= width || boxY >= height) return []
    const text = `${index + 1} · ${label}`
    const tag = placeTag({ text, boxX, boxY, bottom, width, height }, placed)
    placed.push(tag)
    return [
      {
        index,
        text,
        tag,
        color: boxColor(index),
        left: boxX,
        top: boxY,
        width: right - boxX,
        height: bottom - boxY,
      },
    ]
  })
}
