import assert from 'node:assert/strict'
import { onTestFinished, test } from 'bun:test'
import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Run the real UploadProvider against a minimal hook runtime and controllable
// upload actions, so the beforeunload lifecycle is exercised without a DOM.
const entry = 'upload-lifecycle-test-entry'
const reactVirtual = 'virtual:upload-lifecycle-react'
const uploadVirtual = 'virtual:upload-lifecycle-upload'
const checkpointsVirtual = 'virtual:upload-lifecycle-checkpoints'
const dialogId = '\0virtual:upload-lifecycle-dialog'
const hashId = '\0virtual:upload-lifecycle-hash'
const reactId = `\0${reactVirtual}`
const uploadId = `\0${uploadVirtual}`
const checkpointsId = `\0${checkpointsVirtual}`
const uploadContextPath = fileURLToPath(new URL('../src/context/UploadContext.tsx', import.meta.url))

const reactStub = `
let active = null

export function createContext(defaultValue) {
  return { defaultValue, Provider: Symbol('Provider') }
}

export function useContext(context) {
  return context.defaultValue
}

export function useState(initial) {
  const frame = active
  const index = frame.index++
  const slot = frame.instance.slots[index] ?? (frame.instance.slots[index] = { initialized: false })
  if (!slot.initialized) {
    slot.value = typeof initial === 'function' ? initial() : initial
    slot.initialized = true
  }
  if (!slot.setter) {
    slot.setter = next => {
      slot.value = typeof next === 'function' ? next(slot.value) : next
    }
  }
  return [slot.value, slot.setter]
}

function dependenciesChanged(previous, next) {
  return !previous || !next || previous.length !== next.length ||
    next.some((value, index) => !Object.is(value, previous[index]))
}

export function useMemo(factory, dependencies) {
  const slots = active.instance.slots
  const index = active.index++
  if (dependenciesChanged(slots[index]?.dependencies, dependencies)) {
    slots[index] = { value: factory(), dependencies }
  }
  return slots[index].value
}

export function useLayoutEffect(effect, dependencies) {
  const frame = active
  const index = frame.index++
  const existing = frame.instance.slots[index]
  if (!existing || dependenciesChanged(existing.dependencies, dependencies)) {
    const slot = existing ?? (frame.instance.slots[index] = { cleanup: undefined, dependencies: undefined })
    frame.pending.push({ slot, effect, dependencies })
  }
}

export function jsx(type, props) {
  return { type, props }
}

export const jsxs = jsx
export const jsxDEV = jsx
export const Fragment = Symbol('Fragment')

export function createElement(type, props, ...children) {
  return { type, props: { ...props, children } }
}

export default { createContext, useContext, useState, useLayoutEffect, createElement }

export function __createRenderer(component) {
  const instance = { slots: [] }

  function render(props) {
    const frame = { instance, index: 0, pending: [] }
    const previous = active
    active = frame
    let output
    try {
      output = component(props)
    } finally {
      active = previous
    }
    for (const { slot, effect, dependencies } of frame.pending) {
      if (slot.cleanup) slot.cleanup()
      slot.cleanup = undefined
      slot.dependencies = dependencies
      const cleanup = effect()
      if (typeof cleanup === 'function') slot.cleanup = cleanup
    }
    return output
  }

  function unmount() {
    for (const slot of instance.slots) {
      if (slot?.cleanup) slot.cleanup()
      if (slot) slot.cleanup = undefined
    }
  }

  return { render, unmount }
}
`

const uploadStub = `
let pending = false
let created = 0

export function __reset() {
  pending = false
  created = 0
}

export function __setPending(value) {
  pending = value
}

export function __created() {
  return created
}

export function createUploadActions() {
  created++
  return {
    hasPendingUploads: () => pending,
    uploadFiles: async ({ files }) => {
      throw new Error('Unexpected upload of ' + files.length + ' files')
    },
    retryFailedUpload: async () => {},
    cancelUpload: async () => {},
    cancelAllUploads: async () => {},
    dismissUploadProgress: () => {},
    getSavedUploadCount: () => 0,
    discardSavedUploads: async () => true,
  }
}

export const initialUploadProgress = { open: false, fileName: '', percent: 0, status: 'uploading', files: [] }
`

const checkpointsStub = `
export const MILLISECONDS_PER_SECOND = 1000
export function getUploadOwner() {
  return null
}
`

const entryCode = `
export { UploadProvider } from ${JSON.stringify(uploadContextPath)}
export { __createRenderer } from ${JSON.stringify(reactVirtual)}
export { __created, __reset, __setPending } from ${JSON.stringify(uploadVirtual)}
`

