import { afterEach, beforeEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import assert from 'node:assert/strict'
import type { Prisma } from '@prisma/client'
import { google } from '../src/modules/google/google-sdk.js'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@127.0.0.1:1/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const googleService = await import('../src/modules/google/google.service.js')
const getAuthedGoogleClient = mock(async () => ({}))
const ensureGoogleAppFolder = mock(async () => 'app-root')
beforeEach(() => {
  spyOn(googleService, 'getAuthedGoogleClient').mockImplementation(getAuthedGoogleClient as unknown as typeof googleService.getAuthedGoogleClient)
  spyOn(googleService, 'ensureGoogleAppFolder').mockImplementation(ensureGoogleAppFolder)
})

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

type Request = { params?: { id: string }; query?: Record<string, string>; body?: unknown }
type Reply = { status: (code: number) => Reply; json: (body: unknown) => void }
type Route = { path: string; methods: Record<string, boolean>; stack: { handle: Handler }[] }
type Handler = (req: Request & { user: { id: string } }, res: Reply) => Promise<void>
type FolderRead = { where: Prisma.FolderWhereInput }

async function call(method: 'get' | 'post' | 'patch', request: Request = {}, path = method === 'patch' ? '/:id' : '/') {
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
  stub: { delegate: object; method: string; implementation: (...args: Args) => Result },
) {
  const { delegate, method, implementation } = stub
  const previous: unknown = Reflect.get(delegate, method)
  const replacement = mock(implementation)
  assert.ok(Reflect.set(delegate, method, replacement))
  onTestFinished(() => { Reflect.set(delegate, method, previous) })
  return replacement
}

function stubEffects(createProvider = async (): Promise<{ data: { id: string } }> => { throw new Error(providerFailure) }) {
  const providerCreate = mock(createProvider)
  const drive = stubDelegate({ delegate: google, method: 'drive', implementation: () => ({ files: { create: providerCreate } }) })
  const account = stubDelegate({ delegate: prisma.connectedAccount, method: 'findFirst', implementation: async () => ({ id: 'account' }) })
  const create = stubDelegate({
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
  const update = stubDelegate({ delegate: prisma.folder, method: 'update', implementation: async () => { throw new Error('Unexpected link write') } })
  const updateMany = stubDelegate({ delegate: prisma.folder, method: 'updateMany', implementation: async (_args: Prisma.FolderUpdateManyArgs): Promise<{ count: number }> => { throw new Error('Unexpected folder update') } })
  const audit = stubDelegate({ delegate: prisma.auditLog, method: 'create', implementation: async () => ({}) })
  return { providerCreate, drive, account, create, update, updateMany, audit }
}

test('patch looks up only an active folder owned by the requester', async () => {
  const effects = stubEffects()
  const notFound = new Error('No matching folder')
  const lookup = stubDelegate({
    delegate: prisma.folder,
    method: 'findFirstOrThrow',
    implementation: async (_args: FolderRead) => { throw notFound },
  })

  await assert.rejects(call('patch', { params: { id: 'foreign-folder' }, body: { name: 'new name' } }), notFound)
  assert.deepEqual(lookup.mock.calls[0][0]?.where, {
    id: 'foreign-folder', userId: ownerId, deletedAt: null,
  })
  assert.equal(effects.updateMany.mock.calls.length, 0)
  assert.equal(effects.drive.mock.calls.length, 0)
})

test('patch rejects moving a folder into itself or a nested descendant before any writes', async () => {
  const effects = stubEffects()
  const lookup = stubDelegate({ delegate: prisma.folder, method: 'findFirstOrThrow', implementation: async (_args: FolderRead) => ({
    userId: ownerId,
    providerFolderId: 'linked-root',
    connectedAccount: { id: 'account' },
  }) })
  const descendants = stubDelegate({ delegate: prisma.folder, method: 'findMany', implementation: async (_args: FolderRead) => [
    { id: 'grandchild', parentId: 'child' },
    { id: 'child', parentId: 'root' },
  ] })

  for (const parentId of ['root', 'grandchild']) {
    const result = await call('patch', { params: { id: 'root' }, body: { parentId } })
    assert.equal(result.status, 400)
    assert.ok(result.body && typeof result.body === 'object' && 'code' in result.body)
    assert.equal(result.body.code, 'FOLDER_INVALID_PARENT')
  }
  assert.deepEqual(lookup.mock.calls.map(([args]) => args.where), [
    { id: 'root', userId: ownerId, deletedAt: null },
    { id: 'grandchild', userId: ownerId, deletedAt: null },
  ])
  assert.deepEqual(descendants.mock.calls[0][0]?.where, { userId: ownerId, deletedAt: null })
  assert.equal(effects.updateMany.mock.calls.length, 0)
  assert.equal(effects.drive.mock.calls.length, 0)
})

test('provider creation failure still persists and returns a usable local folder without leaking diagnostics', async () => {
  const effects = stubEffects()
  const log = spyOn(console, 'error').mockImplementation(() => {})

  const result = await call('post', { body: { name: 'Local folder' } })

  assert.equal(effects.providerCreate.mock.calls.length, 1)
  assert.equal(effects.create.mock.calls.length, 1)
  const data = effects.create.mock.calls[0][0]?.data
  assert.equal(data?.userId, ownerId)
  assert.equal(data?.providerFolderId, null)
  assert.equal(effects.audit.mock.calls.length, 1)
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
  assert.doesNotMatch(JSON.stringify(log.mock.calls), /private provider diagnostic|example\.invalid/)
})

test('both folder listings return local data without looking up an account or repairing links', async () => {
  const effects = stubEffects()
  const folder = { ...folderFields, id: 'local', name: 'Local folder' }
  const listing = stubDelegate({ delegate: prisma.folder, method: 'findMany', implementation: async (_args: Prisma.FolderFindManyArgs) => [folder] })
  const authCalls = getAuthedGoogleClient.mock.calls.length
  const appFolderCalls = ensureGoogleAppFolder.mock.calls.length

  for (const path of ['/', '/recent']) {
    assert.deepEqual(await call('get', {}, path), {
      status: 200,
      body: { folders: [{ ...folder, createdAt: timestamp.toISOString(), updatedAt: timestamp.toISOString() }] },
    })
  }
  assert.deepEqual(listing.mock.calls[0][0]?.where, { userId: ownerId, deletedAt: null })
  assert.equal(listing.mock.calls[1][0]?.take, 4)
  assert.equal(effects.account.mock.calls.length, 0)
  assert.equal(effects.drive.mock.calls.length, 0)
  assert.equal(effects.update.mock.calls.length, 0)
  assert.equal(getAuthedGoogleClient.mock.calls.length, authCalls)
  assert.equal(ensureGoogleAppFolder.mock.calls.length, appFolderCalls)
})

test('explicit link repair is owner-scoped and coalesces duplicate requests', async () => {
  const effects = stubEffects(async () => ({ data: { id: 'drive-id' } }))
  const folder = { ...folderFields, id: 'local', name: 'Local folder' }
  const notFound = new Error('No matching folder')
  const lookup = stubDelegate({ delegate: prisma.folder, method: 'findFirstOrThrow', implementation: async ({ where }: FolderRead) => {
    if (where.id !== folder.id) throw notFound
    return folder
  } })
  effects.updateMany.mockImplementation(async () => ({ count: 1 }))
  const link = (id: string) => call('post', { params: { id } }, '/:id/provider-link')
  await assert.rejects(link('foreign'), notFound)
  assert.equal(effects.account.mock.calls.length, 0)
  assert.deepEqual(await Promise.all([link(folder.id), link(folder.id)]), [
    { status: 200, body: { providerFolderId: 'drive-id' } }, { status: 200, body: { providerFolderId: 'drive-id' } },
  ])
  assert.deepEqual(lookup.mock.calls.map(([args]) => args.where), [
    { id: 'foreign', userId: ownerId, deletedAt: null },
    { id: folder.id, userId: ownerId, deletedAt: null },
    { id: folder.id, userId: ownerId, deletedAt: null },
  ])
  assert.equal(effects.providerCreate.mock.calls.length, 1)
  assert.deepEqual(effects.updateMany.mock.calls[0]?.[0], {
    where: { id: folder.id, userId: ownerId, deletedAt: null, name: folder.name, parentId: null, providerFolderId: null },
    data: { providerFolderId: 'drive-id', connectedAccountId: 'account' },
  })
})

afterEach(() => { mock.restore() })
