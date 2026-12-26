export const taskNames = {
  'image.classification': 'Image classification',
  'image.embedding': 'Image embedding',
  'image.object_detection': 'Object detection',
  'image.ocr': 'Text recognition (OCR)',
  'image.caption': 'Image caption',
  'face.analysis': 'Face analysis',
}

export type Task = keyof typeof taskNames
const taskLabels = new Map<string, string>(Object.entries(taskNames))

export function taskName(task: Task): string {
  return taskLabels.get(task) ?? task
}
