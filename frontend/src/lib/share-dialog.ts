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

  function invalidate() {
    session?.abort()
    session = undefined
    clearTimeout(copyTimer)
    copyTimer = undefined
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    async open(file: ShareFile) {
      invalidate()
      const active = session = new AbortController()
      publish({ file, url: '', pending: true, error: '', copied: false, publicUrl: '', makingPublic: false })
      try {
        const url = await createLink(file.id, active.signal)
        update(active, { url, pending: false })
      } catch (error) {
        update(active, { pending: false, error: error instanceof Error ? error.message : 'Failed to create share link' })
      }
    },
    close() {
      invalidate()
      if (state) publish(null)
    },
    async copy(selected: ShareDialog | null) {
      const active = session
      if (!active || state !== selected || !selected?.url) return
      clearTimeout(copyTimer)
      update(active, { error: '', copied: false })
      try {
        await copyLink(selected.url)
        if (session !== active) return
        update(active, { copied: true })
        clearTimeout(copyTimer)
        copyTimer = setTimeout(() => update(active, { copied: false }), 1600)
      } catch {
        update(active, { error: 'Could not copy the link. Select the link and copy it manually.' })
      }
    },
    async makePublic(selected: ShareDialog | null) {
      const active = session
      if (!active || state !== selected || !selected?.url || selected.publicUrl || selected.makingPublic) return
      update(active, { makingPublic: true, error: '' })
      try {
        const url = await createPublicLink(selected.file.id, active.signal)
        if (session !== active) return
        if (!url) throw new Error('Google Drive made the file public but did not return a link.')
        update(active, { publicUrl: url })
        try {
          await copyLink(url)
        } catch {
          update(active, { error: 'The file is public. Select the Google Drive link and copy it manually.' })
        }
      } catch (error) {
        update(active, { error: error instanceof Error ? error.message : 'Failed to update Google Drive permission' })
      } finally {
        update(active, { makingPublic: false })
      }
    },
  }
}
