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
}

export function accountName(account: ConnectedAccount) {
  return account.displayName?.trim() || account.email
}

export function providerLabel(provider: string) {
  if (provider === 's3') return 'S3-compatible storage'
  if (provider === 'google_drive') return 'Google Drive'
  return provider
}

function bytes(value?: string | null) {
  return value != null && /^-?\d+$/.test(value) ? BigInt(value) : null
}

export function getAccountMetrics(account: ConnectedAccount) {
  const quota = account.storageAccount
  const total = bytes(quota?.totalBytes)
  const used = bytes(quota?.usedBytes)
  const remaining = bytes(quota?.availableBytes)
  const available = remaining != null && remaining < 0n ? 0n : remaining
  const uncapped = account.provider === 's3' && quota?.totalBytes === null
  const percent = total != null && total > 0n && used != null ? Number(used * 1000n / total) / 10 : null
  const overLimit = total != null && used != null && used > total
  return { total, used, available, uncapped, percent, overLimit }
}

export function getWorkspaceMetrics(accounts: ConnectedAccount[]) {
  const measured = accounts.map(getAccountMetrics)
  const uncapped = measured.some((account) => account.uncapped)
  function sum(field: 'total' | 'used' | 'available') {
    return measured.every((account) => account[field] != null)
      ? measured.reduce((value, account) => value + (account[field] ?? 0n), 0n)
      : null
  }
  return { used: sum('used'), total: uncapped ? null : sum('total'), available: uncapped ? null : sum('available'), uncapped }
}

export function orderRoutingAccounts(accounts: ConnectedAccount[], priorityIds: string[]) {
  const priority = new Map(priorityIds.map((id, index) => [id, index]))
  return [...accounts].sort((a, b) => (
    (priority.get(a.id) ?? priority.size) - (priority.get(b.id) ?? priority.size)
    || (a.createdAt ?? '').localeCompare(b.createdAt ?? '')
  ))
}

// Each arc is a share of measured bytes, not a percentage of available capacity.
export function usageShares(accounts: ConnectedAccount[]) {
  const values = accounts.map(account => getAccountMetrics(account).used)
  if (values.length < 2 || values.some(value => value === null || value < 0n)) return []
  const total = values.reduce<bigint>((sum, value) => sum + (value ?? 0n), 0n)
  if (total === 0n) return []
  let bytes = 0n
  return values.map(value => {
    const start = Number(bytes * 1_000_000n / total) / 10_000
    bytes += value ?? 0n
    const end = Number(bytes * 1_000_000n / total) / 10_000
    return { start, end }
  })
}
