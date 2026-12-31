import assert from 'node:assert/strict'
import { afterAll, afterEach, beforeAll, mock, spyOn, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'

const session = {
  accessToken: 'mock-access',
  sessionId: 'mock-session',
  user: { id: 'mock-user', name: 'Example', email: 'example@example.test', role: 'user' },
}
let dom, vite, createElement, StrictMode, act, createRoot, createBrowserRouter, RouterProvider
let GoogleAuthPage, RegisterPage, LoginPage, ProtectedRoute, auth, root

beforeAll(async () => {
  process.env.NODE_ENV = 'development'
  dom = new JSDOM('<main></main>', { url: 'https://9drive.test/' })
  Object.assign(globalThis, {
    window: dom.window,
    document: dom.window.document,
    localStorage: dom.window.localStorage,
    IS_REACT_ACT_ENVIRONMENT: true,
  })
  ;({ createElement, StrictMode, act } = await import('react'))
  ;({ createRoot } = await import('react-dom/client'))
  ;({ createBrowserRouter, RouterProvider } = await import('react-router'))
  vite = await createServer({
    configFile: false,
    envFile: false,
    define: {
      'import.meta.env.VITE_API_URL': JSON.stringify('/api'),
      'import.meta.env.VITE_RECAPTCHA_SITE_KEY': JSON.stringify(' test-site-key '),
    },
    resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
    server: { middlewareMode: true, hmr: false, watch: null },
    optimizeDeps: { noDiscovery: true },
  })
  ;({ GoogleAuthPage } = await vite.ssrLoadModule('/src/pages/GoogleAuthPage.tsx'))
  ;({ RegisterPage } = await vite.ssrLoadModule('/src/pages/RegisterPage.tsx'))
  ;({ LoginPage } = await vite.ssrLoadModule('/src/pages/LoginPage.tsx'))
  ;({ ProtectedRoute } = await vite.ssrLoadModule('/src/components/auth/ProtectedRoute.tsx'))
  auth = await vite.ssrLoadModule('/src/lib/auth.ts')
})

afterEach(async () => {
  await act(async () => root?.unmount())
  root = undefined
  auth.clearAuthSession()
  localStorage.clear()
  document.getElementById('google-recaptcha-script')?.remove()
  delete window.grecaptcha
})

afterAll(async () => {
  await vite?.close()
  dom?.window.close()
})

async function render(path) {
  window.history.replaceState({}, '', path)
  const router = createBrowserRouter([
    { path: '/google-auth', element: createElement(GoogleAuthPage) },
    { path: '/register', element: createElement(RegisterPage) },
    { path: '/login', element: createElement(LoginPage) },
    { element: createElement(ProtectedRoute), children: [{ path: '/all-files', element: 'Private files' }] },
  ])
  root = createRoot(document.querySelector('main'))
  await act(async () => root.render(createElement(StrictMode, null, createElement(RouterProvider, { router }))))
  return router
}

test('Google handoff clears the URL before a single exchange, then protects the signed-in view', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    assert.equal(window.location.search, '')
    assert.equal(url, '/api/auth/google/exchange')
    assert.equal(options.method, 'POST')
    assert.equal(options.cache, 'no-store')
    assert.equal(options.credentials, 'include')
    assert.equal(new Headers(options.headers).get('X-9drive-Browser'), '1')
    assert.equal(options.referrerPolicy, 'strict-origin')
    assert.equal(new Headers(options.headers).has('Authorization'), false)
    assert.deepEqual(JSON.parse(options.body), { token: 'mock-handoff' })
    return Response.json(session)
  })
  const router = await render('/google-auth?token=mock-handoff')
  assert.equal(fetch.mock.calls.length, 1)
  assert.equal(router.state.historyAction, 'REPLACE')
  assert.equal(router.state.location.pathname, '/all-files')
  assert.deepEqual(auth.getStoredUser(), session.user)
  assert.match(document.body.textContent, /Private files/)

  await act(async () => auth.clearAuthSession())
  assert.equal(router.state.location.pathname, '/login')
  assert.doesNotMatch(document.body.textContent, /Private files/)
  router.dispose()
})

test('disabled Google registration clears a token without making an exchange', async () => {
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async () => Response.json(session))
  const router = await render('/google-auth?reason=registration_disabled&token=mock-handoff')
  assert.equal(window.location.search, '')
  assert.equal(fetch.mock.calls.length, 0)
  assert.match(document.querySelector('[role="alert"]').textContent, /Registration is disabled/)
  assert.equal(document.querySelector('a').getAttribute('href'), '/login')
  router.dispose()
})

async function fillCredentials(fields) {
  const setValue = Object.getOwnPropertyDescriptor(window.HTMLInputElement.prototype, 'value').set
  await act(async () => {
    for (const [index, input] of Array.from(document.querySelectorAll('input')).entries()) {
      setValue.call(input, fields[index])
      input.dispatchEvent(new window.Event('input', { bubbles: true }))
    }
  })
}

async function submit() {
  const form = document.querySelector('form')
  assert.equal(form.querySelector('button[type="submit"]')?.type, 'submit')
  await act(async () => form.dispatchEvent(
    new window.Event('submit', { bubbles: true, cancelable: true }),
  ))
}

test('password login sends the expected credentials and opens the signed-in view', async () => {
  const credentials = { email: session.user.email, password: 'mock-password' }
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    assert.equal(url, '/api/auth/login')
    assert.equal(options.credentials, 'include')
    assert.equal(new Headers(options.headers).get('X-9drive-Browser'), '1')
    assert.equal(options.method, 'POST')
    assert.equal(new Headers(options.headers).has('Authorization'), false)
    assert.deepEqual(JSON.parse(options.body), credentials)
    return Response.json(session)
  })
  const router = await render('/login')
  await fillCredentials(Object.values(credentials))
  await submit()
  assert.equal(fetch.mock.calls.length, 1)
  assert.equal(router.state.location.pathname, '/all-files')
  assert.deepEqual(auth.getStoredUser(), session.user)
  assert.deepEqual(Object.keys(localStorage).sort(), ['9drive.sessionId', '9drive.user'])
  assert.equal(JSON.stringify(localStorage).includes(session.accessToken), false)
  router.dispose()
})

