// Provider I/O and cursor persistence stay in the upload coordinator.
interface PoolAccount {
  id: string
  createdAt: Date
  provider: string
  storageAccount: { totalBytes: bigint | null; availableBytes: bigint | null } | null
  s3StorageConfig: { quotaBytes: bigint | null; status: string } | null
}

export function eligibleAccounts<T extends PoolAccount>(
  accounts: T[], sizeBytes: bigint, reservedBytesByAccount: ReadonlyMap<string, bigint>, s3Held: ReadonlyMap<string | null, bigint>,
) {
  return accounts
    .flatMap((account) => {
      const { provider, storageAccount, s3StorageConfig } = account
      let bytes = storageAccount?.availableBytes ?? null
      if (provider === 's3') {
        if (s3StorageConfig?.status !== 'active') return []
        if (s3StorageConfig.quotaBytes === null) bytes = null
        // A failed scan must not make a newly capped bucket look unbounded.
        else if (storageAccount?.totalBytes !== s3StorageConfig.quotaBytes || bytes === null) return []
      }
      const availableBytes = bytes === null ? null : bytes - (reservedBytesByAccount.get(account.id) ?? 0n) - (s3Held.get(account.id) ?? 0n)
      return availableBytes === null || availableBytes >= sizeBytes ? [{ account, availableBytes }] : []
    })
}

function normalizePriorityAccountIds(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

// Database reads have no guaranteed order. Resolve ties consistently across
// requests, including accounts created in the same millisecond.
function stableOrder(a: PoolAccount, b: PoolAccount) {
  return a.createdAt.getTime() - b.createdAt.getTime() || (a.id < b.id ? -1 : a.id > b.id ? 1 : 0)
}

function byPriority<T extends { account: PoolAccount }>(items: T[], priorityAccountIds: string[]) {
  const order = new Map(priorityAccountIds.map((id, index) => [id, index]))
  return [...items].sort((a, b) => {
    const aOrder = order.get(a.account.id)
    const bOrder = order.get(b.account.id)
    if (aOrder !== undefined && bOrder !== undefined) return aOrder - bOrder
    if (aOrder !== undefined) return -1
    if (bOrder !== undefined) return 1
    return stableOrder(a.account, b.account)
  })
}

export function chooseAccount<T extends PoolAccount>(
  eligible: { account: T; availableBytes: bigint | null }[],
  policy: { mode: string; priorityAccountIds: unknown; roundRobinCursor: number },
) {
  if (!eligible.length) return null
  const priorityAccountIds = normalizePriorityAccountIds(policy.priorityAccountIds)

  if (policy.mode === 'priority') return byPriority(eligible, priorityAccountIds)[0]?.account ?? null

  if (policy.mode === 'round_robin') {
    const ordered = byPriority(eligible, priorityAccountIds)
    return ordered[policy.roundRobinCursor % ordered.length]?.account ?? ordered[0]?.account ?? null
  }

  // Uncapped S3 outranks known space; unknown Drive quota is a fallback.
  // Select the best account in one pass without sorting or mutating the pool.
  const rank = (item: typeof eligible[number]) => item.availableBytes !== null ? 1 : item.account.provider === 's3' ? 2 : 0
  return eligible.reduce((best, next) => {
    const difference = rank(next) - rank(best)
    if (difference !== 0) return difference > 0 ? next : best
    if (next.availableBytes !== null && best.availableBytes !== null && next.availableBytes !== best.availableBytes) {
      return next.availableBytes > best.availableBytes ? next : best
    }
    return stableOrder(next.account, best.account) < 0 ? next : best
  }).account
}
