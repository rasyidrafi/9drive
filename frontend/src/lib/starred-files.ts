const starBatchSize = 100

export const emptyStarState = {
  stars: null as ReadonlySet<string> | null,
  loading: false,
  saving: false,
  saveFailed: false,
  migrationFailed: false,
  error: '',
}

type StarDependencies = {
  currentUserId: () => string | undefined
  read: () => Promise<string[]>
  write: (fileIds: string[], starred: boolean) => Promise<number>
  storage: Pick<Storage, 'getItem' | 'setItem' | 'removeItem'>
  lock?: (key: string, task: () => Promise<void>) => Promise<void>
}

function legacyIds(raw: string) {
  try {
    const value: unknown = JSON.parse(raw)
    if (!Array.isArray(value)) return null
    const ids = value.flatMap((id: unknown) => typeof id === 'string' ? [id.trim()] : [])
    return [...new Set(ids.filter((id) => id.length > 0 && id.length <= 191))]
  } catch {
    return null
  }
}

export const legacyStarKey = (userId: string) => `9drive:stars:${userId}`

export function createStarStore(userId: string, { currentUserId, read, write, storage, lock }: StarDependencies) {
  const legacyKey = legacyStarKey(userId)
  const listeners = new Set<() => void>()
  let state = { ...emptyStarState, loading: true }
  let reloading: Promise<void> | undefined
  let queuedReload: Promise<void> | undefined
  let saving: Promise<boolean> | undefined

  function update(change: Partial<typeof state>) {
    state = { ...state, ...change }
    listeners.forEach((listener) => listener())
  }

  function assertAccount() {
    if (currentUserId() !== userId) throw new Error('Your account changed. Reload to view your stars.')
  }

  async function readStars() {
    assertAccount()
    const ids = await read()
    assertAccount()
    return new Set(ids)
  }

  function retainLegacy(raw: string, remaining: string[]) {
    assertAccount()
    const current = storage.getItem(legacyKey)
    if (current === null) return
    if (current !== raw) throw new Error('Legacy stars changed during import.')
    if (remaining.length === 0) storage.removeItem(legacyKey)
    else {
      const next = JSON.stringify(remaining)
      if (next !== raw) storage.setItem(legacyKey, next)
    }
  }

  async function migrate(stars: Set<string>) {
    let failed = false
    try {
      const raw = storage.getItem(legacyKey)
      const ids = raw === null ? null : legacyIds(raw)
      if (raw === null || !ids) return { stars, failed }

      const confirmed = new Set(stars)
      const missing = ids.filter((id) => !confirmed.has(id))
      if (missing.length) {
        try {
          for (let i = 0; i < missing.length; i += starBatchSize) {
            assertAccount()
            const batch = missing.slice(i, i + starBatchSize)
            // A full update count identifies every ID; a partial count identifies none.
            if (await write(batch, true) === batch.length) batch.forEach((id) => confirmed.add(id))
          }
        } catch {
          assertAccount()
          failed = true
        }
        try {
          stars = await readStars()
          stars.forEach((id) => confirmed.add(id))
        } catch {
          assertAccount()
          failed = true
          stars = confirmed
        }
      }

      // Both endpoints skip trashed files. Keep those IDs for a later restore,
      // but never replay an ID once its star was confirmed.
      retainLegacy(raw, ids.filter((id) => !confirmed.has(id)))
    } catch {
      assertAccount()
      failed = true
    }
    return { stars, failed }
  }

  async function load() {
    update({ loading: true, saveFailed: false, error: '' })
    try {
      const readAndMigrate = async () => {
        const { stars, failed } = await migrate(await readStars())
        update({ stars, migrationFailed: failed, error: failed ? 'Could not finish importing stars from this device. You can retry the import.' : '' })
      }
      if (lock) await lock(legacyKey, readAndMigrate)
      else await readAndMigrate()
    } catch {
      update({ error: 'Could not load your stars.' })
    } finally {
      update({ loading: false })
    }
  }

  function reload(): Promise<void> {
    if (reloading) return reloading
    if (saving) return saving.then(reload)
    reloading = load().finally(() => { reloading = undefined })
    return reloading
  }

  function revalidate(): Promise<void> {
    if (!reloading) return reload()
    // Restore may finish after the active load already skipped that file.
    queuedReload ??= reloading.then(() => {
      queuedReload = undefined
      return reload()
    })
    return queuedReload
  }

  async function save(id: string, current: ReadonlySet<string>) {
    const starred = !current.has(id)
    update({ saving: true, saveFailed: false, error: '' })
    try {
      const apply = async () => {
        assertAccount()
        if (!starred) {
          // A failed storage checkpoint must not cause a deliberate unstar to replay.
          const raw = storage.getItem(legacyKey)
          const ids = raw === null ? null : legacyIds(raw)
          if (raw !== null && ids?.includes(id)) retainLegacy(raw, ids.filter((other) => other !== id))
        }
        const count = await write([id], starred)
        assertAccount()
        if (count === 0) {
          const stars = await readStars()
          update({ stars })
          if (stars.has(id) !== starred) throw new Error('File is not eligible to be starred.')
        } else {
          const stars = new Set(current)
          if (starred) stars.add(id)
          else stars.delete(id)
          update({ stars })
        }
      }
      if (!starred && lock) await lock(legacyKey, apply)
      else await apply()
      return true
    } catch {
      update({ saveFailed: true, error: starred ? 'Could not star this file.' : 'Could not remove this star.' })
      return false
    } finally {
      update({ saving: false })
    }
  }

  function toggleStar(id: string): Promise<boolean> {
    if (!state.stars || state.loading || state.saving || reloading || saving) return Promise.resolve(false)
    saving = save(id, state.stars).finally(() => { saving = undefined })
    return saving
  }

  return {
    getSnapshot: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    reload,
    revalidate,
    toggleStar,
  }
}
