import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { chooseAccount, eligibleAccounts } from './routing-policy.js'
import { accountNeedsQuotaScan, isCappedS3Account, refreshStaleQuotas } from './quota-scan-plan.js'
import { prisma } from '../../config/prisma.js'
import { syncS3Quota } from '../s3/s3.service.js'
import { s3SpaceHolds } from './s3-multipart.js'
import { ZERO_BYTES } from './upload-request.js'

type SelectAccountOptions = {
  userId: string
  sizeBytes: bigint
  reservedBytesByAccount?: Map<string, bigint>
  targetAccountId?: string | null
}

function hasAccountTarget(targetAccountId: string | null | undefined): targetAccountId is string {
  return typeof targetAccountId === 'string' && targetAccountId !== ''
}

async function fetchConnectedAccounts(options: {
  userId: string
  targetAccountId?: string | null
}) {
  const { userId, targetAccountId } = options
  return await prisma.connectedAccount.findMany({
    where: {
      userId,
      provider: 's3',
      status: 'connected',
      ...(hasAccountTarget(targetAccountId) ? { id: targetAccountId } : {}),
    },
    include: {
      storageAccount: true,
      s3StorageConfig: { select: { quotaBytes: true, status: true } },
    },
  })
}

async function refreshAccountQuota(account: { id: string; provider: string }) {
  try {
    await syncS3Quota(account.id)
  } catch {
    console.warn('[upload] quota sync failed')
    await prisma.connectedAccount
      .update({
        where: { id: account.id },
        data: { lastError: 'Quota sync failed' },
      })
      .catch(() => undefined)
    throw new Error('Quota sync failed')
  }
}

async function checkProvider(options: SelectAccountOptions) {
  const unsupported = await prisma.connectedAccount.findFirst({
    where: { userId: options.userId, status: 'connected', provider: { not: 's3' },
      ...(hasAccountTarget(options.targetAccountId) ? { id: options.targetAccountId } : {}) },
    select: { id: true },
  })
  if (unsupported) throw new HttpError(HTTP.BAD_REQUEST, 'UPLOAD_PROVIDER_UNSUPPORTED', 'Direct uploads require S3 storage.')
}

export async function selectAccount(options: SelectAccountOptions) {
  const accounts = await fetchConnectedAccounts(options)
  if (accounts.length === 0) {
    await checkProvider(options)
    return null
  }
  // WHY: An empty reload may mean the last account disconnected during the scan.
  const { accounts: latest } = await refreshStaleQuotas(accounts, {
    scan: refreshAccountQuota,
    reload: () => fetchConnectedAccounts(options),
  })
  // WHY: A failed or superseded LIST cannot authorize a capped upload with stale figures.
  const fresh = latest.filter(account => !accountNeedsQuotaScan(account))
  const cappedS3Ids = fresh.filter(isCappedS3Account).map(({ id }) => id)
  const holds =
    cappedS3Ids.length > 0
      ? await prisma.uploadSession.groupBy({
          by: ['targetConnectedAccountId'],
          where: { targetConnectedAccountId: { in: cappedS3Ids }, ...s3SpaceHolds() },
          _sum: { sizeBytes: true },
        })
      : []
  const s3Held = new Map(
    holds.map((row) => [row.targetConnectedAccountId, row._sum.sizeBytes ?? ZERO_BYTES]),
  )
  const reserved = options.reservedBytesByAccount ?? new Map<string, bigint>()
  const eligible = eligibleAccounts(fresh, {
    sizeBytes: options.sizeBytes,
    reservedBytesByAccount: reserved,
    s3Held,
  })
  if (eligible.length === 0) return null
  if (hasAccountTarget(options.targetAccountId)) {
    return eligible.find(({ account }) => account.id === options.targetAccountId)?.account ?? null
  }
  const policy = await prisma.uploadRoutingPolicy.upsert({
    where: { userId: options.userId },
    create: { userId: options.userId, mode: 'most_available', priorityAccountIds: [] },
    update: {},
  })
  const selected = chooseAccount(eligible, policy)
  if (policy.mode === 'round_robin') {
    await prisma.uploadRoutingPolicy.update({
      where: { userId: options.userId },
      data: { roundRobinCursor: policy.roundRobinCursor + 1 },
    })
  }
  return selected
}

export type SelectedStorageAccount = NonNullable<Awaited<ReturnType<typeof selectAccount>>>
