import assert from 'node:assert/strict'
import { test } from 'bun:test'
import { readdirSync, readFileSync } from 'node:fs'
import { fileURLToPath } from 'node:url'
import { JSDOM } from 'jsdom'
import { createServer } from 'vite'
import { createElement } from 'react'
import { renderToStaticMarkup } from 'react-dom/server'

const source = new URL('../src/', import.meta.url)

test('app selects use the shared native control', () => {
  const nativeSelects = readdirSync(source, { recursive: true }).filter(path => /\.[jt]sx$/.test(path))
    .filter(path => /<select\b/.test(readFileSync(new URL(path, source), 'utf8')))
  assert.deepEqual(nativeSelects, ['components/ui/select.tsx'])
})

test('select sizing does not change native form behavior or accessibility', async () => {
  const vite = await createServer({ configFile: false, envFile: false, resolve: { alias: { '@': fileURLToPath(source) } },
    server: { middlewareMode: true, hmr: false, watch: null }, optimizeDeps: { noDiscovery: true } })
  try {
    const { Select, SelectSkeleton, SelectTrigger } = await vite.ssrLoadModule('/src/components/ui/select.tsx')
    const option = createElement('option', { value: 'auto' }, 'Automatic')
    const markup = renderToStaticMarkup(createElement('form', null,
      createElement(Select, { id: 'mode', name: 'mode', defaultValue: 'auto', 'aria-describedby': 'hint', width: 'full', required: true }, option),
      createElement('p', { id: 'hint' }, 'Choose how to process files.'),
      createElement(Select, { name: 'private-mode', variant: 'sm', width: 'normal', disabled: true }, option),
      createElement(Select, { name: 'compact', variant: 'sm', width: 'fit' }, option),
      createElement(SelectSkeleton, { variant: 'sm', width: 'full' }),
      createElement(SelectTrigger, { variant: 'sm', width: 'full', 'aria-expanded': false, value: 'Worker profile', valueId: 'profile' })))
    const { window } = new JSDOM(markup)
    try {
      const { document } = window
      const full = document.querySelector('#mode')
      assert.equal(full.dataset.variant, 'lg')
      assert.equal(full.dataset.width, 'full')
      assert.equal(full.getAttribute('aria-describedby'), 'hint')
      assert.ok(full.required)
      const normal = document.querySelector('[name="private-mode"]')
      assert.ok(normal.disabled)
      assert.equal(normal.dataset.variant, 'sm')
      assert.equal(normal.dataset.width, 'normal')
      assert.equal(document.querySelector('[name="compact"]').dataset.width, 'fit')
      assert.deepEqual([...new window.FormData(document.querySelector('form'))], [['mode', 'auto'], ['compact', 'auto']])
      assert.ok(document.querySelector('.skeleton-bone[data-variant="sm"][data-width="full"][aria-hidden="true"]'))
      const trigger = document.querySelector('button.folio-dropdown')
      assert.equal(trigger.type, 'button')
      assert.equal(trigger.querySelector('.folio-dropdown-value#profile').textContent, 'Worker profile')
      assert.equal(trigger.title, 'Worker profile')
      assert.equal(trigger.getAttribute('aria-expanded'), 'false')
    } finally { window.close() }
  } finally { await vite.close() }
})
