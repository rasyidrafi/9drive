import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Bundle the real modules to resolve Vite's alias and import.meta.env without a server.
const entry = 'api-refresh-test-entry'
const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId: (id) => id === entry ? `\0${entry}` : null,
    load: (id) => id === `\0${entry}` ? `export * from '@/lib/api'; export * from '@/lib/auth'` : null,
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { apiFetch, apiBlob, setAuthSession, clearAuthSession, getAccessToken, getSessionId, getStoredUser, onSessionChange, setAccessToken } =
  await import(`data:text/javascript;base64,${Buffer.from(output.find((item) => item.type === 'chunk').code).toString('base64')}`)

const user = { id: 'user', name: 'Test User', email: 'user@example.test' }
const replacementUser = { id: 'replacement', name: 'Other User', email: 'other@example.test' }

beforeEach(() => {
  const storage = new Map()
  Object.defineProperty(globalThis, 'localStorage', {
    configurable: true,
    value: {
      getItem: (key) => storage.get(key) ?? null,
      setItem: (key, value) => storage.set(key, String(value)),
      removeItem: (key) => storage.delete(key),
    },
  })
  setAuthSession({ accessToken: 'expired', sessionId: 'refresh', user })
})

function deferred() {
  let resolve
  const promise = new Promise((done) => { resolve = done })
  return { promise, resolve }
}

const unauthorized = (message = 'Unauthorized') => Response.json({ message }, { status: 401 })
const pathOf = (url) => new URL(url, 'https://example.test').pathname.replace(/^\/api\//, '/')

for (const accessToken of ['renewed', 'expired']) {
  test(`concurrent and late 401s share one refresh with a ${accessToken === 'renewed' ? 'new' : 'reissued'} token`, async () => {
    const refresh = deferred()
    const late = deferred()
    const calls = []
    spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      const path = pathOf(url)
      const auth = new Headers(options.headers).get('Authorization')
      const isRetry = calls.some(([calledPath]) => calledPath === path)
      calls.push([path, auth])
      if (path === '/auth/refresh') {
        assert.deepEqual(JSON.parse(options.body), { sessionId: 'refresh' })
        assert.equal(options.credentials, 'include')
        assert.equal(new Headers(options.headers).get('X-9drive-Browser'), '1')
        return refresh.promise
      }
      if (isRetry) {
        assert.equal(auth, `Bearer ${accessToken}`)
        return Response.json({ path })
      }
      return path === '/late' ? late.promise : unauthorized()
    })

    const first = apiFetch('/first')
    const second = apiFetch('/second')
    const last = apiFetch('/late')
    await nextTurn()
    assert.equal(calls.filter(([path]) => path === '/auth/refresh').length, 1)
    refresh.resolve(Response.json({ accessToken }))
    assert.deepEqual(await Promise.all([first, second]), [{ path: '/first' }, { path: '/second' }])
    late.resolve(unauthorized())
    assert.deepEqual(await last, { path: '/late' })
    assert.equal(calls.filter(([path]) => path === '/auth/refresh').length, 1)
  })
}

for (const status of [503, 429]) {
  test(`concurrent callers receive refresh HTTP ${status} without losing the session and can retry later`, async () => {
    const refresh = deferred()
    const calls = []
    const onChange = mock()
    onTestFinished(onSessionChange(onChange))
    spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
      const path = pathOf(url)
      calls.push(path)
      if (path === '/auth/refresh') {
        return calls.filter((path) => path === '/auth/refresh').length === 1
          ? refresh.promise : Response.json({ accessToken: 'renewed' })
      }
      return new Headers(options.headers).get('Authorization') === 'Bearer renewed'
        ? Response.json({ path }) : unauthorized()
    })

    const expected = { status, code: 'TRY_LATER', message: 'Renewal unavailable', retryAfter: '2' }
    const failures = Promise.all([
      assert.rejects(apiFetch('/auth/me'), expected),
      assert.rejects(apiBlob('/download'), expected),
    ])
    await nextTurn()
    assert.deepEqual(calls, ['/auth/me', '/download', '/auth/refresh'])
    refresh.resolve(Response.json({ code: expected.code, message: expected.message }, {
      status, headers: { 'Retry-After': '2' },
    }))
    await failures
    assert.equal(getAccessToken(), 'expired')
    assert.equal(getSessionId(), 'refresh')
    assert.deepEqual(getStoredUser(), user)
    assert.equal(onChange.mock.calls.length, 0)

    assert.deepEqual(await apiFetch('/auth/me'), { path: '/auth/me' })
    assert.deepEqual(calls.slice(3), ['/auth/me', '/auth/refresh', '/auth/me'])
    assert.equal(getAccessToken(), 'renewed')
  })
}

