import { mkdir, readdir, stat } from 'node:fs/promises'
import path from 'node:path'
import { readJson, readManifest, writeJsonAtomic, type Manifest } from './queue.js'

const versionPattern = /^[a-f0-9]{64}$/
const HOUR_MS = 3_600_000
const MAX_SCAN_SLICE = 128
const NEW_ARTIFACT_SLOTS = 64
const STATE_DIRECTORY = 'cleanup'
const STATE_FILE = 'index.json'

export type IndexedArtifact = {
  account: string
  bytes: number
  renderMs: number
  mtimeMs: number
  manifestStamp: string
  invalid: boolean
}

export type CleanupState = { cursor: string | null; records: Map<string, IndexedArtifact> }

type ArtifactStamp = { manifestStamp: string; mtimeMs: number }
type Selection = { chosen: string[]; chosenSet: Set<string> }

function emptyState(): CleanupState {
  return { cursor: null, records: new Map() }
}

function stateFile(root: string): string {
  return path.join(root, STATE_DIRECTORY, STATE_FILE)
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function isString(value: unknown): value is string {
  return typeof value === 'string'
}

function isBoolean(value: unknown): value is boolean {
  return typeof value === 'boolean'
}

function isFiniteNumber(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value)
}

function isNonNegativeNumber(value: unknown): value is number {
  return isFiniteNumber(value) && value >= 0
}

function isNonNegativeInteger(value: unknown): value is number {
  return isFiniteNumber(value) && Number.isSafeInteger(value) && value >= 0
}

function parseIndexedArtifact(value: unknown): IndexedArtifact | undefined {
  if (!isRecord(value)) return undefined
  const { account, bytes, renderMs, mtimeMs, manifestStamp, invalid } = value
  if (!isString(account) || !isString(manifestStamp) || !isBoolean(invalid)) return undefined
  if (!isNonNegativeInteger(bytes) || !isNonNegativeNumber(renderMs) || !isFiniteNumber(mtimeMs)) return undefined
  return { account, bytes, renderMs, mtimeMs, manifestStamp, invalid }
}

function loadCursor(value: unknown): string | null {
  return isString(value) && versionPattern.test(value) ? value : null
}

function loadRecords(value: unknown): Map<string, IndexedArtifact> {
  const records = new Map<string, IndexedArtifact>()
  if (!isRecord(value)) return records
  for (const [version, item] of Object.entries(value)) {
    const record = parseIndexedArtifact(item)
    if (record !== undefined && versionPattern.test(version)) records.set(version, record)
  }
  return records
}

export async function loadCleanupState(root: string): Promise<CleanupState> {
  const saved = await readJson(stateFile(root))
  if (!isRecord(saved)) return emptyState()
  return { cursor: loadCursor(saved.cursor), records: loadRecords(saved.records) }
}

export async function saveCleanupState(root: string, { cursor, records }: {
  cursor: string | null; records: Map<string, IndexedArtifact> | Record<string, IndexedArtifact>
}): Promise<void> {
  const file = stateFile(root)
  await mkdir(path.dirname(file), { recursive: true, mode: 0o700 })
  await writeJsonAtomic(file, {
    cursor,
    records: records instanceof Map ? Object.fromEntries(records) : records,
  })
}

export async function artifactStamp(directory: string): Promise<ArtifactStamp | undefined> {
  try {
    const dir = await stat(directory)
    if (!dir.isDirectory()) return undefined
    let manifestStamp = 'missing'
    try {
      const manifest = await stat(path.join(directory, '.manifest.json'))
      manifestStamp = manifest.isFile()
        ? `${manifest.ino}:${manifest.size}:${manifest.mtimeMs}:${manifest.ctimeMs}`
        : 'not-file'
    } catch { /* WHY: Missing manifest is indexed as an invalid artifact. */ }
    return { manifestStamp: `${dir.ino}:${manifestStamp}`, mtimeMs: dir.mtimeMs }
  } catch {
    return undefined
  }
}

async function artifactNames(root: string): Promise<string[]> {
  try {
    const entries = await readdir(path.join(root, 'artifacts'), { withFileTypes: true })
    return entries
      .filter(entry => entry.isDirectory() && versionPattern.test(entry.name))
      .map(entry => entry.name)
      .sort()
  } catch {
    return []
  }
}

