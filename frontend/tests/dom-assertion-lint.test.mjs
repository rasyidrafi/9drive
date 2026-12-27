import assert from 'node:assert/strict'
import { resolve } from 'node:path'
import { test } from 'bun:test'
import { lintMessages } from '../../scripts/lint-test-helpers.mjs'

function diagnostics(code) {
  return lintMessages(resolve(import.meta.dirname, '..'), [
    '-c', 'dom.config.mjs', '--no-inline-config', '--stdin', '--stdin-filename', 'tests/example.test.mjs',
  ], code).map(({ ruleId, severity }) => [ruleId, severity])
}

test('unsafe DOM comparisons are caught without rendering a failure diff', () => {
  for (const code of [
    "assert.equal(header.querySelector('.people-search'), null)",
    'assert.strictEqual(expected, document.activeElement)',
    "const dialog = () => root.querySelector('dialog'); assert.notEqual(dialog(), null)",
    "const button = document.getElementById('save'); assert.deepEqual(button, previous)",
  ]) assert.deepEqual(diagnostics(code), [['safety/no-dom-diff', 2]], code)
})

test('boolean identity and scalar DOM assertions remain valid', () => {
  assert.deepEqual(diagnostics(`
    assert.ok(document.activeElement === expected)
    assert.ok(header.querySelector('.people-search') === null)
    assert.equal(header.querySelector('h1').textContent, 'People')
  `), [])
})
