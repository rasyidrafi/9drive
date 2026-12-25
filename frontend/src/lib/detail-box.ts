export type DetailBox = { label: string; score: number; box: [number, number, number, number] }
export type ImageTaskProps = { fileId: string; onBoxes?: (boxes: DetailBox[]) => void }
