import assert from 'node:assert/strict'
import { afterEach, test } from 'bun:test'
import { Prisma, type WorkspaceInvite } from '@prisma/client'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@127.0.0.1:1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = await import('../src/config/prisma.js')
const { inviteListQuery, listInvites } = await import('../src/modules/invites/invite-listing.js')
const { createUserWithInviteAcceptance, withInviteAcceptanceTransaction } = await import('../src/modules/invites/invite-acceptance.js')

const createdAt = new Date('2027-02-01T00:00:00.000Z')
const acceptedAt = new Date('2027-02-02T00:00:00.000Z')
const recipientEmail = 'recipient@example.test'
const restore: (() => void)[] = []

function stub(target: object, name: string, implementation: unknown) {
  const original = Reflect.get(target, name)
  Reflect.set(target, name, implementation)
  restore.push(() => { Reflect.set(target, name, original) })
}

afterEach(() => {
  for (const reset of restore.splice(0).reverse()) reset()
})

function invite(sequence: number, overrides?: Partial<WorkspaceInvite>): WorkspaceInvite {
  return {
    id: `00000000-0000-4000-8000-${String(sequence).padStart(12, '0')}`,
    inviterId: 'sender', inviteeEmail: recipientEmail, targetType: 'file', targetId: `file-${sequence}`,
    role: 'viewer', status: 'accepted', revokedAt: null, acceptedAt, createdAt, updatedAt: acceptedAt,
    ...overrides,
  }
}

test('sent listing scopes to the sender, enriches only a page, and continues across tied timestamps', async () => {
  const lastEmail = 'other@example.test'
  const rows = [...Array.from({ length: 50 }, (_, i) => invite(51 - i)), invite(1, { inviteeEmail: lastEmail })]
  const lookahead = rows.at(-1)
  const boundary = rows[49]
  assert.ok(lookahead && boundary)
  const activeSenderScope = { inviterId: 'sender', revokedAt: null, targetId: { not: '' } }
  let requests = 0
  stub(prisma.workspaceInvite, 'findMany', async ({ where, orderBy, take }: Prisma.WorkspaceInviteFindManyArgs) => {
    assert.deepEqual(orderBy, [{ createdAt: 'desc' }, { id: 'desc' }])
    assert.equal(take, 51)
    if (++requests === 1) {
      assert.deepEqual(where, activeSenderScope)
      return rows
    }
    assert.deepEqual(where, { ...activeSenderScope, OR: [
      { createdAt: { lt: boundary.createdAt } }, { createdAt: boundary.createdAt, id: { lt: boundary.id } },
    ] })
    return [lookahead]
  })
  stub(prisma.workspaceInvite, 'updateMany', () => assert.fail('GET must never write invitations'))
  stub(prisma.user, 'findUniqueOrThrow', () => assert.fail('Sent listing does not look up the requester email'))
  stub(prisma.user, 'findMany', async ({ where }: Prisma.UserFindManyArgs) => {
    assert.deepEqual(where, { email: { in: [requests === 1 ? recipientEmail : lastEmail] } })
    return [{ id: 'recipient', email: recipientEmail.toUpperCase(), name: 'Recipient' }]
  })
  stub(prisma.file, 'findMany', async ({ where }: Prisma.FileFindManyArgs) => {
    const expectedRows = requests === 1 ? rows.slice(0, 50) : [lookahead]
    assert.deepEqual(where, { status: 'active', OR: expectedRows.map(({ targetId }) => ({ id: targetId, userId: 'sender' })) })
    return []
  })

  const first = await listInvites('sender', inviteListQuery.parse({ direction: 'sent' }))
  assert.equal(first.sent.length, 50)
  assert.equal(first.sent[0]?.acceptedAt, acceptedAt.toISOString())
  assert.equal(first.sent[0]?.user?.id, 'recipient')
  assert.deepEqual(first.invites, first.sent)
  assert.deepEqual(first.received, [])
  assert.ok(first.nextSentCursor)
  const next = await listInvites('sender', inviteListQuery.parse({ direction: 'sent', sentCursor: first.nextSentCursor }))
  assert.deepEqual(next.sent.map(({ id }) => id), [lookahead.id])
  assert.equal(next.nextSentCursor, null)
  assert.equal(requests, 2)
})

