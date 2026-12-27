import { afterAll, beforeAll, beforeEach, test } from 'bun:test'
import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { once } from 'node:events'
import express from 'express'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test',
  FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4),
  TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { signAccessToken } = require('../src/utils/jwt.js') as typeof import('../src/utils/jwt.js')
const { encryptText, decryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { errorMiddleware } = require('../src/middleware/error.middleware.js') as typeof import('../src/middleware/error.middleware.js')
const { systemRouter } = require('../src/modules/system/system.routes.js') as typeof import('../src/modules/system/system.routes.js')

type Row = Record<string, any>

type ProviderConfigRow = {
  id: string
  userId: string | null
  provider: string
  status: string
  clientIdEncrypted: string
  clientSecretEncrypted: string
  redirectUri: string | null
  scopes: string[]
  createdAt: Date
}

const adminId = randomUUID()
const userId = randomUUID()
const disabledAdminId = randomUUID()
const adminToken = signAccessToken({ sub: adminId, sid: randomUUID() })
const userToken = signAccessToken({ sub: userId, sid: randomUUID() })
const disabledAdminToken = signAccessToken({ sub: disabledAdminId, sid: randomUUID() })

const users = new Map<string, { role: string; status: string }>([
  [adminId, { role: 'admin', status: 'active' }],
  [userId, { role: 'user', status: 'active' }],
  [disabledAdminId, { role: 'admin', status: 'disabled' }],
])

let activeRow: ProviderConfigRow | null = null
let disabledRow: ProviderConfigRow | null = null
const rootFindFirst: Row[] = []
const txCalls = {
  transactions: 0,
  findFirst: [] as Row[],
  updateMany: [] as Row[],
  create: [] as Row[],
}

function makeConfig(overrides: Partial<ProviderConfigRow> = {}): ProviderConfigRow {
  return {
    id: randomUUID(),
    userId: null,
    provider: 'google_drive',
    status: 'active',
    clientIdEncrypted: encryptText('previous-client-id'),
    clientSecretEncrypted: encryptText('previous-client-secret'),
    redirectUri: 'https://previous.example/callback',
    scopes: ['https://www.googleapis.com/auth/drive'],
    createdAt: new Date('2026-01-01T00:00:00.000Z'),
    ...overrides,
  }
}

const tx = {
  providerConfig: {
    findFirst: async (args: Row) => {
      txCalls.findFirst.push(args)
      if (args.where?.status === 'active') return activeRow ? { ...activeRow } : null
      if (args.where?.status === 'disabled') return disabledRow ? { ...disabledRow } : null
      return null
    },
    updateMany: async (args: Row) => {
      txCalls.updateMany.push(args)
      return { count: activeRow ? 1 : 0 }
    },
    create: async (args: Row) => {
      txCalls.create.push(args)
      return { id: 'created-google-config', ...args.data }
    },
  },
}

Reflect.set(prisma.userSession, 'findUnique', async () => ({
  expiresAt: new Date(Date.now() + 60_000),
  revokedAt: null,
}))
Reflect.set(prisma.user, 'findUnique', async ({ where }: Row) => {
  const row = users.get(where.id)
  return row ? { ...row } : null
})
Reflect.set(prisma.providerConfig, 'findFirst', async (args: Row) => {
  rootFindFirst.push(args)
  return activeRow ? { ...activeRow } : null
})
Reflect.set(prisma.providerConfig, 'updateMany', async () => {
  throw new Error('Root providerConfig.updateMany must not be called outside the transaction.')
})
Reflect.set(prisma.providerConfig, 'create', async () => {
  throw new Error('Root providerConfig.create must not be called outside the transaction.')
})
Reflect.set(prisma, '$transaction', async (callback: (client: typeof tx) => Promise<unknown>) => {
  txCalls.transactions++
  return callback(tx)
})

let base: string
let host: string
let server: ReturnType<ReturnType<typeof express>['listen']>

beforeAll(async () => {
  const app = express()
  app.use(express.json({ limit: '256kb' }))
  app.use('/system', systemRouter)
  app.use(errorMiddleware)
  server = app.listen(0, '127.0.0.1')
  await once(server, 'listening')
  const address = server.address()
  assert.ok(address && typeof address !== 'string')
  host = `127.0.0.1:${address.port}`
  base = `http://${host}/system`
})

beforeEach(() => {
  activeRow = null
  disabledRow = null
  rootFindFirst.length = 0
  txCalls.transactions = 0
  txCalls.findFirst.length = 0
  txCalls.updateMany.length = 0
  txCalls.create.length = 0
})

afterAll(() => new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve())))

