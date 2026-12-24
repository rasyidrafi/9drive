export type AuditLog = {
  id: string
  action: string
  entityType: string
  metadata: unknown
  createdAt: string
}

type ActivityDetails = { name?: string; count?: number; sizeBytes?: number }

// Render only known display fields; metadata can also contain IDs, request bodies, or credentials.
export function activityDetails(metadata: unknown): ActivityDetails {
  let value = metadata
  if (typeof value === 'string') {
    try { value = JSON.parse(value) as unknown } catch { return {} }
  }

  if (!value || typeof value !== 'object' || Array.isArray(value)) return {}
  const fields = value as Record<string, unknown>
  const name = [fields.name, fields.fileName, fields.folderName].find((entry): entry is string => typeof entry === 'string' && entry.trim().length > 0)
  const count = typeof fields.count === 'number' && Number.isSafeInteger(fields.count) && fields.count >= 0 ? fields.count : undefined
  const rawSize = fields.sizeBytes ?? fields.size
  const size = typeof rawSize === 'string' && /^\d+$/.test(rawSize) ? Number(rawSize) : rawSize
  const sizeBytes = typeof size === 'number' && Number.isFinite(size) && Number.isInteger(size) && size >= 0 ? size : undefined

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
