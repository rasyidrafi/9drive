import assert from 'node:assert/strict'
import { test, type TestContext } from 'node:test'

Object.assign(process.env, {
  DATABASE_URL: 'mysql://test:test@localhost/test', FRONTEND_URL: 'http://localhost',
  JWT_ACCESS_SECRET: 'test-only'.repeat(4), TOKEN_ENCRYPTION_KEY: 'test-only'.repeat(4),
})

const { prisma } = require('../src/config/prisma.js') as typeof import('../src/config/prisma.js')
const { google } = require('../src/modules/google/google-sdk.js') as typeof import('../src/modules/google/google-sdk.js')
const { decryptText, encryptText } = require('../src/utils/crypto.js') as typeof import('../src/utils/crypto.js')
const { ensureGoogleAppFolder, getAuthedGoogleClient } = require('../src/modules/google/google.service.js') as typeof import('../src/modules/google/google.service.js')

let sequence = 0

function accountFor(label: string, overrides: Record<string, unknown> = {}) {
  const id = `${label}-${++sequence}`
  return {
    id,
    userId: `owner-${id}`,
    providerConfigId: 'provider-config',
    providerAccountId: `provider-account-${id}`,
    provider: 'google_drive',
    status: 'connected',
    accessTokenEncrypted: encryptText(`access-${id}`),
    refreshTokenEncrypted: encryptText(`refresh-${id}`),
    tokenExpiresAt: new Date(Date.now() + 3_600_000),
    ...overrides,
  }
}

function replace(t: TestContext, target: object, name: string, implementation: Function) {
  const original = Reflect.get(target, name)
  Reflect.set(target, name, implementation)
  t.after(() => { Reflect.set(target, name, original) })
}

function mockProviderConfig(t: TestContext) {
  replace(t, prisma.providerConfig, 'findUniqueOrThrow', async () => ({
    clientIdEncrypted: encryptText('client-id'),
    clientSecretEncrypted: encryptText('client-secret'),
    redirectUri: 'http://localhost/oauth/google/callback',
  }))
}

function mockOAuth(t: TestContext, refresh: (credentials: any) => Promise<any> = async () => { throw new Error('unexpected refresh') }) {
  let clientCount = 0
  class FakeOAuth {
    credentials: any = {}
    constructor() { clientCount++ }
    setCredentials(credentials: any) { this.credentials = { ...this.credentials, ...credentials } }
    async refreshAccessToken() { return refresh(this.credentials) }
    async getAccessToken() { return { token: this.credentials.access_token } }
  }
  replace(t, google.auth, 'OAuth2', FakeOAuth)
  return { clientCount: () => clientCount }
}

function mockCredentialUpdate(t: TestContext, updates: any[]) {
  replace(t, prisma.connectedAccount, 'update', async ({ where, data }: any) => {
    updates.push({ where, data })
    return { ...data }
  })
}

test('explicit parents bypass app folder discovery entirely', async t => {
  const account = accountFor('explicit')
  replace(t, prisma.providerConfig, 'findUniqueOrThrow', async () => { throw new Error('provider config must not be loaded') })
  replace(t, google, 'drive', () => { throw new Error('Drive must not be called') })
  assert.equal(await ensureGoogleAppFolder(account as any, 'explicit-folder'), 'explicit-folder')
})

test('concurrent app folder discovery is coalesced and cached per account and owner', async t => {
  const account = accountFor('folder-cache')
  mockProviderConfig(t)
  mockOAuth(t)
  let lists = 0
  let creates = 0
  let releaseList!: () => void
  const listGate = new Promise<void>((resolve) => { releaseList = resolve })
  replace(t, google, 'drive', () => ({
    files: {
      list: async () => {
        lists++
        await listGate
        return { data: { files: [] } }
      },
      create: async () => {
        creates++
        return { data: { id: 'created-app-folder' } }
      },
    },
  }))

  const first = ensureGoogleAppFolder(account as any)
  const second = ensureGoogleAppFolder({ ...account } as any)
  await new Promise((resolve) => setImmediate(resolve))
  releaseList()
  assert.deepEqual(await Promise.all([first, second]), ['created-app-folder', 'created-app-folder'])
  assert.equal(lists, 1)
  assert.equal(creates, 1)
  assert.equal(await ensureGoogleAppFolder(account as any), 'created-app-folder')
  assert.equal(lists, 1)
  assert.equal(creates, 1)
})

