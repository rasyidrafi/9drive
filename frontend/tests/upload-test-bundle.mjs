import { fileURLToPath } from 'node:url'
import { build } from 'vite'

// Exercise the production API helper, including refresh, without an HTTP server.
const entry = 'resumable-upload-test-entry'
const bundle = await build({
  configFile: false, envFile: false, logLevel: 'warn',
  resolve: { alias: { '@': fileURLToPath(new URL('../src', import.meta.url)) } },
  plugins: [{
    name: entry,
    resolveId: id => id === entry ? `\0${entry}` : null,
    load: id => id === `\0${entry}` ? `export * from '@/lib/resumable-upload'; export * from '@/lib/auth'` : null,
  }],
  build: { write: false, lib: { entry, formats: ['es'], fileName: entry }, rollupOptions: { input: entry } },
})
const output = Array.isArray(bundle) ? bundle[0].output : bundle.output
export const { createUploadActions, setAuthSession } =
  await import(`data:text/javascript;base64,${Buffer.from(output.find(item => item.type === 'chunk').code).toString('base64')}`)