test('cold private navigation verifies the stored session before showing private files', async () => {
  localStorage.setItem('9drive.sessionId', session.sessionId)
  localStorage.setItem('9drive.accessToken', 'obsolete')
  localStorage.setItem('9drive.refreshToken', 'obsolete')
  auth.removeLegacyCredentials()
  assert.deepEqual(Object.keys(localStorage), ['9drive.sessionId'])
  const pending = Promise.withResolvers()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation((url, options) => {
    assert.equal(url, '/api/auth/refresh')
    assert.equal(options.credentials, 'include')
    assert.deepEqual(JSON.parse(options.body), { sessionId: session.sessionId })
    return pending.promise
  })
  const router = await render('/all-files')
  assert.doesNotMatch(document.body.textContent, /Private files/)
  assert.equal(fetch.mock.calls.length, 1)
  await act(async () => pending.resolve(Response.json({ accessToken: 'restored' })))
  assert.match(document.body.textContent, /Private files/)
  assert.equal(auth.getAccessToken(), 'restored')
  assert.deepEqual(Object.keys(localStorage), ['9drive.sessionId'])
  router.dispose()
})

test('failed session restoration offers the connection overlay and retries without reloading', async () => {
  localStorage.setItem('9drive.sessionId', session.sessionId)
  const retried = Promise.withResolvers()
  const fetch = spyOn(globalThis, 'fetch')
    .mockResolvedValueOnce(new Response(null, { status: 502 }))
    .mockImplementation(() => retried.promise)
  const router = await render('/all-files')
  const overlay = () => document.querySelector('aside.connection-notice')
  assert.match(overlay().textContent, /Couldn’t restore your session/)
  assert.doesNotMatch(document.body.textContent, /Private files/)
  await act(async () => overlay().querySelector('button').click())
  assert.ok(overlay().querySelector('button').disabled)
  assert.deepEqual(fetch.mock.calls.map(([url]) => url), ['/api/auth/refresh', '/api/auth/refresh'])
  await act(async () => retried.resolve(Response.json({ accessToken: 'restored' })))
  assert.ok(overlay() === null)
  assert.match(document.body.textContent, /Private files/)
  router.dispose()
})

test('a stale session marker cannot open private routes', async () => {
  localStorage.setItem('9drive.sessionId', 'expired')
  spyOn(globalThis, 'fetch').mockImplementation(async () => new Response(null, { status: 401 }))
  const router = await render('/all-files')
  assert.equal(router.state.location.pathname, '/login')
  assert.equal(auth.getSessionId(), null)
  router.dispose()
})

test('registration requires CAPTCHA, resets after failure and accepts a fresh token', async () => {
  let captcha
  const resets = []
  window.grecaptcha = {
    render: (_, options) => {
      assert.equal(options.sitekey, 'test-site-key')
      captcha = options
      return 7
    },
    reset: (widgetId) => resets.push(widgetId),
  }
  const payloads = []
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    if (url === '/api/auth/registration') return Response.json({ open: true })
    assert.equal(url, '/api/auth/register')
    assert.equal(options.credentials, 'include')
    assert.equal(new Headers(options.headers).get('X-9drive-Browser'), '1')
    assert.equal(new Headers(options.headers).has('Authorization'), false)
    payloads.push(JSON.parse(options.body))
    return payloads.length === 1
      ? Response.json({ code: 'REGISTER_FAILED', message: 'Could not register' }, { status: 400 })
      : Response.json(session)
  })
  const router = await render('/register')
  const fields = ['Example', 'example@example.test', 'mock-password']
  await fillCredentials(fields)
  assert.equal(document.getElementById('google-recaptcha-script').src, 'https://www.google.com/recaptcha/api.js?render=explicit')
  captcha.callback('expired')
  captcha['expired-callback']()
  await submit()
  assert.match(document.body.textContent, /Please complete the captcha/)
  assert.equal(payloads.length, 0)

  captcha.callback('first')
  await submit()
  assert.match(document.body.textContent, /Could not register/)
  assert.deepEqual(resets, [7])
  await submit()
  assert.equal(payloads.length, 1)

  captcha.callback('second')
  await submit()
  assert.deepEqual(payloads, ['first', 'second'].map((captchaToken) => ({
    name: fields[0], email: fields[1], password: fields[2], captchaToken,
  })))
  assert.equal(router.state.location.pathname, '/all-files')
  router.dispose()
})


test('leaving login cancels a pending Google redirect, even if the response arrives later', async () => {
  const response = Promise.withResolvers()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => response.promise)
  const router = await render('/login')
  const google = [...document.querySelectorAll('button')].find(button => button.textContent.includes('Continue with Google'))
  await act(async () => google.click())
  assert.equal(google.disabled, true)
  assert.equal(fetch.mock.calls.length, 1)
  const [url, options] = fetch.mock.calls[0]
  assert.equal(url, '/api/auth/google/url')
  assert.equal(new Headers(options.headers).has('Authorization'), false)
  await act(async () => root.unmount())
  root = undefined
  await act(async () => response.resolve(Response.json({ url: '#stale-redirect' })))
  assert.equal(window.location.hash, '')
  assert.equal(options.signal?.aborted, true)
  router.dispose()
})

afterEach(() => mock.restore())
