import { onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import { DeleteObjectCommand, HeadBucketCommand, HeadObjectCommand, PutObjectCommand, S3Client } from '@aws-sdk/client-s3'
import type { Prisma } from '@prisma/client'
import type { AuthRequest } from '../src/middleware/auth.middleware.js'

Object.assign(process.env, { DATABASE_URL: 'mysql://unused:unused@127.0.0.1:1/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4) })

const { prisma } = await import('../src/config/prisma.js')
const { connectedAccountRouter } = await import('../src/modules/connected-accounts/connected-account.routes.js')

function replace(target: object, key: string, implementation: (...args: never[]) => unknown) {
  const original: unknown = Reflect.get(target, key)
  onTestFinished(() => { Reflect.set(target, key, original) })
  Reflect.set(target, key, implementation)
}

type Reply = { status: (code: number) => Reply; json: (value: unknown) => void }
type Handler = (req: Pick<AuthRequest, 'params' | 'body' | 'user'>, res: Reply) => Promise<void>

async function post(path: string, { id, body }: { id?: string; body?: unknown }) {
  const layers = connectedAccountRouter.stack as { route?: { path: string; stack: { handle: Handler }[] } }[]
  const handler = layers.find(({ route }) => route?.path === path)?.route?.stack.at(-1)?.handle
  assert.ok(handler)
  let status = 200
  let response: unknown
  await handler({ params: id === undefined ? {} : { id }, body, user: { id: 'owner', sessionId: 'session' } }, {
    status(code) { status = code; return this },
    json(value) { response = value },
  })
  return { status, response }
}

test('manual S3 refresh coalesces audits, returns cached display data, and never lists', async () => {
  const quota = { usedBytes: 80n, totalBytes: 100n, availableBytes: 20n, trashBytes: null }
  let owned = true
  let queued = 0
  replace(prisma.connectedAccount, 'findFirstOrThrow', async ({ where }: Prisma.ConnectedAccountFindFirstOrThrowArgs) => {
    assert.deepEqual(where, { id: 'account', userId: 'owner', status: 'connected' })
    if (!owned) throw new Error('not found')
    return { provider: 's3', storageAccount: quota }
  })
  replace(prisma.compressionQuotaRefresh, 'createMany', async ({ data, skipDuplicates }: Prisma.CompressionQuotaRefreshCreateManyArgs) => {
    assert.equal(skipDuplicates, true)
    assert.equal(Array.isArray(data) ? data[0]?.accountId : data.accountId, 'account')
    queued++
  })
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async () => assert.fail('Refresh must not call S3'))
  onTestFinished(() => { send.mockRestore() })
  assert.deepEqual(await post('/:id/sync-quota', { id: 'account' }), {
    status: 202, response: { quota: { usedBytes: '80', totalBytes: '100', availableBytes: '20', trashBytes: null }, auditQueued: true },
  })
  owned = false
  await assert.rejects(post('/:id/sync-quota', { id: 'account' }), /not found/)
  assert.equal(queued, 1)
  assert.equal(send.mock.calls.length, 0)
})

test('connect and reconnect check credentials and queue an audit without listing', async () => {
  const bucket = 'fixture'
  const body = { name: 'fixture', bucket, region: 'us-east-1', accessKeyId: 'fixture', secretAccessKey: 'fixture' }
  const revisions = new Set<string>()
  let locked = false
  replace(prisma, '$transaction', async (run: (tx: Prisma.TransactionClient) => Promise<unknown>) => await run(prisma))
  replace(prisma, '$queryRaw', async (sql: TemplateStringsArray, owner: string, providerAccountId: string) => {
    assert.match(sql.join(''), /FOR UPDATE OF s/)
    assert.equal(owner, 'owner')
    assert.equal(providerAccountId, 'fixture:us-east-1')
    locked = true
  })
  replace(prisma.connectedAccount, 'upsert', async () => {
    assert.ok(locked)
    locked = false
    return { id: 'account', storageAccount: { usedBytes: 0n, totalBytes: null, availableBytes: null, trashBytes: null } }
  })
  replace(prisma.compressionQuotaRefresh, 'upsert', async ({ where, create, update }: Prisma.CompressionQuotaRefreshUpsertArgs) => {
    assert.equal(where.accountId, 'account')
    assert.equal(create.revision, update.revision)
    revisions.add(create.revision)
  })
  const commands: string[] = []
  const send = spyOn(S3Client.prototype, 'send').mockImplementation(async (command: unknown) => {
    assert.ok(command instanceof HeadBucketCommand || command instanceof PutObjectCommand || command instanceof HeadObjectCommand || command instanceof DeleteObjectCommand)
    assert.equal(command.input.Bucket, bucket)
    commands.push(command.constructor.name)
    return command instanceof HeadObjectCommand ? { ETag: '"fixture"' } : {}
  })
  onTestFinished(() => { send.mockRestore() })
  assert.equal((await post('/s3', { body })).status, 201)
  assert.equal((await post('/s3', { body })).status, 201)
  assert.equal(revisions.size, 2)
  const probe = ['HeadBucketCommand', 'PutObjectCommand', 'HeadObjectCommand', 'DeleteObjectCommand']
  assert.deepEqual(commands, [...probe, ...probe])
})
