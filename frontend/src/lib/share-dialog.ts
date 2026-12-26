type ShareFile = { id: string; name: string; accountProvider?: string }

type ShareDialog = {
  file: ShareFile
  url: string
  pending: boolean
  error: string
  copied: boolean
  publicUrl: string
  makingPublic: boolean
}

type ShareDependencies = {
  createLink: (id: string, signal: AbortSignal) => Promise<string>
  createPublicLink: (id: string, signal: AbortSignal) => Promise<string | undefined>
  copyLink: (url: string) => Promise<void>
}

const COPY_FEEDBACK_DURATION_MS = 1600

type ShareOperation = {
  isCurrent: () => boolean
  update: (change: Partial<ShareDialog>) => void
}

async function loadShareLink({ requestLink, update }: {
  requestLink: () => Promise<string>
  update: ShareOperation['update']
}) {
  try {
    const url = await requestLink()
    update({ url, pending: false })
  } catch (error) {
    update({ pending: false, error: error instanceof Error ? error.message : 'Failed to create share link' })
  }
}

function pendingShare(file: ShareFile): ShareDialog {
  return { file, url: '', pending: true, error: '', copied: false, publicUrl: '', makingPublic: false }
}

async function copyShareLink({ url, copyLink, isCurrent, update, showCopied }: ShareOperation & {
  url: string
  copyLink: ShareDependencies['copyLink']
  showCopied: () => void
}) {
  update({ error: '', copied: false })
  try {
    await copyLink(url)
    if (isCurrent()) showCopied()
  } catch {
    update({ error: 'Could not copy the link. Select the link and copy it manually.' })
  }
}

async function publishGoogleDriveLink({ requestLink, copyLink, isCurrent, update }: ShareOperation & {
  requestLink: () => Promise<string | undefined>
  copyLink: ShareDependencies['copyLink']
}) {
  update({ makingPublic: true, error: '' })
  try {
    const url = await requestLink()
    if (!isCurrent()) return
    if (url == null || url === '') throw new Error('Google Drive made the file public but did not return a link.')
    update({ publicUrl: url })
    try {
      await copyLink(url)
    } catch {
      update({ error: 'The file is public. Select the Google Drive link and copy it manually.' })
    }
  } catch (error) {
    update({ error: error instanceof Error ? error.message : 'Failed to update Google Drive permission' })
  } finally {
    update({ makingPublic: false })
  }
}

function hasShareLink(selected: ShareDialog | null): selected is ShareDialog {
  return selected !== null && selected.url !== ''
}

function subscribeToDialog(listeners: Set<() => void>, listener: () => void) {
  listeners.add(listener)
  return () => { listeners.delete(listener) }
}

export function createShareDialog({ createLink, createPublicLink, copyLink }: ShareDependencies) {
  let state: ShareDialog | null = null
  let session: AbortController | undefined
  let copyTimer: ReturnType<typeof setTimeout> | undefined
  const listeners = new Set<() => void>()

  function publish(next: ShareDialog | null) {
    state = next
    listeners.forEach((listener) => listener())
  }

  function update(active: AbortController, change: Partial<ShareDialog>) {
    if (session === active && state) publish({ ...state, ...change })
  }

  const operation = (active: AbortController): ShareOperation => ({ isCurrent: () => session === active, update: (change) => update(active, change) })

  function invalidate() {
    session?.abort()
    session = undefined
    clearTimeout(copyTimer)
    copyTimer = undefined
  }

  return {
    getSnapshot: () => state,
    subscribe: (listener: () => void) => subscribeToDialog(listeners, listener),
    async open(file: ShareFile) {
      invalidate()
      const active = session = new AbortController()
      publish(pendingShare(file))
      await loadShareLink({ ...operation(active), requestLink: () => createLink(file.id, active.signal) })
    },
    close() {
      invalidate()
      if (state) publish(null)
    },
    async copy(selected: ShareDialog | null) {
      const active = session
      if (!active || state !== selected || !hasShareLink(selected)) return
      clearTimeout(copyTimer)
      await copyShareLink({ ...operation(active), url: selected.url, copyLink, showCopied: () => {
        update(active, { copied: true })
        clearTimeout(copyTimer)
        copyTimer = setTimeout(() => update(active, { copied: false }), COPY_FEEDBACK_DURATION_MS)
      } })
    },
    async makePublic(selected: ShareDialog | null) {
      const active = session
      if (!active || state !== selected || !hasShareLink(selected) || selected.publicUrl !== '' || selected.makingPublic) return
      await publishGoogleDriveLink({ ...operation(active), copyLink, requestLink: () => createPublicLink(selected.file.id, active.signal) })
    },
  }
}
