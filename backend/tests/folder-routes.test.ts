import assert from 'node:assert/strict'
import { mock, test, type TestContext } from 'node:test'
import type { Prisma } from '@prisma/client'
import { google } from '../src/modules/google/google-sdk.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@127.0.0.1:1/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const googleServicePath = require.resolve('../src/modules/google/google.service.js')
require(googleServicePath)
const getAuthedGoogleClient = mock.fn(async () => ({}))
const ensureGoogleAppFolder = mock.fn(async () => 'app-root')
const googleServiceModule = require.cache[googleServicePath]
assert.ok(googleServiceModule)
googleServiceModule.exports = { getAuthedGoogleClient, ensureGoogleAppFolder }

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { folderRouter } = require('../src/modules/folders/folder.routes.js') as typeof import('../src/modules/folders/folder.routes.js')

const ownerId = 'owner'
const timestamp = new Date('2026-01-02T03:04:05.000Z')
const providerFailure = 'private provider diagnostic: https://example.invalid/private'
const folderFields = {
  color: '#3b82f6',
  iconUrl: 'https://api.iconify.design/lucide:folder.svg',
  parentId: null,
  providerFolderId: null,
  createdAt: timestamp,
  updatedAt: timestamp,
}

type Request = { params?: { id: string }; query?: { all: string }; body?: unknown }
type Reply = { status: (code: number) => Reply; json: (body: unknown) => void }
type Route = { path: string; methods: Record<string, boolean>; stack: { handle: Handler }[] }
type Handler = (req: Request & { user: { id: string } }, res: Reply) => Promise<void>
type FolderRead = { where: Prisma.FolderWhereInput }

async function call(method: 'get' | 'post' | 'patch', request: Request = {}) {
  const path = method === 'patch' ? '/:id' : '/'
  const layers = folderRouter.stack as { route?: Route }[]
  const handler = layers.find(({ route }) => route?.path === path && route.methods[method])?.route
    ?.stack.at(-1)?.handle
  assert.ok(handler, `Missing ${method} ${path} handler`)
  let status = 200
  let body: unknown
  const response: Reply = {
    status(code) { status = code; return this },
    json(value) { body = value },
  }
  await handler({ query: { all: '1' }, ...request, user: { id: ownerId } }, response)
  return { status, body }
}

function stubDelegate<Args extends unknown[], Result>(
  t: TestContext,
  stub: { delegate: object; method: string; implementation: (...args: Args) => Result },
) {
  const { delegate, method, implementation } = stub
  const previous: unknown = Reflect.get(delegate, method)
  const replacement = t.mock.fn(implementation)
  assert.ok(Reflect.set(delegate, method, replacement))
  t.after(() => { Reflect.set(delegate, method, previous) })
  return replacement
}

function stubEffects(t: TestContext) {
  const providerCreate = t.mock.fn(async () => { throw new Error(providerFailure) })
  const drive = stubDelegate(t, { delegate: google, method: 'drive', implementation: () => ({ files: { create: providerCreate } }) })
  const account = stubDelegate(t, { delegate: prisma.connectedAccount, method: 'findFirst', implementation: async () => ({ id: 'account' }) })
  const create = stubDelegate(t, {
    delegate: prisma.folder,
    method: 'create',
    implementation: async ({ data }: { data: Prisma.FolderUncheckedCreateInput }) => ({
      ...folderFields,
      id: 'new-folder',
      name: data.name,
      parentId: data.parentId,
      providerFolderId: data.providerFolderId,
    }),
  })
  const update = stubDelegate(t, { delegate: prisma.folder, method: 'update', implementation: async () => { throw new Error('Unexpected link write') } })
  const updateMany = stubDelegate(t, { delegate: prisma.folder, method: 'updateMany', implementation: async () => { throw new Error('Unexpected folder update') } })
  const audit = stubDelegate(t, { delegate: prisma.auditLog, method: 'create', implementation: async () => ({}) })
  return { providerCreate, drive, account, create, update, updateMany, audit }
}