async function call(method: string, path: string, data?: unknown, token: string | null = null) {
  const response = await fetch(`${base}${path}`, {
    method,
    headers: {
      ...(token ? { Authorization: `Bearer ${token}` } : {}),
      ...(data === undefined ? {} : { 'Content-Type': 'application/json' }),
    },
    body: data === undefined ? undefined : JSON.stringify(data),
  })
  const text = await response.text()
  return {
    status: response.status,
    body: text ? JSON.parse(text) : null,
  }
}

test('admin guard precedes update, OAuth and database subrouters', async () => {
  const guarded = [
    { method: 'GET', path: '/update-log' },
    { method: 'GET', path: '/google-config' },
    { method: 'POST', path: '/google-config', data: {} },
    { method: 'GET', path: '/backup' },
    { method: 'POST', path: '/restore' },
  ]

  for (const endpoint of guarded) {
    const unauthenticated = await call(endpoint.method, endpoint.path, endpoint.data)
    assert.equal(unauthenticated.status, 401, endpoint.path)
    assert.deepEqual(unauthenticated.body, { code: 'AUTH_REQUIRED', message: 'Bearer token required.' })

    const invalid = await call(endpoint.method, endpoint.path, endpoint.data, 'not-a-token')
    assert.equal(invalid.status, 401, endpoint.path)
    assert.deepEqual(invalid.body, { code: 'AUTH_INVALID_TOKEN', message: 'Invalid token.' })

    const nonAdmin = await call(endpoint.method, endpoint.path, endpoint.data, userToken)
    assert.equal(nonAdmin.status, 403, endpoint.path)
    assert.deepEqual(nonAdmin.body, { code: 'ADMIN_REQUIRED', message: 'Administrator access required.' })

    const disabledAdmin = await call(endpoint.method, endpoint.path, endpoint.data, disabledAdminToken)
    assert.equal(disabledAdmin.status, 403, endpoint.path)
    assert.deepEqual(disabledAdmin.body, { code: 'ADMIN_REQUIRED', message: 'Administrator access required.' })
  }

  assert.equal(rootFindFirst.length, 0)
  assert.equal(txCalls.transactions, 0)
  assert.equal(txCalls.findFirst.length, 0)
  assert.equal(txCalls.updateMany.length, 0)
  assert.equal(txCalls.create.length, 0)
})

test('admin reaches OAuth and database routers after passing the guard', async () => {
  const google = await call('GET', '/google-config', undefined, adminToken)
  assert.equal(google.status, 200)
  assert.deepEqual(google.body, {
    exists: false,
    defaultRedirectUri: `http://${host}/connected-accounts/google/callback`,
  })

  const backup = await call('GET', '/backup', undefined, adminToken)
  assert.equal(backup.status, 404)
  assert.deepEqual(backup.body, { code: 'NOT_FOUND', message: 'Database file not found.' })
})

