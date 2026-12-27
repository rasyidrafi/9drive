import { afterAll, beforeAll, expect, test } from 'bun:test'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

const cwd = fileURLToPath(new URL('../frontend/', import.meta.url))
let directory
let config

beforeAll(() => {
  directory = mkdtempSync(join(tmpdir(), '9drive-lint-policy-'))
  config = join(directory, 'lint.config.mjs')
  const plugin = fileURLToPath(new URL('./policy.mjs', import.meta.url))
  writeFileSync(config, `
    import { policy, policyRules } from ${JSON.stringify(plugin)}
    export default [{ files: ['**/*.ts'], plugins: { policy }, rules: policyRules }]
  `)
})

afterAll(() => {
  if (directory) rmSync(directory, { recursive: true, force: true })
})

function lint(source) {
  const result = Bun.spawnSync({
    cmd: [process.execPath, 'lint', '--no-script', '--stdin', '--stdin-filename', 'src/policy-fixture.ts', '-c', config],
    cwd,
    stdin: Buffer.from(source),
    stdout: 'pipe',
    stderr: 'pipe',
  })
  return { status: result.exitCode, output: `${result.stdout}\n${result.stderr}` }
}

test('reports the five Sonar-style guardrails', () => {
  const { status, output } = lint(`
    function complex(flag: boolean) {
      if (flag) { if (flag) { if (flag) { if (flag) { if (flag) { if (flag) return true } } } } }
      return false
    }
    const strings = [${Array(5).fill('"repeated error message"').join(', ')}]
    function first(value: number) {
      consume(value)
      const result = value * 2
      return result
    }
    async function second(value: number, unused: string) {
      consume(value)
      const result = value * 2
      return result
    }
  `)
  expect(status).toBe(1)
  for (const name of ['cognitive-complexity', 'no-duplicate-string', 'no-identical-functions',
    'no-collapsible-if', 'prefer-immediate-return']) expect(output).toContain(name)
})

test('counts trimmed string literals but not bare words, member keys, or templates', () => {
  const repeated = (value) => Array(5).fill(value).join(', ')
  const { status, output } = lint(`
    const words = [${repeated('"bare_word_token"')}]
    const keys = [${repeated('record["member-key-token"]')}]
    const templates = [${repeated('`template error message`')}]
    const computed = [${repeated('({ ["computed-key-token"]: true })')}]
    const strings = [' repeated error message ', ' repeated error message',
      'repeated error message', 'repeated error message ', 'repeated error message  ']
  `)
  expect(status).toBe(1)
  expect(output.match(/Extract a constant for this string repeated 5 times/g)).toHaveLength(1)
})

test('compares substantial assigned implementations, not short bodies or inline callbacks', () => {
  const { status, output } = lint(`
    function first() {
      return value
    }
    function second() {
      return value
    }
    invoke(() => {
      prepare()
      consume()
      finish()
    })
    invoke(() => {
      prepare()
      consume()
      finish()
    })
    const firstAssigned = () => firstValue +
      secondValue +
      thirdValue
    const secondAssigned = () => firstValue +
      secondValue +
      thirdValue
  `)
  expect(status).toBe(1)
  expect(output.match(/This function duplicates the implementation/g)).toHaveLength(1)
  expect(output).toContain('line 18')
})

test('checks short names introduced locally or written as properties, not unaliased imports or reads', () => {
  const { status, output } = lint(`
    import { z, longer as q } from 'package'
    import('package', { with: { a: 'attribute' } })
    const position = z.position
    consume(position.x, position.y)
    type Coords = { x: number; y: number }
    const { x: left, y } = position
    const object = { w: left }
    position.v = left
    ({ width: position.u } = position)
    class Box { #n = 1 }
  `)
  expect(status).toBe(1)
  expect(Array.from(output.matchAll(/Use a descriptive identifier instead of "(.)"/g), match => match[1]).sort())
    .toEqual(['n', 'q', 'u', 'v', 'w', 'y'])
})

test('reports unsafe regexes and dynamic eval as errors', () => {
  const { status, output } = lint(`
    const literal = /(a+)+$/
    const built = new RegExp('(b+)+$')
    eval(userInput)
  `)
  expect(status).toBe(1)
  expect(output.match(/This regular expression may take exponential time/g)).toHaveLength(2)
  expect(output).toContain('detect-eval-with-expression')
})

test('reports dynamic indexing, patterns and shell commands without failing', () => {
  const { status, output } = lint(`
    import { exec as runCommand } from 'node:child_process'
    const entry = records[userInput]
    const pattern = new RegExp(userInput)
    runCommand(userInput)
  `)
  expect(status).toBe(0)
  for (const name of ['detect-object-injection', 'detect-non-literal-regexp', 'detect-child-process']) {
    expect(output).toContain(name)
  }
})

test('enforces comment, parameter and identifier policy', () => {
  const { status, output } = lint(`
    // This comment narrates the code.
    const a = 1
    function tooMany(first: number, second: number, third: number) { return first + second + third }
    interface Handler { dispatch(first: number, second: number, third: number): void }
    class Item { constructor(${Array.from({ length: 11 }, (_, index) => `arg${index}: number`).join(', ')}) {} }
  `)
  expect(status).toBe(1)
  expect(output).toContain('no-comments')
  expect(output).toContain('id-length')
  expect(output.match(/3 parameters exceed the limit of 2/g)).toHaveLength(2)
  expect(output).toContain('11 parameters exceed the limit of 10')
})

test('accepts generic type names, rationale, a TS this parameter and static security inputs', () => {
  const { status, output } = lint(`
    /**
     * @license MIT
     */
    // WHY: This signature preserves the receiver and contextual type.
    type Result<T> = { value: T }
    function wrap<T>(this: object, value: T, fallback: T): Result<T> {
      const result: Result<T> = { value: value ?? fallback }
      return result
    }
    /* DESIGN: The constructor has a separate limit. */
    class Point { constructor(first: number, second: number, third: number) {} }
    const pattern = new RegExp('^some' + 'thing$')
    const literal = /[a-z]+/
    const entry = records['fixed']
    import { exec } from 'node:child_process'
    exec('printf ok')
  `)
  expect(status).toBe(0)
  for (const name of ['id-length', 'no-comments', 'better-max-params', 'prefer-immediate-return',
    'detect-unsafe-regex', 'detect-non-literal-regexp', 'detect-object-injection', 'detect-child-process']) {
    expect(output).not.toContain(name)
  }
})
