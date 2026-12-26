export function isFileDrag(transfer: DataTransfer | null) {
  return !!transfer?.types.includes('Files')
}

export function containsDirectory(transfer: DataTransfer) {
  return Array.from(transfer.items).some(item =>
    item.kind === 'file' && typeof item.webkitGetAsEntry === 'function' && item.webkitGetAsEntry()?.isDirectory === true,
  )
}

export function fileSelectionError(files: readonly File[], mediaOnly: boolean) {
  if (!files.length) return 'No files were found. Try choosing files from your device.'
  if (files.some(file => !file.size)) return 'Empty files cannot be uploaded. Remove them and try again.'
  if (mediaOnly && files.some(file => !/^(image|video)\//i.test(file.type) && (file.type !== '' || !/\.(heic|heif|avif)$/i.test(file.name)))) {
    return 'Gallery accepts only photos and videos. Nothing was uploaded. Use My drive for other files.'
  }
  return null
}

type FileDropOptions = {
  target: Window
  show: (active: boolean) => void
  onDrop: (transfer: DataTransfer) => void
}

export function listenForFileDrops({ target, show, onDrop }: FileDropOptions) {
  let depth = 0
  function reset() {
    depth = 0
    show(false)
  }
  function handle(event: DragEvent) {
    const transfer = event.dataTransfer
    if (!transfer || !isFileDrag(transfer)) return
    if (target.document.querySelector('dialog[open]')) return reset()
    event.preventDefault()
    event.stopPropagation()
    if (event.type === 'drop') {
      reset()
      onDrop(transfer)
      return
    }
    if (event.type === 'dragenter') depth++
    transfer.dropEffect = 'copy'
    show(true)
  }
  function leave(event: DragEvent) {
    depth = Math.max(0, depth - 1)
    if (!depth && !event.relatedTarget) reset()
  }
  function escape(event: KeyboardEvent) { if (event.key === 'Escape') reset() }
  const controller = new AbortController()
  const options = { capture: true, signal: controller.signal }
  target.addEventListener('dragenter', handle, options)
  target.addEventListener('dragover', handle, options)
  target.addEventListener('drop', handle, options)
  target.addEventListener('dragleave', leave, options)
  target.addEventListener('dragend', reset, options)
  target.addEventListener('blur', reset, { signal: controller.signal })
  target.addEventListener('keydown', escape, options)
  return () => controller.abort()
}
