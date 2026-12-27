import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { pathToFileURL } from 'node:url'
import { afterAll, describe, test } from 'bun:test'

import { lintMessages } from './lint-test-helpers.mjs'

const root = mkdtempSync(join(tmpdir(), '9drive-architecture-'))
const config = join(root, 'lint.config.mjs')
const pluginUrl = pathToFileURL(resolve(import.meta.dirname, 'architecture.mjs'))
writeFileSync(config, `
  import { architecture } from ${JSON.stringify(pluginUrl.href)}
  export default [{ files: ['src/**/*.ts'], plugins: { architecture } }]
`)
afterAll(() => rmSync(root, { recursive: true, force: true }))
const featureFile = 'src/features/example.ts'

function assertViolationCount(ruleName, code, expected, filename = featureFile) {
  const messages = lintMessages(root, [
    '-c', config, '--rule', `architecture/${ruleName}: error`, '--stdin', '--stdin-filename', filename,
  ], code)
  assert.deepEqual(
    messages.map(({ ruleId, severity }) => [ruleId, severity]),
    Array.from({ length: expected }, () => [`architecture/${ruleName}`, 2]),
    `${ruleName} in ${filename}: ${code}\nactual: ${JSON.stringify(messages)}`,
  )
}

function suite(ruleName, { invalid, valid }) {
  describe(`architecture/${ruleName}`, () => {
    for (const entry of invalid) {
      const { code, filename, errors = 1 } = typeof entry === 'string' ? { code: entry } : entry
      test(`flags ${code}`, () => assertViolationCount(ruleName, code, errors, filename))
    }
    for (const entry of valid) {
      const { code, filename } = typeof entry === 'string' ? { code: entry } : entry
      test(`allows ${code}`, () => assertViolationCount(ruleName, code, 0, filename))
    }
  })
}

const tenPositions = 'a, b, c, d, e, f, g, h, i, j'

suite('max-expanded-params', {
  invalid: [
    `function read(data, ...[start, end]: [number, number]) {}`,
    `type NamedTuple = [a: number, b: number, c: number]; const fn = (...[a, b, c]: NamedTuple) => a`,
    `const fn = function (...[a, , c]) {}`,
    { code: `const api = { constructor(...[a, b, c]) {}, run(...[a, b, c]) {} }`, errors: 2 },
    `class Api { static constructor(...[a, b, c]) {} }`,
    `class Api { constructor(first, ...[${tenPositions}]) {} }`,
    `const fn = (...[a, ...[b, c]]) => a`,
    `type Fn = (...[a, b, c]: [number, number, number]) => void`,
    `declare function read(...[a, b, c]: [number, number, number]): void`,
    `type Api = { read(...[a, b, c]: [number, number, number]): void }`,
  ],
  valid: [
    `function read(data, ...[start]: [number]) {}`,
    `const fn = (...[a, b]: [number, number]) => a`,
    `const fn = (...[first, ...others]: number[]) => first`,
    `const fn = (data, ...items: number[]) => items`,
    `const fn = ([a, b, c]: number[], options: { start: number; end: number }) => a`,
    `class Api { constructor(...[${tenPositions}]) {} }`,
    `type Fn = (...[a, b]: [number, number]) => void`,
    `type Factory = new (...[a, b, c]: [number, number, number]) => object`,
  ],
})

suite('explicit-env-boolean', {
  invalid: [
    `if (process.env.FLAG) {}`,
    `while (process.env.FLAG) {}`,
    `do {} while (process.env.FLAG)`,
    `const value = process.env.FLAG ? 1 : 2`,
    `if (!process.env.FLAG) {}`,
    `if (!!process.env.FLAG) {}`,
    `const enabled = Boolean(process.env.FLAG)`,
    `process.env.FLAG && start()`,
    `if (process.env?.FLAG) {}`,
    `if (!process.env?.FLAG) {}`,
    `const enabled = Boolean(process.env?.FLAG)`,
    `process.env?.FLAG && start()`,
    `if (process.env['FLAG']) {}`,
  ],
  valid: [
    `const enabled = process.env.FLAG === 'true'`,
    `if (process.env.FLAG !== 'false') {}`,
    `const enabled = Boolean(process.env.FLAG === '1')`,
    `const value = process.env.FLAG`,
    `if (enabled) {}`,
    `if (config.env.FLAG) {}`,
    `if (process.env) {}`,
  ],
})

suite('no-sync-fs', {
  invalid: [
    `import { readFileSync } from 'node:fs'`,
    `import { readFileSync as read } from 'fs'`,
    `import fs from 'node:fs'\nfs.readFileSync('x')`,
    `import * as fs from 'node:fs'\nfs.existsSync('x')`,
    `import fs from 'node:fs'\nfs['readFileSync']('x')`,
    `export { readFileSync } from 'node:fs'`,
    `export { readFileSync as read } from 'fs'`,
    `import fs from 'node:fs'\nconst { readFileSync } = fs`,
    `import fs from 'node:fs'\nconst { readFileSync: read } = fs`,
  ],
  valid: [
    `import { readFile } from 'node:fs'\nreadFile('x')`,
    `import fs from 'node:fs/promises'\nfs.readFile('x')`,
    `import { readFile } from 'node:fs/promises'`,
    `import { createReadStream } from 'node:fs'`,
    `import fs from 'node:fs'\nfs.readFile('x')`,
    `import other from 'node:other'\nother.readFileSync('x')`,
    `const emitter = {}\nemitter.readFileSync('x')`,
  ],
})

suite('no-bootstrap-import', {
  invalid: [
    `import entry from '../main'`,
    `import entry from '../server.ts'`,
    `import entry from '../app'`,
    `import entry from '../App.tsx'`,
    `import entry from '@/main'`,
    `import entry from '@/server.js'`,
    `export { entry } from '../main'`,
    `export * from '../App'`,
    `const entry = await import('../main')`,
    `import entry from '../main.mjs'`,
    { code: `import entry from '../../main'`, filename: 'src/features/sub/deep.ts' },
  ],
  valid: [
    `import helper from '../maintenance'`,
    `import helper from '../main-utils'`,
    `import helper from './AppShell'`,
    `import helper from '@/features/main'`,
    `import helper from 'main'`,
    `import helper from '../app/config'`,
    `import helper from './main'`,
    `const helper = await import('../maintenance')`,
    { code: `import helper from './main'`, filename: 'src/features/sub/deep.ts' },
  ],
})

suite('no-startup-work', {
  invalid: [
    `fetch('/api')`,
    `setTimeout(() => {}, 1000)`,
    `setInterval(() => {}, 1000)`,
    `if (ready) { fetch('/api') }`,
    `await fetch('/api')`,
    `class Widget { static data = fetch('/api') }`,
    `const result = (() => fetch('/api'))()`,
    `(function () { setTimeout(() => {}, 1000) })()`,
    `class Widget { static { fetch('/api') } }`,
  ],
  valid: [
    `function load() { return fetch('/api') }`,
    `const load = () => fetch('/api')`,
    `const api = { load() { return fetch('/api') } }`,
    `class Widget { data = fetch('/api') }`,
    `class Widget { load() { return fetch('/api') } }`,
    `class Widget { get data() { return fetch('/api') } }`,
    `export function start() { setInterval(() => {}, 1000) }`,
    `client.fetch('/api')`,
    `window.setTimeout(() => {}, 1000)`,
    `const load = fetch`,
  ],
})