test('failed folder discovery is retried and different accounts do not share results', async t => {
  const first = accountFor('folder-retry', { accessTokenEncrypted: encryptText('folder-token-a') })
  const second = accountFor('folder-retry', { accessTokenEncrypted: encryptText('folder-token-b') })
  mockProviderConfig(t)
  mockOAuth(t)
  const listCounts = new Map<string, number>()
  const folderForToken: Record<string, string> = { 'folder-token-a': 'folder-a', 'folder-token-b': 'folder-b' }
  replace(t, google, 'drive', ({ auth }: any) => ({
    files: {
      list: async () => {
        const token = auth.credentials.access_token
        const count = (listCounts.get(token) ?? 0) + 1
        listCounts.set(token, count)
        if (token === 'folder-token-a' && count === 1) throw new Error('temporary Drive failure')
        return { data: { files: [{ id: folderForToken[token] }] } }
      },
      create: async () => { throw new Error('unexpected create') },
    },
  }))

  const failed = await Promise.allSettled([ensureGoogleAppFolder(first as any), ensureGoogleAppFolder(first as any)])
  assert.ok(failed.every((result) => result.status === 'rejected'))
  assert.equal(listCounts.get('folder-token-a'), 1)
  assert.equal(await ensureGoogleAppFolder(first as any), 'folder-a')
  assert.equal(await ensureGoogleAppFolder(second as any), 'folder-b')
  assert.equal(await ensureGoogleAppFolder(first as any), 'folder-a')
  assert.equal(listCounts.get('folder-token-a'), 2)
  assert.equal(listCounts.get('folder-token-b'), 1)
})

test('concurrent near-expiry token refreshes coalesce and stale snapshots reuse the new token', async t => {
  const account = accountFor('token-coalesce', { tokenExpiresAt: new Date(Date.now() - 1_000) })
  mockProviderConfig(t)
  let refreshes = 0
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
  mockOAuth(t, async () => {
    refreshes++
    await refreshGate
    return { credentials: { access_token: 'fresh-access-token', expiry_date: Date.now() + 3_600_000 } }
  })
  const updates: any[] = []
  mockCredentialUpdate(t, updates)

  const first = getAuthedGoogleClient(account as any)
  const second = getAuthedGoogleClient({ ...account } as any)
  await new Promise((resolve) => setImmediate(resolve))
  releaseRefresh()
  const [firstClient, secondClient] = await Promise.all([first, second]) as any[]
  assert.equal(refreshes, 1)
  assert.equal(updates.length, 1)
  assert.equal(decryptText(updates[0].data.accessTokenEncrypted), 'fresh-access-token')
  assert.equal(firstClient.credentials.access_token, 'fresh-access-token')
  assert.equal(secondClient.credentials.access_token, 'fresh-access-token')

  const staleClient = await getAuthedGoogleClient(account as any) as any
  assert.equal(refreshes, 1)
  assert.equal(staleClient.credentials.access_token, 'fresh-access-token')
})

