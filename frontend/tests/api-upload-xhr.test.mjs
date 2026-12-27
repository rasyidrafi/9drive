import assert from 'node:assert/strict'
import { afterEach, beforeEach, mock, onTestFinished, spyOn, test } from 'bun:test'
import { setImmediate as nextTurn } from 'node:timers/promises'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Exercise the production API helper, auth refresh and upload transport without a server.
const entry = 'api-upload-xhr-test-entry'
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
const {
  apiFetch, setAuthSession, UPLOAD_INACTIVITY_TIMEOUT_MS,
} = await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)

const user = { id: 'user', name: 'Test User', email: 'user@example.test' }

class FakeXHR {
  static instances = []

  constructor() {
    this.upload = {}
    this.headers = {}
    this.method = ''
    this.url = ''
    this.body = undefined
    this.responseType = ''
    this.readyState = 0
    this.status = 0
    this.statusText = ''
    this.response = null
    this.responseHeaders = ''
    this.aborted = false
    FakeXHR.instances.push(this)
  }

  open(method, url) {
    this.method = method
    this.url = url
    this.readyState = 1
  }

  setRequestHeader(name, value) {
    this.headers[name.toLowerCase()] = value
  }

  send(body) {
    this.body = body
  }

  abort() {
    this.aborted = true
    this.readyState = 0
    this.status = 0
    this.onabort?.()
  }

  getAllResponseHeaders() {
    return this.responseHeaders
  }

  progress(loaded) {
    this.upload.onprogress?.({ loaded, total: loaded })
  }

  respond(status, body, headers = {}) {
    this.status = status
    this.statusText = status === 401 ? 'Unauthorized' : status === 429 ? 'Too Many Requests' : 'OK'
    this.response = body === null ? null : new Blob([
      typeof body === 'string' ? body : JSON.stringify(body),
    ], { type: 'application/json' })
    this.responseHeaders = Object.entries(headers).map(([name, value]) => `${name}: ${value}`).join('\r\n')
    this.readyState = 4
    this.onreadystatechange?.()
    this.onload?.()
  }
}

function installXhr() {
  const previous = globalThis.XMLHttpRequest
  FakeXHR.instances = []
  Object.defineProperty(globalThis, 'XMLHttpRequest', {
    configurable: true,
    writable: true,
    value: FakeXHR,
  })
  onTestFinished(() => {
    if (previous === undefined) delete globalThis.XMLHttpRequest
    else Object.defineProperty(globalThis, 'XMLHttpRequest', { configurable: true, writable: true, value: previous })
  })
}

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
  if (!Object.hasOwn(globalThis, 'XMLHttpRequest')) delete globalThis.XMLHttpRequest
  setAuthSession({ accessToken: 'access', sessionId: 'refresh', user })
})

test('upload uses XHR, sends auth and upload headers, and reports loaded bytes', async () => {
  installXhr()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('fetch must not be used for XHR uploads') })
  const progress = []
  const file = new File(['abc'], 'photo.bin', { type: 'application/octet-stream' })
  const promise = apiFetch('/uploads/resumable/chunk/session', {
    method: 'PUT',
    headers: { 'Content-Range': 'bytes 0-2/3', 'Content-Type': 'application/octet-stream' },
    body: file,
    onUploadProgress: (loaded) => progress.push(loaded),
  })

  assert.equal(FakeXHR.instances.length, 1)
  const xhr = FakeXHR.instances[0]
  assert.equal(xhr.method, 'PUT')
  assert.match(xhr.url, /\/uploads\/resumable\/chunk\/session$/)
  assert.equal(xhr.headers.authorization, 'Bearer access')
  assert.equal(xhr.headers['content-range'], 'bytes 0-2/3')
  assert.equal(xhr.headers['content-type'], 'application/octet-stream')
  assert.equal(xhr.responseType, 'blob')
  assert.strictEqual(xhr.body, file)
  xhr.progress(1)
  xhr.progress(3)
  xhr.respond(200, { status: 'completed' })

  assert.deepEqual(await promise, { status: 'completed' })
  assert.deepEqual(progress, [1, 3])
  assert.equal(fetch.mock.calls.length, 0)
})

