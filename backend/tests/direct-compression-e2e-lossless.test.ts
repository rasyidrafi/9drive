export {}
process.env.DIRECT_COMPRESSION_E2E_LOSSLESS = '1'
await import('./direct-compression-e2e.test.js')
