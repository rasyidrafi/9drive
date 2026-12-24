import { startExpirySweep } from './modules/uploads/upload-expiry.js'
import { app, startExtensions } from './app.js'
import { env } from './config/env.js'

app.listen(env.APP_PORT, () => {
  startExpirySweep()
  startExtensions()
  console.log(`Backend running on http://localhost:${env.APP_PORT}`)
})
