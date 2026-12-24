import { startQueue } from './modules/ai/queue.js'
import { startExpirySweep } from './modules/uploads/upload-expiry.js'
import { app } from './app.js'
import { env } from './config/env.js'

app.listen(env.APP_PORT, () => {
  startExpirySweep()
  startQueue()
  console.log(`Backend running on http://localhost:${env.APP_PORT}`)
})
