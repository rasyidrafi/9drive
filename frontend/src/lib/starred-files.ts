const starBatchSize = 100
const maxFileIdLength = 191

export const emptyStarState = {
  stars: null as ReadonlySet<string> | null,
  loading: false,
  saving: false,
  saveFailed: false,
  migrationFailed: false,
  error: '',
}

type StarState = typeof emptyStarState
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
    return [...new Set(ids.filter((id) => id.length > 0 && id.length <= maxFileIdLength))]
  } catch {
    return null
  }
}

export const legacyStarKey = (userId: string) => `9drive:stars:${userId}`

function createStarAccess(userId: string, { currentUserId, read, write, storage, lock }: StarDependencies) {
  const legacyKey = legacyStarKey(userId)

  function assertAccount() {
    if (currentUserId() !== userId) throw new Error('Your account changed. Reload to view your stars.')
  }

  async function readStars() {
    assertAccount()
    const ids = await read()
    assertAccount()
    return new Set(ids)
  }

  function writeStars(fileIds: string[], starred: boolean) {
    assertAccount()
    return write(fileIds, starred)
  }

  function readLegacy() {
    const raw = storage.getItem(legacyKey)
    if (raw === null) return null
    const ids = legacyIds(raw)
    return ids === null ? null : { raw, ids }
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

  const withMigrationLock = (task: () => Promise<void>) => lock ? lock(legacyKey, task) : task()
  return { assertAccount, readStars, writeStars, readLegacy, retainLegacy, withMigrationLock }
}

type StarAccess = ReturnType<typeof createStarAccess>

function importMissingStars({ missing, confirmed, writeStars }: {
  missing: string[]
  confirmed: Set<string>
  writeStars: StarAccess['writeStars']
}) {
  let pending = Promise.resolve()
  for (let offset = 0; offset < missing.length; offset += starBatchSize) {
    const batch = missing.slice(offset, offset + starBatchSize)
    pending = pending.then(async () => {
      const count = await writeStars(batch, true)
      if (count === batch.length) batch.forEach(id => confirmed.add(id))
    })
  }
  return pending
}

async function reconcileLegacyStars(access: StarAccess, { missing, confirmed }: { missing: string[]; confirmed: Set<string> }) {
  let failed = false
  try {
    await importMissingStars({ missing, confirmed, writeStars: (ids, starred) => access.writeStars(ids, starred) })
  } catch {
    access.assertAccount()
    failed = true
  }
  try {
    const stars = await access.readStars()
    stars.forEach(id => confirmed.add(id))
    return { stars, failed }
  } catch {
    access.assertAccount()
    return { stars: confirmed, failed: true }
  }
}

async function migrateStars(access: StarAccess, initial: Set<string>) {
  let stars = initial
  let failed = false
  try {
    const legacy = access.readLegacy()
    if (legacy === null) return { stars, failed }
    const confirmed = new Set(stars)
    const missing = legacy.ids.filter(id => !confirmed.has(id))
    if (missing.length > 0) ({ stars, failed } = await reconcileLegacyStars(access, { missing, confirmed }))
    access.retainLegacy(legacy.raw, legacy.ids.filter(id => !confirmed.has(id)))
  } catch {
    access.assertAccount()
    failed = true
  }
  return { stars, failed }
}

type StarOperations = { access: StarAccess; update: (change: Partial<StarState>) => void }

async function loadStars({ access, update }: StarOperations) {
  update({ loading: true, saveFailed: false, error: '' })
  try {
    await access.withMigrationLock(async () => {
      const { stars, failed } = await migrateStars(access, await access.readStars())
      update({ stars, migrationFailed: failed, error: failed ? 'Could not finish importing stars from this device. You can retry the import.' : '' })
    })
  } catch {
    update({ error: 'Could not load your stars.' })
  } finally {
    update({ loading: false })
  }
}

async function saveStar({ access, update }: StarOperations, { id, current }: { id: string; current: ReadonlySet<string> }) {
  const starred = !current.has(id)
  update({ saving: true, saveFailed: false, error: '' })
  try {
    const apply = async () => {
      access.assertAccount()
      if (!starred) {
        const legacy = access.readLegacy()
        if (legacy?.ids.includes(id)) access.retainLegacy(legacy.raw, legacy.ids.filter(other => other !== id))
      }
      const count = await access.writeStars([id], starred)
      access.assertAccount()
      if (count === 0) {
        const stars = await access.readStars()
        update({ stars })
        if (stars.has(id) !== starred) throw new Error('File is not eligible to be starred.')
      } else {
        const stars = new Set(current)
        if (starred) stars.add(id)
        else stars.delete(id)
        update({ stars })
      }
    }
    if (starred) await apply()
    else await access.withMigrationLock(apply)
    return true
  } catch {
    update({ saveFailed: true, error: starred ? 'Could not star this file.' : 'Could not remove this star.' })
    return false
  } finally {
    update({ saving: false })
  }
}

function createStarQueue(operations: StarOperations, getSnapshot: () => StarState) {
  let reloading: Promise<void> | undefined
  let queuedReload: Promise<void> | undefined
  let saving: Promise<boolean> | undefined

  function reload(): Promise<void> {
    if (reloading) return reloading
    if (saving) return saving.then(reload)
    reloading = loadStars(operations).finally(() => { reloading = undefined })
    return reloading
  }

  function revalidate(): Promise<void> {
    if (!reloading) return reload()
    queuedReload ??= reloading.then(() => {
      queuedReload = undefined
      return reload()
    })
    return queuedReload
  }

  function toggleStar(id: string): Promise<boolean> {
    const state = getSnapshot()
    if (!state.stars || state.loading || state.saving || reloading || saving) return Promise.resolve(false)
    saving = saveStar(operations, { id, current: state.stars }).finally(() => { saving = undefined })
    return saving
  }

  return { reload, revalidate, toggleStar }
}

export function createStarStore(userId: string, dependencies: StarDependencies) {
  const access = createStarAccess(userId, dependencies)
  const listeners = new Set<() => void>()
  let state = { ...emptyStarState, loading: true }
  const getSnapshot = () => state

  function update(change: Partial<StarState>) {
    state = { ...state, ...change }
    listeners.forEach(listener => listener())
  }

  return {
    getSnapshot,
    subscribe: (listener: () => void) => {
      listeners.add(listener)
      return () => { listeners.delete(listener) }
    },
    ...createStarQueue({ access, update }, getSnapshot),
  }
}
