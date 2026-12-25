// Refreshing a quota snapshot is expensive: a capped S3 bucket costs a full
// bucket LIST (measureS3Quota) and Google Drive costs an about.get. The scan
// predicate below preserves the original freshness bound exactly: a capped
// snapshot older than QUOTA_SNAPSHOT_STALE_MS is never trusted for admission,
// because writers outside 9drive bypass UploadSession reservations and can
// fill a bucket without touching the stored counters. The optimization here
// is coalescing, not skipping: concurrent upload inits that need the same
// account refreshed share one in-flight scan instead of racing duplicate
// bucket LISTs (the thundering herd on batch/burst uploads).

export const QUOTA_SNAPSHOT_STALE_MS = 5 * 60_000

export interface QuotaScanAccount {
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
  return !lastSyncedAt || lastSyncedAt.getTime() < now - QUOTA_SNAPSHOT_STALE_MS
}

export function accountNeedsQuotaScan(account: QuotaScanAccount, now = Date.now()) {
  if (account.provider === 's3') {
    const config = account.s3StorageConfig
    // Uncapped (or inactive) buckets don't need a LIST to decide whether an
    // upload fits.
    if (config?.status !== 'active' || config.quotaBytes === null) return false
    // eligibleAccounts rejects a capped bucket whose stored counters do not
    // match the current cap (including unknown availableBytes, which must
    // not make a newly capped bucket look unbounded); only a scan fixes it.
    if (account.storageAccount?.totalBytes !== config.quotaBytes || account.storageAccount?.availableBytes === null) return true
  }
  // Capped snapshots that match the cap, and all Google Drive snapshots,
  // rescan once they fall outside the freshness bound — no matter how much
  // space the stale snapshot claims to have.
  return isQuotaSnapshotStale(account, now)
}

export function accountsNeedingQuotaScan<T extends QuotaScanAccount>(accounts: readonly T[], now = Date.now()) {
  return accounts.filter((account) => accountNeedsQuotaScan(account, now))
}

const inFlightQuotaScans = new Map<string, Promise<void>>()

// Singleflight per account. The scan itself is account-global (syncS3Quota /
// syncGoogleQuota key off the account id), so concurrent upload inits for
// different users or sizes correctly share one in-flight refresh instead of
// racing duplicate bucket LISTs. Production scans swallow their own errors
// (recording lastError), so waiters normally observe a resolved promise; a
// rejecting scan propagates to every waiter and the entry is cleared either
// way, so the next caller retries instead of joining a settled scan.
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
