import { Prisma } from '@prisma/client'

async function readManagedBytes(tx: Prisma.TransactionClient, { accountIds, lock = false }: { accountIds: readonly string[]; lock?: boolean }) {
  if (accountIds.length === 0) return new Map<string, bigint>()
  const rows = await tx.$queryRaw<{ accountId: string; bytes: string }[]>(Prisma.sql`
    SELECT account_id AS accountId, CAST(bytes AS CHAR) AS bytes FROM s3_managed_quotas
    WHERE account_id IN (${Prisma.join(accountIds)}) ${lock ? Prisma.sql`FOR UPDATE` : Prisma.empty}
  `)
  return new Map(rows.map(row => [row.accountId, BigInt(row.bytes)]))
}

export async function managedBytesByAccount(tx: Prisma.TransactionClient, accountIds: readonly string[]) {
  return await readManagedBytes(tx, { accountIds })
}

// WHY: The audit/config lock precedes owner, source-record and ledger locks.
export async function lockStorageQuotaSnapshot(tx: Prisma.TransactionClient, accountId: string) {
  const row = await tx.$queryRaw<{ id: string }[]>`SELECT id FROM storage_accounts
    WHERE connected_account_id = ${accountId} FOR UPDATE`
  return row.length !== 0
}

export async function lockManagedQuota(tx: Prisma.TransactionClient, accountId: string) {
  if (!await lockStorageQuotaSnapshot(tx, accountId)) return null
  return await tx.s3StorageConfig.findFirst({
    where: { connectedAccountId: accountId, status: 'active', connectedAccount: { provider: 's3', status: 'connected' } },
    select: { quotaBytes: true },
  })
}

export async function fitsManagedQuota(tx: Prisma.TransactionClient, { accountId, quotaBytes, size }: {
  accountId: string; quotaBytes: bigint | null; size: bigint
}) {
  if (quotaBytes === null) return true
  // WHY: Fence changes to the ledger through the reservation write, independently of the audit snapshot.
  const used = (await readManagedBytes(tx, { accountIds: [accountId], lock: true })).get(accountId)
  return used !== undefined && used + size <= quotaBytes
}