test('received listing scopes to the actual account email and requires each inviter to own their target', async () => {
  stub(prisma.user, 'findUniqueOrThrow', async ({ where }: Prisma.UserFindUniqueOrThrowArgs) => {
    assert.deepEqual(where, { id: 'recipient' })
    return { email: recipientEmail }
  })
  stub(prisma.workspaceInvite, 'findMany', async ({ where }: Prisma.WorkspaceInviteFindManyArgs) => {
    assert.deepEqual(where, { inviteeEmail: recipientEmail, revokedAt: null, targetId: { not: '' } })
    return [invite(3), invite(2, { targetId: 'file-3', inviterId: 'other-owner' }), invite(1, { targetType: 'folder' })]
  })
  stub(prisma.user, 'findMany', () => assert.fail('Received listing does not enrich recipient accounts'))
  stub(prisma.file, 'findMany', async ({ where }: Prisma.FileFindManyArgs) => {
    assert.deepEqual(where, { status: 'active', OR: [{ id: 'file-3', userId: 'sender' }, { id: 'file-3', userId: 'other-owner' }] })
    return [{ id: 'file-3', userId: 'sender', name: 'Budget.pdf', mimeType: 'application/pdf', sizeBytes: 200n, folderId: null }]
  })
  stub(prisma.folder, 'findMany', async ({ where }: Prisma.FolderFindManyArgs) => {
    assert.deepEqual(where, { deletedAt: null, OR: [{ id: 'file-1', userId: 'sender' }] })
    return [{ id: 'file-1', userId: 'sender', name: 'Contracts' }]
  })

  const result = await listInvites('recipient', inviteListQuery.parse({ direction: 'received' }))
  assert.deepEqual(result.sent, [])
  assert.equal(result.received[0]?.target?.sizeBytes, '200')
  assert.equal(result.received[1]?.target, null)
  assert.equal(result.received[2]?.target?.name, 'Contracts')
})

test('listing validates cursor and direction inputs before database access', () => {
  for (const query of [{ direction: 'all' }, { sentCursor: ['a', 'b'] }, { receivedCursor: 'malformed' }]) {
    assert.equal(inviteListQuery.safeParse(query).success, false)
  }
})

test('account creation accepts only active targeted pending invitations within its transaction', async () => {
  const data = { name: 'Recipient', email: recipientEmail, passwordHash: 'unused', role: 'user' }
  const created = { id: 'recipient', createdAt, ...data }
  let writes = 0
  const tx = {
    user: { async create(input: Prisma.UserCreateArgs) {
      assert.deepEqual(input, { data })
      assert.equal(++writes, 1)
      return created
    } },
    workspaceInvite: { async updateMany(input: Prisma.WorkspaceInviteUpdateManyArgs) {
      assert.deepEqual(input, {
        where: { inviteeEmail: recipientEmail, status: 'pending', revokedAt: null, targetId: { not: '' } },
        data: { status: 'accepted', acceptedAt: createdAt },
      })
      assert.equal(++writes, 2)
    } },
  }
  stub(prisma, '$transaction', async (run: (client: typeof tx) => Promise<unknown>, options: unknown) => {
    assert.deepEqual(options, { isolationLevel: 'Serializable' })
    return await run(tx)
  })
  assert.deepEqual(await createUserWithInviteAcceptance(data), created)
  assert.equal(writes, 2)
})

test('invite transactions retry conflicts without an unbounded loop', async () => {
  const conflict = new Prisma.PrismaClientKnownRequestError('conflict', { code: 'P2034', clientVersion: 'test' })
  let attempts = 0
  stub(prisma, '$transaction', () => {
    attempts++
    throw conflict
  })
  await assert.rejects(withInviteAcceptanceTransaction(async () => assert.fail('fixture always conflicts')), { code: 'P2034' })
  assert.equal(attempts, 3)
})
