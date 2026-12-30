export type StorageQuota = {
  totalBytes: string | null
  usedBytes: string
  availableBytes: string | null
  lastSyncedAt: string | null
}

export type ConnectedAccount = {
  id: string
  provider: string
  email: string
  displayName?: string | null
  status: string
  createdAt?: string
  storageAccount?: StorageQuota | null
  s3StorageConfig?: { etagMode: string; etagProbeAt?: string | null } | null
}

export function accountName(account: ConnectedAccount) {
  const displayName = account.displayName?.trim()
  return displayName === undefined || displayName === '' ? account.email : displayName
}

export function providerLabel(provider: string) {
  if (provider === 's3') return 'S3-compatible storage'
  if (provider === 'google_drive') return 'Google Drive'
  return provider
}

function bytes(value?: string | null) {
  return value != null && /^-?\d+$/.test(value) ? BigInt(value) : null
}

const ZERO_BYTES = 0n
const TENTHS_PER_PERCENT = 10
const TENTHS_PER_WHOLE = 1000n
const SHARE_PRECISION = 10_000
const SHARE_PRECISION_PER_WHOLE = 1_000_000n

function usagePercent(used: bigint | null, total: bigint | null) {
  if (total === null || total <= ZERO_BYTES || used === null) return null
  return Number(used * TENTHS_PER_WHOLE / total) / TENTHS_PER_PERCENT
}

export function getAccountMetrics(account: ConnectedAccount) {
  const quota = account.storageAccount
  const total = bytes(quota?.totalBytes)
  const used = bytes(quota?.usedBytes)
  const remaining = bytes(quota?.availableBytes)
  const available = remaining != null && remaining < ZERO_BYTES ? ZERO_BYTES : remaining
  const uncapped = account.provider === 's3' && quota?.totalBytes === null
  const percent = usagePercent(used, total)
  const overLimit = total != null && used != null && used > total
  return { total, used, available, uncapped, percent, overLimit }
}

export function getWorkspaceMetrics(accounts: ConnectedAccount[]) {
  const measured = accounts.map(getAccountMetrics)
  const uncapped = measured.some((account) => account.uncapped)
  function sum(read: (account: ReturnType<typeof getAccountMetrics>) => bigint | null) {
    let total = ZERO_BYTES
    for (const account of measured) {
      const value = read(account)
      if (value === null) return null
      total += value
    }
    return total
  }
  return { used: sum(({ used }) => used), total: uncapped ? null : sum(({ total }) => total), available: uncapped ? null : sum(({ available }) => available), uncapped }
}

export function orderRoutingAccounts(accounts: ConnectedAccount[], priorityIds: string[]) {
  const priority = new Map(priorityIds.map((id, index) => [id, index]))
  return [...accounts].sort((left, right) => (
    (priority.get(left.id) ?? priority.size) - (priority.get(right.id) ?? priority.size)
    || (left.createdAt ?? '').localeCompare(right.createdAt ?? '')
  ))
}

// DESIGN: Each arc is a share of measured bytes, not a percentage of available capacity.
export function usageShares(accounts: ConnectedAccount[]) {
  const values = accounts.map(account => getAccountMetrics(account).used)
  if (values.length < 2 || values.some(value => value === null || value < ZERO_BYTES)) return []
  const total = values.reduce<bigint>((sum, value) => sum + (value ?? ZERO_BYTES), ZERO_BYTES)
  if (total === ZERO_BYTES) return []
  const share = (used: bigint) => Number(used * SHARE_PRECISION_PER_WHOLE / total) / SHARE_PRECISION
  let cumulative = ZERO_BYTES
  return values.map(value => {
    const start = share(cumulative)
    cumulative += value ?? ZERO_BYTES
    const end = share(cumulative)
    return { start, end }
  })
}
