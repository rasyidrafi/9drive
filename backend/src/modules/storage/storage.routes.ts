import type { Prisma } from '@prisma/client'
import { Router } from 'express'
import { z } from 'zod'
import { prisma } from '../../config/prisma.js'
import {
  type AuthRequest,
  authenticatedUser,
  requireAuth,
} from '../../middleware/auth.middleware.js'

export const storageRouter = Router()
storageRouter.use(requireAuth)

const MAX_PRIORITY_ACCOUNT_IDS = 100
const ZERO_BYTES = 0n
const EMPTY_STORAGE_SUMMARY = {
  totalBytes: ZERO_BYTES,
  usedBytes: ZERO_BYTES,
  availableBytes: ZERO_BYTES,
}

type BreakdownRow = { kind: string; bytes: bigint | number | string | null }

type StorageSummary = {
  totalBytes: bigint
  usedBytes: bigint
  availableBytes: bigint
}

type ConnectedAccountWithStorage = Prisma.ConnectedAccountGetPayload<{
  include: { storageAccount: true }
}>

function bytesToString(value: bigint | number | string | null | undefined): string {
  if (value === null || value === undefined) return '0'
  return value.toString()
}

function storageBytes(account: ConnectedAccountWithStorage): StorageSummary {
  const storage = account.storageAccount
  return {
    totalBytes: storage?.totalBytes ?? ZERO_BYTES,
    usedBytes: storage?.usedBytes ?? ZERO_BYTES,
    availableBytes: storage?.availableBytes ?? ZERO_BYTES,
  }
}

function storageSummaryString(summary: StorageSummary) {
  return {
    totalBytes: summary.totalBytes.toString(),
    usedBytes: summary.usedBytes.toString(),
    availableBytes: summary.availableBytes.toString(),
  }
}

function nullableBytesToString(value: bigint | null | undefined): string | null {
  return value === null || value === undefined ? null : value.toString()
}

function toStorageAccount(account: ConnectedAccountWithStorage) {
  const storage = account.storageAccount
  return {
    id: account.id,
    provider: account.provider,
    email: account.email,
    status: account.status,
    totalBytes: nullableBytesToString(storage?.totalBytes),
    usedBytes: storage === null ? '0' : storage.usedBytes.toString(),
    availableBytes: nullableBytesToString(storage?.availableBytes),
    lastSyncedAt: storage?.lastSyncedAt ?? null,
  }
}

const routingModes = ['most_available', 'round_robin', 'priority'] as const
const routingPolicySchema = z.object({
  mode: z.enum(routingModes),
  priorityAccountIds: z.array(z.string().min(1)).max(MAX_PRIORITY_ACCOUNT_IDS).optional(),
})

type RoutingPolicyBody = z.infer<typeof routingPolicySchema>

type RoutingPolicyRow = {
  id: string
  mode: string
  priorityAccountIds: unknown
  roundRobinCursor: number
}

function normalizePriorityAccountIds(value: unknown): string[] {
  return Array.isArray(value)
    ? value.filter((item): item is string => typeof item === 'string')
    : []
}

function toRoutingPolicyResponse(policy: RoutingPolicyRow) {
  return {
    policy: {
      id: policy.id,
      mode: policy.mode,
      priorityAccountIds: normalizePriorityAccountIds(policy.priorityAccountIds),
      roundRobinCursor: policy.roundRobinCursor,
    },
  }
}

async function getOrCreateRoutingPolicy(userId: string) {
  return await prisma.uploadRoutingPolicy.upsert({
    where: { userId },
    create: { userId, mode: 'most_available', priorityAccountIds: [] },
    update: {},
  })
}

async function validPriorityAccountIds(input: {
  accountIds: string[]
  userId: string
}): Promise<string[]> {
  if (input.accountIds.length === 0) return []
  const validAccounts = await prisma.connectedAccount.findMany({
    where: { id: { in: input.accountIds }, userId: input.userId, status: 'connected' },
    select: { id: true },
  })
  const validIds = new Set(validAccounts.map((account) => account.id))
  return input.accountIds.filter((id) => validIds.has(id))
}

async function upsertRoutingPolicy(input: { userId: string; body: RoutingPolicyBody }) {
  const priorityAccountIds = await validPriorityAccountIds({
    accountIds: [...new Set(input.body.priorityAccountIds ?? [])],
    userId: input.userId,
  })
  return await prisma.uploadRoutingPolicy.upsert({
    where: { userId: input.userId },
    create: {
      userId: input.userId,
      mode: input.body.mode,
      priorityAccountIds,
      roundRobinCursor: 0,
    },
    update: {
      mode: input.body.mode,
      priorityAccountIds,
      ...(input.body.mode !== 'round_robin' ? { roundRobinCursor: 0 } : {}),
    },
  })
}

function emptyBreakdown(): Record<'photo' | 'video' | 'document', string> {
  return { photo: '0', video: '0', document: '0' }
}

function isBreakdownKind(kind: string): kind is 'photo' | 'video' | 'document' {
  return kind === 'photo' || kind === 'video' || kind === 'document'
}

storageRouter.get('/summary', async (req: AuthRequest, res) => {
  const accounts = await prisma.connectedAccount.findMany({
    where: { userId: authenticatedUser(req).id, status: 'connected' },
    include: { storageAccount: true },
  })
  const summary = accounts.reduce<StorageSummary>(
    (accumulator, account) => {
      const storage = storageBytes(account)
      accumulator.totalBytes += storage.totalBytes
      accumulator.usedBytes += storage.usedBytes
      accumulator.availableBytes += storage.availableBytes
      return accumulator
    },
    { ...EMPTY_STORAGE_SUMMARY },
  )

  return res.json({
    ...storageSummaryString(summary),
    accounts: accounts.map(toStorageAccount),
  })
})

storageRouter.get('/routing-policy', async (req: AuthRequest, res) => {
  const policy = await getOrCreateRoutingPolicy(authenticatedUser(req).id)
  return res.json(toRoutingPolicyResponse(policy))
})

storageRouter.patch('/routing-policy', async (req: AuthRequest, res) => {
  const body = routingPolicySchema.parse(req.body)
  const policy = await upsertRoutingPolicy({ userId: authenticatedUser(req).id, body })
  return res.json(toRoutingPolicyResponse(policy))
})

storageRouter.get('/breakdown', async (req: AuthRequest, res) => {
  const rows = await prisma.$queryRaw<BreakdownRow[]>`
    SELECT
      CASE
        WHEN mime_type LIKE 'image/%' THEN 'photo'
        WHEN mime_type LIKE 'video/%' THEN 'video'
        ELSE 'document'
      END AS kind,
      COALESCE(SUM(size_bytes), 0) AS bytes
    FROM files
    WHERE user_id = ${authenticatedUser(req).id} AND status = 'active'
    GROUP BY kind
  `
  const breakdown = emptyBreakdown()
  for (const row of rows) {
    if (isBreakdownKind(row.kind)) breakdown[row.kind] = bytesToString(row.bytes)
  }
  return res.json(breakdown)
})
