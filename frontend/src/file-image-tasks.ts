/** Core placeholder: image-task details only ship in the optional AI build. */
export function isImageFile(_file: { mimeType?: string | null; kind?: string | null } | null | undefined): boolean {
  return false
}

export function FileImageTasks(_props: { fileId: string }) {
  return null
}
