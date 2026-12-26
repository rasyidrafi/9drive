export type AuditLog = {
  id: string
  action: string
  entityType: string
  metadata: unknown
  createdAt: string
}

type ActivityDetails = { name?: string; count?: number; sizeBytes?: number }

function parseMetadata(value: unknown): unknown {
  if (typeof value !== 'string') return value
  try { return JSON.parse(value) as unknown } catch { return null }
}

function nonnegativeInteger(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined
}

function displaySize(rawSize: unknown): number | undefined {
  return nonnegativeInteger(typeof rawSize === 'string' && /^\d+$/.test(rawSize) ? Number(rawSize) : rawSize)
}

// WHY: Metadata may contain credentials or request bodies; only select known display fields.
export function activityDetails(metadata: unknown): ActivityDetails {
  const value = parseMetadata(metadata)
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return {}
  const fields = value as Record<string, unknown>
  const name = [fields.name, fields.fileName, fields.folderName].find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
  const itemCount = nonnegativeInteger(fields.count)
  const count = Number.isSafeInteger(itemCount) ? itemCount : undefined
  const sizeBytes = displaySize(fields.sizeBytes ?? fields.size)

  return {
    ...(name !== undefined ? { name } : {}),
    ...(count !== undefined ? { count } : {}),
    ...(sizeBytes !== undefined ? { sizeBytes } : {}),
  }
}

const dayLabel = new Intl.DateTimeFormat(undefined, { dateStyle: 'full' })

export function groupActivity(logs: AuditLog[]) {
  const days = new Map<string, AuditLog[]>()
  for (const log of logs) {
    const time = new Date(log.createdAt)
    const label = Number.isNaN(time.getTime()) ? 'Unknown date' : dayLabel.format(time)
    const entries = days.get(label)
    if (entries) entries.push(log)
    else days.set(label, [log])
  }
  return Array.from(days, ([label, entries]) => ({ label, entries }))
}
