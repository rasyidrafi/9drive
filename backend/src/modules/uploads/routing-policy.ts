const ZERO_BYTES = 0n

type PoolAccount = {
  id: string
  createdAt: Date
  provider: string
  storageAccount: { totalBytes: bigint | null; availableBytes: bigint | null } | null
  s3StorageConfig: { quotaBytes: bigint | null; status: string } | null
}

type EligibleAccount<T extends PoolAccount> = { account: T; availableBytes: bigint | null }

function quotaForRouting(account: PoolAccount): bigint | null | undefined {
  const { provider, storageAccount, s3StorageConfig } = account
  const bytes = storageAccount?.availableBytes ?? null
  if (provider !== 's3') return bytes
  if (s3StorageConfig?.status !== 'active') return undefined
  if (s3StorageConfig.quotaBytes === null) return null
  // WHY: A failed scan must not make a newly capped bucket look unbounded.
  if (storageAccount?.totalBytes !== s3StorageConfig.quotaBytes || bytes === null) return undefined
  return bytes
}

export function eligibleAccounts<T extends PoolAccount>(
  accounts: T[],
  { sizeBytes, reservedBytesByAccount, s3Held }: {
    sizeBytes: bigint
    reservedBytesByAccount: ReadonlyMap<string, bigint>
    s3Held: ReadonlyMap<string | null, bigint>
  },
) {
  return accounts
    .flatMap((account) => {
      const bytes = quotaForRouting(account)
      if (bytes === undefined) return []
      const availableBytes = bytes === null ? null : bytes - (reservedBytesByAccount.get(account.id) ?? ZERO_BYTES) - (s3Held.get(account.id) ?? ZERO_BYTES)
      return availableBytes === null || availableBytes >= sizeBytes ? [{ account, availableBytes }] : []
    })
}

function normalizePriorityAccountIds(value: unknown) {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : []
}

// WHY: Database reads have no guaranteed order, even for identical timestamps.
function stableOrder(left: PoolAccount, right: PoolAccount) {
  const timeDifference = left.createdAt.getTime() - right.createdAt.getTime()
  if (timeDifference) return timeDifference
  if (left.id === right.id) return 0
  return left.id < right.id ? -1 : 1
}

function byPriority<T extends { account: PoolAccount }>(items: T[], priorityAccountIds: string[]) {
  const order = new Map(priorityAccountIds.map((id, index) => [id, index]))
  return [...items].sort((left, right) => {
    const leftOrder = order.get(left.account.id)
    const rightOrder = order.get(right.account.id)
    if (leftOrder === undefined && rightOrder === undefined) return stableOrder(left.account, right.account)
    return (leftOrder ?? priorityAccountIds.length) - (rightOrder ?? priorityAccountIds.length)
  })
}

// DESIGN: Uncapped S3 outranks known space; unknown Drive quota is a fallback.
function spaceRank(item: EligibleAccount<PoolAccount>) {
  if (item.availableBytes !== null) return 1
  return item.account.provider === 's3' ? 2 : 0
}

function preferMoreSpace<T extends PoolAccount>(best: EligibleAccount<T>, next: EligibleAccount<T>) {
  const difference = spaceRank(next) - spaceRank(best)
  if (difference !== 0) return difference > 0 ? next : best
  if (next.availableBytes !== null && best.availableBytes !== null && next.availableBytes !== best.availableBytes) {
    return next.availableBytes > best.availableBytes ? next : best
  }
  return stableOrder(next.account, best.account) < 0 ? next : best
}

export function chooseAccount<T extends PoolAccount>(
  eligible: EligibleAccount<T>[],
  policy: { mode: string; priorityAccountIds: unknown; roundRobinCursor: number },
) {
  if (eligible.length === 0) return null
  const priorityAccountIds = normalizePriorityAccountIds(policy.priorityAccountIds)

  if (policy.mode === 'priority') return byPriority(eligible, priorityAccountIds).at(0)?.account ?? null

  if (policy.mode === 'round_robin') {
    const ordered = byPriority(eligible, priorityAccountIds)
    const index = policy.roundRobinCursor % ordered.length
    return ordered.at(index >= 0 && Number.isInteger(index) ? index : 0)?.account ?? null
  }

  return eligible.reduce(preferMoreSpace<T>).account
}