test('a 401 upload refreshes through fetch and replays the body with the renewed token', async () => {
  installXhr()
  setAuthSession({ accessToken: 'expired', sessionId: 'refresh', user })
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    assert.match(String(url), /\/auth\/refresh$/)
    assert.equal(options.method, 'POST')
    assert.deepEqual(JSON.parse(options.body), { sessionId: 'refresh' })
    return Response.json({ accessToken: 'renewed' })
  })
  const progress = []
  const file = new File(['payload'], 'photo.jpg', { type: 'image/jpeg' })
  const promise = apiFetch('/uploads/resumable/chunk/session', {
    method: 'PUT',
    body: file,
    onUploadProgress: (loaded) => progress.push(loaded),
  })

  const first = FakeXHR.instances[0]
  assert.equal(first.headers.authorization, 'Bearer expired')
  first.progress(2)
  first.respond(401, { message: 'Expired' })
  await nextTurn()

  assert.equal(FakeXHR.instances.length, 2)
  const second = FakeXHR.instances[1]
  assert.equal(second.headers.authorization, 'Bearer renewed')
  assert.strictEqual(second.body, file)
  second.progress(3)
  second.respond(200, { ok: true })

  assert.deepEqual(await promise, { ok: true })
  assert.deepEqual(progress, [2, 3])
  assert.equal(fetch.mock.calls.length, 1)
})

test('XHR errors preserve status, JSON message and Retry-After headers', async () => {
  installXhr()
  const promise = apiFetch('/limited', {
    method: 'PUT',
    body: new File(['x'], 'x.txt'),
    onUploadProgress: () => {},
  })
  FakeXHR.instances[0].respond(429, { message: 'Slow down' }, { 'Retry-After': '12' })
  await assert.rejects(promise, { message: 'Slow down', status: 429, retryAfter: '12' })
})

test('abort signal aborts an in-flight XHR and rejects with AbortError', async () => {
  installXhr()
  const fetch = spyOn(globalThis, 'fetch').mockImplementation(() => { throw new Error('fetch must not be used') })
  const controller = new AbortController()
  const promise = apiFetch('/uploads/resumable/chunk/session', {
    method: 'PUT',
    body: new File(['x'], 'x.txt'),
    signal: controller.signal,
    onUploadProgress: () => {},
  })
  const xhr = FakeXHR.instances[0]
  controller.abort()
  await assert.rejects(promise, { name: 'AbortError' })
  assert.equal(xhr.aborted, true)
  assert.equal(fetch.mock.calls.length, 0)

  const preAborted = new AbortController()
  preAborted.abort()
  await assert.rejects(apiFetch('/never', {
    method: 'PUT',
    body: new File(['x'], 'x.txt'),
    signal: preAborted.signal,
    onUploadProgress: () => {},
  }), { name: 'AbortError' })
  assert.equal(FakeXHR.instances.length, 1)
})

test('upload inactivity timeout resets on progress and aborts when stalled', async () => {
  installXhr()
  const nativeSetTimeout = globalThis.setTimeout
  const nativeClearTimeout = globalThis.clearTimeout
  const scheduled = []
  const cleared = []
  let id = 0
  Object.defineProperty(globalThis, 'setTimeout', {
    configurable: true,
    writable: true,
    value: (callback, delay) => {
      const timer = { id: ++id, callback, delay }
      scheduled.push(timer)
      return timer.id
    },
  })
  Object.defineProperty(globalThis, 'clearTimeout', {
    configurable: true,
    writable: true,
    value: (timerId) => { cleared.push(timerId) },
  })
  onTestFinished(() => {
    Object.defineProperty(globalThis, 'setTimeout', { configurable: true, writable: true, value: nativeSetTimeout })
    Object.defineProperty(globalThis, 'clearTimeout', { configurable: true, writable: true, value: nativeClearTimeout })
  })

  const promise = apiFetch('/uploads/resumable/chunk/session', {
    method: 'PUT',
    body: new File(['x'], 'x.txt'),
    onUploadProgress: () => {},
  })
  assert.equal(scheduled.length, 1)
  assert.equal(scheduled[0].delay, UPLOAD_INACTIVITY_TIMEOUT_MS)

  const xhr = FakeXHR.instances[0]
  xhr.progress(1)
  assert.equal(scheduled.length, 2)
  assert.deepEqual(cleared, [scheduled[0].id])

  scheduled[1].callback()
  await assert.rejects(promise, { name: 'TimeoutError' })
  assert.equal(xhr.aborted, true)
})

test('missing XMLHttpRequest falls back to fetch and strips upload-only options', async () => {
  const previous = globalThis.XMLHttpRequest
  assert.equal(previous, undefined)
  spyOn(globalThis, 'fetch').mockImplementation(async (url, options) => {
    assert.match(String(url), /\/fallback$/)
    assert.equal(options.method, 'POST')
    assert.equal(options.headers.get('Content-Type'), 'application/json')
    assert.equal('onUploadProgress' in options, false)
    assert.equal('skipAuth' in options, false)
    assert.equal('retry' in options, false)
    return Response.json({ ok: true })
  })
  const progress = []
  const result = await apiFetch('/fallback', {
    method: 'POST',
    body: JSON.stringify({ value: 1 }),
    onUploadProgress: (loaded) => progress.push(loaded),
  })
  assert.deepEqual(result, { ok: true })
  assert.deepEqual(progress, [])
})

afterEach(() => mock.restore())
