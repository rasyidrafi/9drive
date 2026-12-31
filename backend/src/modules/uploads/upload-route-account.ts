import { HttpError } from '../../utils/http-error.js'
import { HTTP } from '../../utils/http-status.js'
import { chooseAccount, eligibleAccounts } from './routing-policy.js'
import { prisma } from '../../config/prisma.js'
import { managedBytesByAccount } from '../s3/managed-quota.js'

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
      s3StorageConfig: { select: { quotaBytes: true, status: true } },
    },
  })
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
  const capped = accounts.filter(({ s3StorageConfig: config }) => config?.status === 'active' && config.quotaBytes !== null)
  const s3ManagedBytes = await managedBytesByAccount(prisma, capped.map(({ id }) => id))
  const reserved = options.reservedBytesByAccount ?? new Map<string, bigint>()
  const eligible = eligibleAccounts(accounts, {
    sizeBytes: options.sizeBytes,
    reservedBytesByAccount: reserved,
    s3ManagedBytes,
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