test('patch looks up only an active folder owned by the requester', async (t) => {
  const effects = stubEffects(t)
  const notFound = new Error('No matching folder')
  const lookup = stubDelegate(t, {
    delegate: prisma.folder,
    method: 'findFirstOrThrow',
    implementation: async (_args: FolderRead) => { throw notFound },
  })

  await assert.rejects(call('patch', { params: { id: 'foreign-folder' }, body: { name: 'new name' } }), notFound)
  assert.deepEqual(lookup.mock.calls[0]?.arguments[0]?.where, {
    id: 'foreign-folder', userId: ownerId, deletedAt: null,
  })
  assert.equal(effects.updateMany.mock.callCount(), 0)
  assert.equal(effects.drive.mock.callCount(), 0)
})

test('patch rejects moving a folder into itself or a nested descendant before any writes', async (t) => {
  const effects = stubEffects(t)
  const lookup = stubDelegate(t, { delegate: prisma.folder, method: 'findFirstOrThrow', implementation: async (_args: FolderRead) => ({
    userId: ownerId,
    providerFolderId: 'linked-root',
    connectedAccount: { id: 'account' },
  }) })
  const descendants = stubDelegate(t, { delegate: prisma.folder, method: 'findMany', implementation: async (_args: FolderRead) => [
    { id: 'grandchild', parentId: 'child' },
    { id: 'child', parentId: 'root' },
  ] })

  for (const parentId of ['root', 'grandchild']) {
    const result = await call('patch', { params: { id: 'root' }, body: { parentId } })
    assert.equal(result.status, 400)
    assert.ok(result.body && typeof result.body === 'object' && 'code' in result.body)
    assert.equal(result.body.code, 'FOLDER_INVALID_PARENT')
  }
  assert.deepEqual(lookup.mock.calls.map(({ arguments: [args] }) => args.where), [
    { id: 'root', userId: ownerId, deletedAt: null },
    { id: 'grandchild', userId: ownerId, deletedAt: null },
  ])
  assert.deepEqual(descendants.mock.calls[0]?.arguments[0]?.where, { userId: ownerId, deletedAt: null })
  assert.equal(effects.updateMany.mock.callCount(), 0)
  assert.equal(effects.drive.mock.callCount(), 0)
})

test('provider creation failure still persists and returns a usable local folder without leaking diagnostics', async (t) => {
  const effects = stubEffects(t)
  const log = t.mock.method(console, 'error', () => {})

  const result = await call('post', { body: { name: 'Local folder' } })

  assert.equal(effects.providerCreate.mock.callCount(), 1)
  assert.equal(effects.create.mock.callCount(), 1)
  const data = effects.create.mock.calls[0]?.arguments[0]?.data
  assert.equal(data?.userId, ownerId)
  assert.equal(data?.providerFolderId, null)
  assert.equal(effects.audit.mock.callCount(), 1)
  assert.deepEqual(result, {
    status: 201,
    body: { folder: {
      ...folderFields,
      id: 'new-folder',
      name: 'Local folder',
      createdAt: timestamp.toISOString(),
      updatedAt: timestamp.toISOString(),
    } },
  })
  assert.doesNotMatch(JSON.stringify(log.mock.calls.map(({ arguments: args }) => args)), /private provider diagnostic|example\.invalid/)
})

test('listing already-linked folders does not look up an account or do provider work', async (t) => {
  const effects = stubEffects(t)
  const folder = { ...folderFields, id: 'linked', name: 'Linked', providerFolderId: 'drive-id' }
  const listing = stubDelegate(t, { delegate: prisma.folder, method: 'findMany', implementation: async (_args: FolderRead) => [folder] })
  const authCalls = getAuthedGoogleClient.mock.callCount()
  const appFolderCalls = ensureGoogleAppFolder.mock.callCount()

  assert.deepEqual(await call('get'), {
    status: 200,
    body: { folders: [{ ...folder, createdAt: timestamp.toISOString(), updatedAt: timestamp.toISOString() }] },
  })
  assert.deepEqual(listing.mock.calls[0]?.arguments[0]?.where, { userId: ownerId, deletedAt: null })
  assert.equal(effects.account.mock.callCount(), 0)
  assert.equal(effects.drive.mock.callCount(), 0)
  assert.equal(effects.update.mock.callCount(), 0)
  assert.equal(getAuthedGoogleClient.mock.callCount(), authCalls)
  assert.equal(ensureGoogleAppFolder.mock.callCount(), appFolderCalls)
})