test('network and invalid refresh responses leave the session intact', async () => {
  const networkFailure = new TypeError('Connection lost')
  let attempts = 0
  spyOn(globalThis, 'fetch').mockImplementation(async (url) => {
    if (pathOf(url) !== '/auth/refresh') return unauthorized()
    if (++attempts === 1) throw networkFailure
    return Response.json({ accessToken: null })
  })

  await assert.rejects(apiFetch('/auth/me'), (error) => error === networkFailure)
  await assert.rejects(apiFetch('/auth/me'), { message: 'Invalid session refresh response' })
  assert.equal(getAccessToken(), 'expired')
  assert.equal(getSessionId(), 'refresh')
  assert.deepEqual(getStoredUser(), user)
})

test('a rejected refresh clears only its own credentials and is not repeated by a late 401', async () => {
  const refresh = deferred()
  const late = deferred()
  const refreshCalls = []
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    const path = pathOf(url)
    if (path === '/auth/refresh') {
      refreshCalls.push(JSON.parse(options.body).sessionId)
      return refresh.promise
    }
    return path === '/late' ? late.promise : unauthorized()
  })

  const first = assert.rejects(apiFetch('/first'), /Unauthorized/)
  const second = assert.rejects(apiFetch('/second'), /Unauthorized/)
  const last = assert.rejects(apiFetch('/late'), /Late unauthorized/)
  await nextTurn()
  refresh.resolve(unauthorized('Refresh rejected'))
  await Promise.all([first, second])
  assert.equal(getAccessToken(), null)
  assert.equal(getSessionId(), null)
  assert.equal(getStoredUser(), null)
  late.resolve(unauthorized('Late unauthorized'))
  await last
  assert.deepEqual(refreshCalls, ['refresh'])
})

test('a refresh rejection for a previous login does not clear the replacement session', async () => {
  const refresh = deferred()
  spyOn(globalThis, 'fetch').mockImplementation((url) => pathOf(url) === '/auth/refresh' ? refresh.promise : unauthorized())
  const request = assert.rejects(apiFetch('/old'), { status: 401 })
  await nextTurn()
  setAuthSession({ accessToken: 'new-access', sessionId: 'new-refresh', user: replacementUser })
  refresh.resolve(unauthorized('Refresh rejected'))
  await request
  assert.equal(getAccessToken(), 'new-access')
  assert.equal(getSessionId(), 'new-refresh')
  assert.deepEqual(getStoredUser(), replacementUser)
})

test('logout during a refresh does not restore credentials or retry the old request', async () => {
  const refresh = deferred()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((url) => pathOf(url) === '/auth/refresh' ? refresh.promise : unauthorized())
  const request = assert.rejects(apiFetch('/old'), /Unauthorized/)
  await nextTurn()
  assert.equal(fetch.mock.calls.length, 2)
  clearAuthSession()
  refresh.resolve(Response.json({ accessToken: 'old-renewed' }))
  await request
  assert.equal(fetch.mock.calls.length, 2)
  assert.equal(getAccessToken(), null)
  assert.equal(getSessionId(), null)
})