function pruneMissingVersions(state: CleanupState, names: readonly string[]): boolean {
  const present = new Set(names)
  let changed = false
  for (const version of state.records.keys()) {
    if (present.has(version)) continue
    state.records.delete(version)
    changed = true
  }
  return changed
}

function selectNewArtifacts(unknown: readonly string[]): Selection {
  const chosen: string[] = []
  const chosenSet = new Set<string>()
  for (const version of unknown) {
    if (chosen.length >= NEW_ARTIFACT_SLOTS) break
    chosen.push(version)
    chosenSet.add(version)
  }
  return { chosen, chosenSet }
}

function addSweepSelection(sweep: readonly string[], { chosen, chosenSet }: Selection): string | undefined {
  let lastSweep: string | undefined
  for (const version of sweep) {
    if (chosenSet.has(version)) {
      lastSweep = version
      continue
    }
    if (chosen.length >= MAX_SCAN_SLICE) break
    chosen.push(version)
    chosenSet.add(version)
    lastSweep = version
  }
  return lastSweep
}

function fillRemainingNewArtifacts(unknown: readonly string[], { chosen, chosenSet }: Selection): void {
  for (const version of unknown) {
    if (chosen.length >= MAX_SCAN_SLICE) break
    if (chosenSet.has(version)) continue
    chosen.push(version)
    chosenSet.add(version)
  }
}

function updateSweepCursor(state: CleanupState, { sweep, lastSweep }: {
  sweep: readonly string[]; lastSweep: string | undefined
}): boolean {
  if (lastSweep === undefined) return false
  const nextCursor = lastSweep === sweep.at(-1) ? null : lastSweep
  if (nextCursor === state.cursor) return false
  state.cursor = nextCursor
  return true
}

function refreshArtifactMtime(item: IndexedArtifact, mtimeMs: number): boolean {
  if (item.mtimeMs === mtimeMs) return false
  item.mtimeMs = mtimeMs
  return true
}

function recordFromManifest(manifest: Manifest | undefined, stamp: ArtifactStamp): IndexedArtifact {
  return {
    account: manifest?.account ?? '',
    bytes: manifest?.bytes ?? 0,
    renderMs: Math.min(manifest?.renderMs ?? 0, HOUR_MS),
    mtimeMs: stamp.mtimeMs,
    manifestStamp: stamp.manifestStamp,
    invalid: !manifest,
  }
}

async function validateArtifact(directory: string, { version, before, state }: {
  version: string; before: ArtifactStamp; state: CleanupState
}): Promise<boolean> {
  const manifest = await readManifest(directory, version)
  const after = await artifactStamp(directory)
  if (after === undefined || after.manifestStamp !== before.manifestStamp) {
    // WHY: Publication changed during validation; leave it for a fresh pass.
    state.records.delete(version)
    return true
  }
  state.records.set(version, recordFromManifest(manifest, after))
  return true
}

async function readArtifactRecord(root: string, { version, state }: {
  version: string; state: CleanupState
}): Promise<boolean> {
  const directory = path.join(root, 'artifacts', version)
  const before = await artifactStamp(directory)
  if (before === undefined) return state.records.delete(version)
  const existing = state.records.get(version)
  if (existing !== undefined && existing.manifestStamp === before.manifestStamp) {
    return refreshArtifactMtime(existing, before.mtimeMs)
  }
  return await validateArtifact(directory, { version, before, state })
}

// DESIGN: Resume a cold manifest sweep across cleanup passes and restarts. New
// DESIGN: directories are prioritized without starving cursor progress, and
// DESIGN: unchanged publications are recognized from a manifest stat stamp.
export async function scanCleanupArtifacts(root: string, state: CleanupState): Promise<boolean> {
  const names = await artifactNames(root)
  let changed = pruneMissingVersions(state, names)
  const unknown = names.filter(version => !state.records.has(version))
  const cursor = state.cursor
  const sweep = cursor === null ? names : names.filter(version => version > cursor)
  if (sweep.length === 0 && cursor !== null) {
    state.cursor = null
    changed = true
  }
  const selection = selectNewArtifacts(unknown)
  const lastSweep = addSweepSelection(sweep, selection)
  if (updateSweepCursor(state, { sweep, lastSweep })) changed = true
  fillRemainingNewArtifacts(unknown, selection)
  for (const version of selection.chosen) {
    if (await readArtifactRecord(root, { version, state })) changed = true
  }
  return changed
}
