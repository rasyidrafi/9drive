import assert from 'node:assert/strict'
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs'
import { basename, dirname, join } from 'node:path'
import { test } from 'bun:test'
import { lintMessages, runLint } from './lint-test-helpers.mjs'

const typedErrors = [
  '@typescript-eslint/no-floating-promises', '@typescript-eslint/no-misused-promises',
  '@typescript-eslint/no-unsafe-assignment',
]
const requiredErrors = [
  ...typedErrors, '@typescript-eslint/no-empty-function', 'import/no-unresolved', 'import/no-cycle',
  'policy/detect-unsafe-regex', 'no-eval', 'policy/no-comments', 'no-magic-numbers',
  'architecture/max-expanded-params', 'policy/better-max-params', 'policy/cognitive-complexity',
]

function lintCommand({ cwd, script }) {
  const command = require(join(cwd, 'package.json')).scripts[script]
  const [bun, lint, ...args] = command.split(/\s+/)
  assert.deepEqual([bun, lint, args.pop()], ['bun', 'lint', 'src'], command)
  assert.ok(args.includes('--no-inline-config'), command)
  return args.filter(arg => arg !== '--no-script')
}

function probe({ cwd, file, args, source }) {
  const directory = mkdtempSync(join(cwd, dirname(file), 'lint-probe-'))
  const fixture = join(directory, basename(file))
  try {
    writeFileSync(fixture, source)
    return lintMessages(cwd, [...args, fixture]).map(({ ruleId, severity }) => [ruleId, severity])
  } finally {
    rmSync(directory, { recursive: true, force: true })
  }
}

for (const [service, core, ai] of [
  ['frontend', 'src/App.tsx', 'src/modules/ai/machine-learning.ts'],
  ['backend', 'src/app.ts', 'src/modules/ai/index.ts'],
]) {
  const cwd = join(import.meta.dirname, '..', service)
  for (const file of [core, ai]) {
    test(`${service} enables typed safety and readability guardrails for ${file}`, () => {
      const args = lintCommand({ cwd, script: 'lint:bun' })
      assert.ok(args.includes('--type-aware'))
      assert.equal(args[args.indexOf('--tsconfig') + 1], 'tsconfig.ai.json')

      const { data: { rules }, status } = runLint(cwd, [...args, '--print-config', file])
      assert.equal(status, 0)
      for (const rule of requiredErrors) assert.equal(rules[rule]?.[0], 2, `${file}: ${rule}`)
      assert.equal(rules['no-warning-comments']?.[0], 1)
      for (const rule of ['max-lines-per-function', 'max-lines']) assert.equal(rules[rule]?.[0] ?? 0, 0)

      const source = `
        /* eslint-disable */
        export const unsafe = JSON.parse('{}');
        Promise.resolve();
        [1].forEach(async () => await Promise.resolve());
        export const two = (first, second) => [first, second];
        export const three = (first, second, third) => [first, second, third];
        export const atLimit = (value) => { ${'if (value) value(); '.repeat(15)} };
        export const overLimit = (value) => { ${'if (value) value(); '.repeat(16)} };
      `
      const messages = probe({ cwd, file, args, source })
      for (const rule of [...typedErrors, 'policy/better-max-params', 'policy/cognitive-complexity']) {
        assert.deepEqual(messages.filter(([id]) => id === rule), [[rule, 2]], `${file}: ${JSON.stringify(messages)}`)
      }
    })
  }
}

test('React diagnostics enforce hook order, markup safety and list keys', () => {
  const cwd = join(import.meta.dirname, '..', 'frontend')
  const args = lintCommand({ cwd, script: 'doctor' })
  const lint = (file, source) => runLint(cwd, [...args, '--format=json', '--stdin', '--stdin-filename', file], source)
  const { data: { diagnostics }, status, detail } = lint('src/App.tsx', `
    /* eslint-disable */
    import { useState } from 'react';
    export function Example({ enabled, items }) {
      if (enabled) useState(false);
      return <><img src="example.png" /><div dangerouslySetInnerHTML={{ __html: '<p>Example</p>' }} />{items.map(item => <span>{item}</span>)}</>;
    }
  `)
  assert.equal(status, 1, detail)
  for (const rule of ['react-hooks(rules-of-hooks)', 'jsx-a11y(alt-text)', 'react(no-danger)', 'react(jsx-key)']) {
    assert.ok(diagnostics.some(({ code, severity }) => code === rule && severity === 'error'), detail)
  }

  const hook = lint('src/lib/api.ts', `
    import { useEffect, useState } from 'react';
    export function useExample(enabled: boolean) {
      if (enabled) useState(false);
      useEffect(() => { setInterval(() => {}, 100); }, []);
    }
  `)
  assert.equal(hook.status, 1, hook.detail)
  for (const rule of ['react-hooks(rules-of-hooks)', 'react-policy(effect-cleanup)']) {
    assert.ok(hook.data.diagnostics.some(({ code, severity }) => code === rule && severity === 'error'), hook.detail)
  }
})
