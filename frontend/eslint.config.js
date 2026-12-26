import reactDoctor from 'eslint-plugin-react-doctor'
import { guardrails } from '../scripts/eslint.mjs'

export default [
  ...guardrails(import.meta.dirname),
  { ...reactDoctor.configs.recommended, files: ['src/**/*.{ts,tsx}'] },
]