test('an old request that first gets a 401 after login cannot refresh or replay as the new user', async () => {
  const oldResponse = deferred()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => oldResponse.promise)
  const request = assert.rejects(apiFetch('/old'), /Unauthorized/)
  setAuthSession({ accessToken: 'new-access', sessionId: 'new-refresh', user: replacementUser })
  oldResponse.resolve(unauthorized())
  await request
  assert.equal(fetch.mock.calls.length, 1)
  assert.equal(getAccessToken(), 'new-access')
  assert.equal(getSessionId(), 'new-refresh')
})

test('an old refresh cannot overwrite a new login or interfere with its in-flight refresh', async () => {
  const oldRefresh = deferred()
  const newRefresh = deferred()
  const refreshCalls = []
  spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    const path = pathOf(url)
    if (path === '/auth/refresh') {
      const { sessionId } = JSON.parse(options.body)
      refreshCalls.push(sessionId)
      return sessionId === 'refresh' ? oldRefresh.promise : newRefresh.promise
    }
    const auth = new Headers(options.headers).get('Authorization')
    return auth === 'Bearer new-renewed' ? Response.json({ path }) : unauthorized()
  })

  const old = assert.rejects(apiFetch('/old'), /Unauthorized/)
  await nextTurn()
  setAuthSession({ accessToken: 'new-expired', sessionId: 'new-refresh', user: replacementUser })
  const current = apiFetch('/current')
  await nextTurn()
  oldRefresh.resolve(Response.json({ accessToken: 'old-renewed' }))
  await old
  assert.equal(getAccessToken(), 'new-expired')

  const peer = apiFetch('/peer')
  await nextTurn()
  assert.deepEqual(refreshCalls, ['refresh', 'new-refresh'])
  newRefresh.resolve(Response.json({ accessToken: 'new-renewed' }))
  assert.deepEqual(await Promise.all([current, peer]), [{ path: '/current' }, { path: '/peer' }])
  assert.equal(getAccessToken(), 'new-renewed')
})

test('a stale retry 401 does not clear newer credentials or refresh a second time', async () => {
  const retry = deferred()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    if (pathOf(url) === '/auth/refresh') return Response.json({ accessToken: 'renewed' })
    return new Headers(options.headers).get('Authorization') === 'Bearer expired' ? unauthorized() : retry.promise
  })

  const request = assert.rejects(apiFetch('/protected'), /Unauthorized/)
  await nextTurn()
  assert.equal(fetch.mock.calls.length, 3)
  setAccessToken('newer')
  retry.resolve(unauthorized())
  await request
  assert.equal(fetch.mock.calls.length, 3)
  assert.equal(getAccessToken(), 'newer')
  assert.equal(getSessionId(), 'refresh')
})

test('a skipAuth 401 neither refreshes nor clears an existing session', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((_url, options) => {
    assert.equal(new Headers(options.headers).has('Authorization'), false)
    return unauthorized('Public request rejected')
  })

  await assert.rejects(apiFetch('/public', { skipAuth: true }), /Public request rejected/)
  assert.equal(fetch.mock.calls.length, 1)
  assert.equal(getAccessToken(), 'expired')
  assert.equal(getSessionId(), 'refresh')
})

test('apiFetch retains the HTTP status of a missing optional endpoint', async () => {
  spyOn(globalThis, 'fetch').mockImplementation(() => Response.json({ message: 'Not found' }, { status: 404 }))
  await assert.rejects(apiFetch('/optional'), { message: 'Not found', status: 404 })
})

test('apiFetch resolves 204 mutation responses without parsing an empty JSON body', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => new Response(null, { status: 204 }))
  assert.equal(await apiFetch('/system/ai/builtins', { method: 'PATCH', body: JSON.stringify({ enabled: true }) }), undefined)
  assert.equal(fetch.mock.calls.length, 1)
})

afterEach(() => mock.restore())