test('failed token refreshes retry and concurrent refreshes stay isolated by owner and credential', async t => {
  const first = accountFor('token-retry', { tokenExpiresAt: new Date(Date.now() - 1_000) })
  const second = accountFor('token-other', { tokenExpiresAt: new Date(Date.now() - 1_000) })
  mockProviderConfig(t)
  let failedOnce = false
  const seen: string[] = []
  mockOAuth(t, async (credentials) => {
    seen.push(credentials.refresh_token)
    if (credentials.refresh_token === decryptText(first.refreshTokenEncrypted) && !failedOnce) {
      failedOnce = true
      throw new Error('temporary refresh failure')
    }
    return { credentials: { access_token: `fresh-${credentials.refresh_token}`, expiry_date: Date.now() + 3_600_000 } }
  })
  const updates: any[] = []
  mockCredentialUpdate(t, updates)

  await assert.rejects(getAuthedGoogleClient(first as any), /temporary refresh failure/)
  const retried = await getAuthedGoogleClient(first as any) as any
  assert.equal(retried.credentials.access_token, `fresh-${decryptText(first.refreshTokenEncrypted)}`)
  assert.equal(updates.length, 1)

  const [secondA, secondB] = await Promise.all([
    getAuthedGoogleClient(second as any),
    getAuthedGoogleClient({ ...second } as any),
  ]) as any[]
  assert.equal(secondA.credentials.access_token, `fresh-${decryptText(second.refreshTokenEncrypted)}`)
  assert.equal(secondB.credentials.access_token, `fresh-${decryptText(second.refreshTokenEncrypted)}`)
  assert.equal(updates.length, 2)
  assert.deepEqual(seen, [
    decryptText(first.refreshTokenEncrypted),
    decryptText(first.refreshTokenEncrypted),
    decryptText(second.refreshTokenEncrypted),
  ])
})

test('a stale refresh cannot overwrite credentials changed during reconnect', async t => {
  const account = accountFor('token-reconnect', { tokenExpiresAt: new Date(Date.now() - 1_000) })
  mockProviderConfig(t)
  let releaseRefresh!: () => void
  const refreshGate = new Promise<void>((resolve) => { releaseRefresh = resolve })
  mockOAuth(t, async () => {
    await refreshGate
    return { credentials: { access_token: 'stale-refreshed-token', expiry_date: Date.now() + 3_600_000 } }
  })
  let updates = 0
  replace(t, prisma.connectedAccount, 'update', async ({ where }: any) => {
    updates++
    assert.equal(where.id, account.id)
    assert.equal(where.userId, account.userId)
    assert.equal(where.refreshTokenEncrypted, account.refreshTokenEncrypted)
    assert.equal(where.accessTokenEncrypted, account.accessTokenEncrypted)
    assert.equal(where.tokenExpiresAt.getTime(), account.tokenExpiresAt.getTime())
    const missing = new Error('Record not found') as Error & { code?: string }
    missing.code = 'P2025'
    throw missing
  })
  replace(t, prisma.connectedAccount, 'findUnique', async ({ where }: any) => {
    assert.equal(where.id, account.id)
    return {
      ...account,
      accessTokenEncrypted: encryptText('reconnected-token'),
      refreshTokenEncrypted: encryptText('reconnected-refresh-token'),
      tokenExpiresAt: new Date(Date.now() + 3_600_000),
    }
  })

  const pending = getAuthedGoogleClient(account as any)
  await new Promise((resolve) => setImmediate(resolve))
  const rejection = assert.rejects(pending, /credentials changed/)
  releaseRefresh()
  await rejection
  assert.equal(updates, 1)
})

test('a refresh superseded by another worker uses the current credential without overwriting it', async t => {
  const account = accountFor('token-superseded', { tokenExpiresAt: new Date(Date.now() - 1_000) })
  mockProviderConfig(t)
  mockOAuth(t, async () => ({
    credentials: { access_token: 'stale-refreshed-token', expiry_date: Date.now() + 3_600_000 },
  }))
  let updates = 0
  replace(t, prisma.connectedAccount, 'update', async ({ where }: any) => {
    updates++
    assert.equal(where.id, account.id)
    assert.equal(where.userId, account.userId)
    const missing = new Error('Record not found') as Error & { code?: string }
    missing.code = 'P2025'
    throw missing
  })
  replace(t, prisma.connectedAccount, 'findUnique', async ({ where }: any) => {
    assert.equal(where.id, account.id)
    return {
      ...account,
      accessTokenEncrypted: encryptText('other-worker-token'),
      tokenExpiresAt: new Date(Date.now() + 3_600_000),
    }
  })

  const client = await getAuthedGoogleClient(account as any) as any
  assert.equal(updates, 1)
  assert.equal(client.credentials.access_token, 'other-worker-token')
})
