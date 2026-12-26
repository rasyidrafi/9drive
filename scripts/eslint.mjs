import { lstatSync, mkdirSync } from 'node:fs'
import { createRequire, enableCompileCache } from 'node:module'
import { join } from 'node:path'
import { architecture, parameterLimits } from './architecture.mjs'

// Only cache Node's compiled modules, never ESLint results or TypeScript programs.
// Keep bytecode private and tied to the lifetime of the trusted npm install.
export function prepareLintCli(root) {
  if (!process.getuid || process.env.NODE_DISABLE_COMPILE_CACHE) return
  const directory = join(root, 'node_modules/.9drive-lint-bytecode')
  try {
    let info = lstatSync(directory, { throwIfNoEntry: false })
    if (!info) {
      mkdirSync(directory, { mode: 0o700 })
      info = lstatSync(directory)
    }
    if (info.isDirectory() && info.uid === process.getuid() && (info.mode & 0o077) === 0) {
      enableCompileCache(directory)
    }
  } catch {
    // Read-only installs can still lint without a compile cache.
  }
}

// Resolve plugins from the service being linted; both have independent npm installs.
export function guardrails(root) {
  const load = createRequire(join(root, 'package.json'))
  const { defineConfig } = load('eslint/config')
  const ts = load('typescript-eslint')
  const { createTypeScriptImportResolver } = load('eslint-import-resolver-typescript')
  const project = join(root, 'tsconfig.ai.json')
  const files = ['src/**/*.{ts,tsx}']
  return defineConfig({
    files,
    extends: ts.configs.recommendedTypeChecked,
    languageOptions: { parserOptions: { project, tsconfigRootDir: root } },
    linterOptions: { noInlineConfig: true, reportUnusedDisableDirectives: 'error' },
    plugins: {
      architecture,
      'import-x': load('eslint-plugin-import-x').importX,
      sonarjs: load('eslint-plugin-sonarjs'),
      security: load('eslint-plugin-security'),
      'eslint-comments': load('@eslint-community/eslint-plugin-eslint-comments'),
      'no-comments': load('eslint-plugin-no-comments'),
      'better-max-params': load('eslint-plugin-better-max-params'),
    },
    settings: {
      'import-x/resolver-next': [createTypeScriptImportResolver({ project })],
      'import-x/extensions': ['.js', '.ts', '.tsx'],
      'import-x/parsers': { '@typescript-eslint/parser': ['.ts', '.tsx'] },
    },
    rules: {
      // Biome owns syntactic checks, including unused variables and explicit any.
      '@typescript-eslint/no-unused-vars': 'off',
      '@typescript-eslint/no-explicit-any': 'off',
      '@typescript-eslint/return-await': ['error', 'always'],
      '@typescript-eslint/strict-boolean-expressions': ['error', {
        allowNullableObject: true, allowNullableBoolean: true,
      }],
      '@typescript-eslint/switch-exhaustiveness-check': 'error',
      '@typescript-eslint/no-unnecessary-condition': 'error',
      '@typescript-eslint/no-empty-function': 'error',
      '@typescript-eslint/only-throw-error': 'error',
      '@typescript-eslint/prefer-nullish-coalescing': 'error',
      '@typescript-eslint/prefer-readonly': 'error',
      '@typescript-eslint/consistent-type-definitions': ['error', 'type'],
      'import-x/no-unresolved': 'error',
      'import-x/no-cycle': 'error',
      'import-x/no-self-import': 'error',
      'import-x/no-duplicates': 'error',
      'import-x/no-extraneous-dependencies': ['error', { packageDir: [root, join(root, 'src/modules/ai')] }],
      'import-x/first': 'error',
      'import-x/newline-after-import': 'error',
      'no-restricted-imports': ['error', { patterns: ['../../../*'] }],
      'architecture/no-sync-fs': 'error',
      'architecture/explicit-env-boolean': 'error',
      'no-restricted-properties': ['error', {
        object: 'process', property: 'env', message: 'Read configuration at the service boundary.',
      }],
      'no-alert': 'error',
      'no-warning-comments': ['warn', { terms: ['todo', 'fixme', 'xxx', 'hack'], location: 'anywhere' }],
      'no-constant-binary-expression': 'error',
      'eslint-comments/require-description': 'error',
      'eslint-comments/no-unlimited-disable': 'error',
      'no-comments/disallowComments': ['error', { allow: ['@license', '@preserve', 'WHY:', 'DESIGN:'] }],
      'better-max-params/better-max-params': ['error', parameterLimits],
      'architecture/max-expanded-params': 'error',
      'no-magic-numbers': ['error', {
        detectObjects: false, enforceConst: true, ignore: [0, 1, -1, 2], ignoreArrayIndexes: true,
      }],
      'max-classes-per-file': ['error', 1],
      'id-length': ['error', { min: 2 }],
      'max-statements': ['error', 20],
      'max-depth': ['error', 4],
      'max-nested-callbacks': ['warn', 3],
      complexity: ['error', 10],
      'sonarjs/cognitive-complexity': ['error', 15],
      'sonarjs/no-duplicate-string': ['error', { threshold: 5 }],
      'sonarjs/no-identical-functions': 'error',
      'sonarjs/no-collapsible-if': 'error',
      'sonarjs/prefer-immediate-return': 'error',
      'security/detect-unsafe-regex': 'error',
      'security/detect-eval-with-expression': 'error',
      'security/detect-object-injection': 'warn',
      'security/detect-non-literal-regexp': 'warn',
      'security/detect-child-process': 'warn',
      'no-eval': 'error',
      'no-implied-eval': 'error',
      'no-new-func': 'error',
    },
  }, {
    files,
    ignores: ['src/main.tsx', 'src/server.ts'],
    rules: { 'architecture/no-bootstrap-import': 'error' },
  }, {
    files: ['src/{modules,lib,utils,components}/**/*.{ts,tsx}'],
    rules: { 'architecture/no-startup-work': 'error' },
  }, {
    files: ['src/config/**/*.ts', 'src/modules/**/config.ts', 'src/scripts/**/*.ts'],
    rules: { 'no-restricted-properties': 'off' },
  })
}
