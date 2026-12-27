import { policy, policyRules } from './policy.mjs'
import { architecture } from './architecture.mjs'
import rules from './native-rules.mjs'

const files = ['src/**/*.{ts,tsx}']
export default [
  {
    files,
    languageOptions: { parserOptions: { ecmaFeatures: { jsx: true } } },
    settings: { 'import/resolver': { typescript: { project: './tsconfig.ai.json' } } },
    plugins: { architecture, policy, import: {}, '@typescript-eslint': {} },
    rules: {
      ...rules,
      ...policyRules,
      'import/no-extraneous-dependencies': ['error', { packageDir: [process.cwd(), `${process.cwd()}/src/modules/ai`] }],
      'architecture/no-sync-fs': 'error',
      'architecture/explicit-env-boolean': 'error',
      'architecture/max-expanded-params': 'error',
    },
  },
  {
    files, ignores: ['src/main.tsx', 'src/server.ts'],
    rules: { 'architecture/no-bootstrap-import': 'error' },
  },
  {
    files: ['src/{modules,lib,utils,components}/**/*.{ts,tsx}'],
    rules: { 'architecture/no-startup-work': 'error' },
  },
  {
    files, ignores: ['src/config/**/*.ts', 'src/modules/**/config.ts', 'src/scripts/**/*.ts'],
    rules: { 'no-restricted-properties': ['error', { object: 'process', property: 'env', message: 'Read configuration at the service boundary.' }] },
  },
]
