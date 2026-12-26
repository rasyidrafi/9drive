import assert from 'node:assert/strict'
import { createRequire } from 'node:module'
import { join } from 'node:path'
import { test } from 'node:test'

const requiredErrors = [
  '@typescript-eslint/no-empty-function', '@typescript-eslint/no-floating-promises',
  '@typescript-eslint/no-misused-promises', '@typescript-eslint/no-unsafe-assignment',
  'import-x/no-unresolved', 'import-x/no-cycle', 'security/detect-unsafe-regex', 'no-eval',
  'no-comments/disallowComments', 'no-magic-numbers', 'architecture/max-expanded-params',
]

for (const [service, entry, ai] of [
  ['frontend', 'src/App.tsx', 'src/modules/ai/machine-learning.ts'],
  ['backend', 'src/app.ts', 'src/modules/ai/index.ts'],
]) {
  const cwd = join(import.meta.dirname, '..', service)
  const load = createRequire(join(cwd, 'package.json'))
  const { ESLint } = load('eslint')
  const eslint = new ESLint({ cwd })

  test(`${service} loads typed safety and readability rules for core and AI`, async () => {
    for (const file of [entry, ai]) {
      const config = await eslint.calculateConfigForFile(file)
      assert.ok(config, `${file} was ignored`)
      assert.equal(config.linterOptions.noInlineConfig, true)
      assert.ok(config.languageOptions.parserOptions.project)
      const { rules } = config
      for (const rule of requiredErrors) assert.equal(rules[rule]?.[0], 2, `${file}: ${rule}`)
      assert.equal(rules['no-warning-comments'][0], 1)
      assert.equal(rules['better-max-params/better-max-params'][0], 2)
      assert.equal(rules['better-max-params/better-max-params'][1].func, 2)
      assert.equal(rules['max-lines-per-function']?.[0] ?? 0, 0)
      assert.equal(rules['max-lines']?.[0] ?? 0, 0)
      assert.equal(rules['sonarjs/cognitive-complexity'][1], 15)
    }
  })

  if (service !== 'frontend') continue
  test('the installed React Doctor recommended preset applies to TS and TSX', async () => {
    const { recommended } = load('eslint-plugin-react-doctor').default.configs
    const expected = Object.entries(recommended.rules)
    assert.ok(expected.length > 0)
    for (const file of [entry, 'src/lib/api.ts']) {
      const { rules } = await eslint.calculateConfigForFile(file)
      for (const [rule, setting] of expected) {
        const level = Array.isArray(setting) ? setting[0] : setting
        const severity = { off: 0, warn: 1, error: 2 }[level] ?? level
        assert.equal(rules[rule]?.[0], severity, `${file}: ${rule}`)
      }
    }
  })
}
