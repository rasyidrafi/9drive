import { CompressionWorkerClient } from '../src/modules/compressor/client.js'
import { processCompressionJob } from '../src/modules/compressor/runner.js'
import { runVerification } from '../src/modules/verification/direct-verification.js'

const client = new CompressionWorkerClient(process.env.DIRECT_COMPRESSION_E2E_API!, process.env.DIRECT_COMPRESSION_E2E_TOKEN!)
const signal = new AbortController().signal
if (!await runVerification({ url: process.env.DIRECT_COMPRESSION_E2E_VERIFY!, token: process.env.DIRECT_COMPRESSION_E2E_TOKEN!, signal })) throw new Error('No verification job was claimable')
await client.heartbeat(['image.compress', 'video.compress'], signal)
const job = await client.claim(signal)
if (!job) throw new Error('No compression job was claimable')
await processCompressionJob(client, { job, signal, options: { workRoot: process.env.DIRECT_COMPRESSION_E2E_SCRATCH! } })