test('POST /google-config rejects invalid OAuth input before starting a transaction', async () => {
  const cases = [
    { body: {}, message: 'Client ID is required.' },
    { body: { clientId: '   ' }, message: 'Client ID is required.' },
    { body: { clientId: 42 }, message: 'Client ID is required.' },
    { body: { clientId: 'client-id', redirectUri: 'ftp://example.com/cb' }, message: 'Invalid Google OAuth configuration.' },
    { body: { clientId: 'client-id', redirectUri: 'not-a-url' }, message: 'Invalid Google OAuth configuration.' },
    { body: { clientId: 'client-id', redirectUri: 'javascript:alert(1)' }, message: 'Invalid Google OAuth configuration.' },
  ]

  for (const entry of cases) {
    const response = await call('POST', '/google-config', entry.body, adminToken)
    assert.equal(response.status, 400, JSON.stringify(entry.body))
    assert.deepEqual(response.body, { code: 'BAD_REQUEST', message: entry.message })
  }

  assert.equal(rootFindFirst.length, 0)
  assert.equal(txCalls.transactions, 0)
  assert.equal(txCalls.findFirst.length, 0)
  assert.equal(txCalls.updateMany.length, 0)
  assert.equal(txCalls.create.length, 0)
})

test('POST /google-config retains the active secret inside a transaction', async () => {
  activeRow = makeConfig({ clientSecretEncrypted: encryptText('retain-active-secret') })

  const response = await call('POST', '/google-config', {
    clientId: '  new-client-id  ',
    redirectUri: 'https://example.com/oauth/callback',
  }, adminToken)

  assert.equal(response.status, 201)
  assert.deepEqual(response.body, {
    status: 'success',
    message: 'Global Google OAuth configuration updated successfully.',
    id: 'created-google-config',
  })
  assert.equal(txCalls.transactions, 1)
  assert.equal(txCalls.findFirst.length, 1)
  assert.deepEqual(txCalls.findFirst[0].where, {
    userId: null,
    provider: 'google_drive',
    status: 'active',
  })
  assert.deepEqual(txCalls.updateMany, [{
    where: { userId: null, provider: 'google_drive', status: 'active' },
    data: { status: 'disabled' },
  }])
  assert.equal(txCalls.create.length, 1)
  const data = txCalls.create[0].data
  assert.equal(data.userId, null)
  assert.equal(data.provider, 'google_drive')
  assert.equal(data.status, 'active')
  assert.equal(decryptText(data.clientIdEncrypted), 'new-client-id')
  assert.equal(decryptText(data.clientSecretEncrypted), 'retain-active-secret')
  assert.notEqual(data.clientSecretEncrypted, 'retain-active-secret')
  assert.equal(data.redirectUri, 'https://example.com/oauth/callback')
  assert.deepEqual(data.scopes, [
    'https://www.googleapis.com/auth/drive',
    'https://www.googleapis.com/auth/userinfo.email',
    'https://www.googleapis.com/auth/userinfo.profile',
  ])
})

test('POST /google-config falls back to the newest disabled secret and default redirect', async () => {
  disabledRow = makeConfig({
    status: 'disabled',
    clientSecretEncrypted: encryptText('retain-disabled-secret'),
  })

  const response = await call('POST', '/google-config', {
    clientId: 'new-client',
    redirectUri: '',
  }, adminToken)

  assert.equal(response.status, 201)
  assert.equal(txCalls.transactions, 1)
  assert.equal(txCalls.findFirst.length, 2)
  assert.equal(txCalls.findFirst[0].where.status, 'active')
  assert.equal(txCalls.findFirst[1].where.status, 'disabled')
  assert.equal(txCalls.updateMany.length, 1)
  assert.equal(txCalls.create.length, 1)
  assert.equal(decryptText(txCalls.create[0].data.clientSecretEncrypted), 'retain-disabled-secret')
  assert.equal(
    txCalls.create[0].data.redirectUri,
    `http://${host}/connected-accounts/google/callback`,
  )
})

test('POST /google-config requires a secret for first-time setup without writes', async () => {
  const response = await call('POST', '/google-config', { clientId: 'first-client' }, adminToken)

  assert.equal(response.status, 400)
  assert.deepEqual(response.body, {
    code: 'BAD_REQUEST',
    message: 'Client Secret is required for first-time setup.',
  })
  assert.equal(txCalls.transactions, 1)
  assert.equal(txCalls.findFirst.length, 2)
  assert.equal(txCalls.updateMany.length, 0)
  assert.equal(txCalls.create.length, 0)
})