const bundle = await build({
  configFile: false,
  envFile: false,
  logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    enforce: 'pre',
    resolveId(id) {
      if (id === entry) return `\0${entry}`
      if (id === 'react' || id === 'react/jsx-runtime' || id === 'react/jsx-dev-runtime' || id === reactVirtual || id === reactId) return reactId
      if (id === '@/lib/resumable-upload' || /\/src\/lib\/resumable-upload(?:\.ts)?$/.test(id) || id === uploadVirtual || id === uploadId) return uploadId
      if (id === '@/lib/upload-checkpoints' || /\/src\/lib\/upload-checkpoints(?:\.ts)?$/.test(id) || id === checkpointsVirtual || id === checkpointsId) return checkpointsId
      if (id === '@/modules/files/duplicate-dialog' || /\/modules\/files\/duplicate-dialog(?:\.tsx)?$/.test(id)) return dialogId
      if (id === './content-hash') return hashId
      return null
    },
    load(id) {
      if (id === `\0${entry}`) return entryCode
      if (id === reactId) return reactStub
      if (id === uploadId) return uploadStub
      if (id === checkpointsId) return checkpointsStub
      if (id === dialogId) return 'export const DuplicateDialog = () => null'
      if (id === hashId) return 'export const createUploadHasher = () => { throw new Error("Unexpected hash") }'
      return null
    },
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry } },
})

const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
const { UploadProvider, __createRenderer, __created, __reset, __setPending } =
  await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)

function setupWindow() {
  const original = Object.getOwnPropertyDescriptor(globalThis, 'window')
  const listeners = new Map()
  const window = {
    addEventListener(type, listener) {
      let current = listeners.get(type)
      if (!current) listeners.set(type, current = new Set())
      current.add(listener)
    },
    removeEventListener(type, listener) {
      listeners.get(type)?.delete(listener)
    },
    dispatchEvent(event) {
      for (const listener of [...(listeners.get(event.type) ?? [])]) listener(event)
      return !event.defaultPrevented
    },
  }
  Object.defineProperty(globalThis, 'window', { configurable: true, value: window })
  onTestFinished(() => {
    if (original) Object.defineProperty(globalThis, 'window', original)
    else delete globalThis.window
  })
  return {
    count(type) { return listeners.get(type)?.size ?? 0 },
    listeners(type) { return [...(listeners.get(type) ?? [])] },
    fire(type, event) { window.dispatchEvent(event) },
  }
}

function beforeUnloadEvent() {
  return {
    type: 'beforeunload',
    returnValue: 'unchanged',
    defaultPrevented: false,
    preventDefaultCalls: 0,
    preventDefault() {
      this.defaultPrevented = true
      this.preventDefaultCalls += 1
    },
  }
}

function mountProvider(pending) {
  __reset()
  __setPending(pending)
  const renderer = __createRenderer(UploadProvider)
  const render = () => renderer.render({ children: null })
  render()
  return { render, unmount: () => renderer.unmount() }
}

test('beforeunload is installed only while an upload is pending', () => {
  const page = setupWindow()
  const provider = mountProvider(false)
  assert.equal(page.count('beforeunload'), 0)

  const idle = beforeUnloadEvent()
  page.fire('beforeunload', idle)
  assert.equal(idle.defaultPrevented, false)
  assert.equal(idle.returnValue, 'unchanged')
  assert.equal(idle.preventDefaultCalls, 0)

  __setPending(true)
  provider.render()
  assert.equal(page.count('beforeunload'), 1)

  const active = beforeUnloadEvent()
  page.fire('beforeunload', active)
  assert.equal(active.defaultPrevented, true)
  assert.equal(active.returnValue, true)
  assert.equal(active.preventDefaultCalls, 1)
  provider.unmount()
})

test('beforeunload rechecks pending uploads before warning', () => {
  const page = setupWindow()
  const provider = mountProvider(true)
  assert.equal(page.count('beforeunload'), 1)

  __setPending(false)
  const cleared = beforeUnloadEvent()
  page.fire('beforeunload', cleared)
  assert.equal(cleared.defaultPrevented, false)
  assert.equal(cleared.returnValue, 'unchanged')
  assert.equal(cleared.preventDefaultCalls, 0)
  assert.equal(page.count('beforeunload'), 1)

  __setPending(true)
  const resumed = beforeUnloadEvent()
  page.fire('beforeunload', resumed)
  assert.equal(resumed.defaultPrevented, true)
  assert.equal(resumed.returnValue, true)
  assert.equal(resumed.preventDefaultCalls, 1)
  provider.unmount()
})

test('beforeunload is removed after pending work clears and on unmount', () => {
  const page = setupWindow()
  const provider = mountProvider(true)
  assert.equal(page.count('beforeunload'), 1)
  const firstListener = page.listeners('beforeunload')[0]

  __setPending(false)
  provider.render()
  assert.equal(page.count('beforeunload'), 0)
  const cleared = beforeUnloadEvent()
  page.fire('beforeunload', cleared)
  assert.equal(cleared.defaultPrevented, false)
  assert.equal(cleared.returnValue, 'unchanged')

  __setPending(true)
  provider.render()
  assert.equal(page.count('beforeunload'), 1)
  assert.notEqual(page.listeners('beforeunload')[0], firstListener)

  provider.unmount()
  assert.equal(page.count('beforeunload'), 0)
  const unmounted = beforeUnloadEvent()
  page.fire('beforeunload', unmounted)
  assert.equal(unmounted.defaultPrevented, false)
  assert.equal(unmounted.returnValue, 'unchanged')
  assert.equal(__created(), 1)
})
