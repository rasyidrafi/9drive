import assert from 'node:assert/strict'
import test from 'node:test'
import { Linter } from 'eslint'
import config from '../eslint.dom.mjs'

function diagnostics(code) {
  return new Linter().verify(code, config, { filename: 'tests/example.test.mjs' }).map(message => message.ruleId)
}

test('unsafe DOM comparisons are caught without rendering a failure diff', () => {
  for (const code of [
    "assert.equal(header.querySelector('.people-search'), null)",
    'assert.strictEqual(expected, document.activeElement)',
    "const dialog = () => root.querySelector('dialog'); assert.notEqual(dialog(), null)",
    "const button = document.getElementById('save'); assert.deepEqual(button, previous)",
  ]) assert.deepEqual(diagnostics(code), ['safety/no-dom-diff'], code)
})

test('boolean identity and scalar DOM assertions remain valid', () => {
  assert.deepEqual(diagnostics(`
    assert.ok(document.activeElement === expected)
    assert.ok(header.querySelector('.people-search') === null)
    assert.equal(header.querySelector('h1').textContent, 'People')
  `), [])
})
