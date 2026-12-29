// WHY: External writers bypass reservations, so capped snapshots must stay fresh.
export const QUOTA_SNAPSHOT_STALE_MS = 300_000

const refreshAheadMs = 60_000

export function quotaRefreshCutoff(now: Date) {
  return new Date(now.getTime() - QUOTA_SNAPSHOT_STALE_MS + refreshAheadMs)
}

export function freshQuotaTime(synced: Date | null | undefined, now = Date.now()) {
  if (!synced) return false
  const time = synced.getTime()
  return time >= now - QUOTA_SNAPSHOT_STALE_MS && time <= now
}

export type QuotaScanAccount = {
  id: string
  provider: string
  storageAccount: {
    totalBytes: bigint | null
    availableBytes: bigint | null
    lastSyncedAt: Date | null
  } | null
  s3StorageConfig: { quotaBytes: bigint | null; status: string } | null
}

export function isCappedS3Account(account: QuotaScanAccount) {
  return account.provider === 's3' && account.s3StorageConfig?.status === 'active' && account.s3StorageConfig.quotaBytes !== null
}

export function isQuotaSnapshotStale(account: QuotaScanAccount, now = Date.now()) {
  const lastSyncedAt = account.storageAccount?.lastSyncedAt
  return !freshQuotaTime(lastSyncedAt, now)
}

export function accountNeedsQuotaScan(account: QuotaScanAccount, now = Date.now()) {
  if (account.provider === 's3') {
    const config = account.s3StorageConfig
    if (config?.status !== 'active' || config.quotaBytes === null) return false
    if (account.storageAccount?.totalBytes !== config.quotaBytes || account.storageAccount.availableBytes === null ||
      account.storageAccount.availableBytes > config.quotaBytes) return true
  }
  return isQuotaSnapshotStale(account, now)
}

export function accountsNeedingQuotaScan<T extends QuotaScanAccount>(accounts: readonly T[], now = Date.now()) {
  return accounts.filter((account) => accountNeedsQuotaScan(account, now))
}

const inFlightQuotaScans = new Map<string, Promise<void>>()

export function quotaScanInProgress(accountId: string) {
  return inFlightQuotaScans.has(accountId)
}

export function coalesceQuotaScan(accountId: string, scan: () => Promise<void>) {
  const existing = inFlightQuotaScans.get(accountId)
  if (existing) return existing
  const pending = Promise.resolve().then(scan)
  inFlightQuotaScans.set(accountId, pending)
  const clear = () => {
    if (inFlightQuotaScans.get(accountId) === pending) inFlightQuotaScans.delete(accountId)
  }
  pending.then(clear, clear)
  return pending
}

export async function refreshStaleQuotas<T extends QuotaScanAccount>(
  accounts: readonly T[],
  options: {
    now?: number
    scan: (account: T) => Promise<void>
    reload?: () => Promise<T[]>
  },
) {
  const targets = accountsNeedingQuotaScan(accounts, options.now)
  if (!targets.length) return { accounts: [...accounts], scannedAccountIds: [] as string[] }
  await Promise.allSettled(targets.map((account) => coalesceQuotaScan(account.id, () => options.scan(account))))
  return {
    accounts: options.reload ? await options.reload() : [...accounts],
    scannedAccountIds: targets.map((account) => account.id),
  }
}
