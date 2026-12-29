import { Readable } from 'node:stream'
import { runProcess } from '../compression/validate-video-process.js'
import type { Asset } from '../compression/validate.js'

const applicationLimit = 67_108_864
const wallClockLimitMs = 10_800_000
const restrictedArgs = ['-v', 'error', '-max_alloc', String(applicationLimit), '-protocol_whitelist', 'pipe']
const source = 'pipe:0'
// WHY: Input decoder limits do not constrain FFmpeg's automatic pixel conversion pools.
const filterLimits = ['-filter_threads', '1', '-filter_complex_threads', '1']

// WHY: Callers choose trusted fixed demux/codec arguments. The namespace has no
// WHY: provider credentials, network, host scratch paths or writable file output.
export async function runRecoveryDecoder(options: {
  program: 'ffmpeg' | 'ffprobe'; args: string[]; asset: Asset; signal: AbortSignal;
  outputLimit: number; consume?: (chunk: Buffer) => void
}): Promise<{ stdout: string; digest: string }> {
  if (!options.args.includes(source) || !options.args.includes('-format_whitelist') ||
    !options.args.includes('-codec_whitelist')) throw new Error('Recovery decoder requires a bounded pipe and an allowlisted format and codec')
  const signal = AbortSignal.any([options.signal, AbortSignal.timeout(wallClockLimitMs)])
  const filters = options.program === 'ffmpeg' ? filterLimits : []
  const { stdout, stderr, hashes } = await runProcess({
    isolated: true, program: options.program, args: [...restrictedArgs, ...filters, ...options.args],
    assets: [options.asset], signal, outputLimit: options.outputLimit, consume: options.consume,
  })
  if (stderr !== '' || !hashes[0]) throw new Error('Recovery decoder did not complete cleanly')
  return { stdout, digest: hashes[0] }
}

const capabilityFixture = Buffer.from('P6\n1 1\n255\n\x01\x02\x03', 'latin1')
const startupTimeoutMs = 5000
const smallReportBytes = 4096

export async function checkRecoverySandbox(shutdown: AbortSignal) {
  const signal = AbortSignal.any([shutdown, AbortSignal.timeout(startupTimeoutMs)])
  const asset = { size: BigInt(capabilityFixture.length), mimeType: 'application/octet-stream',
    open: () => Promise.resolve(Readable.from([capabilityFixture])) }
  await runRecoveryDecoder({ program: 'ffprobe', asset, signal, outputLimit: smallReportBytes,
    args: ['-format_whitelist', 'ppm_pipe', '-codec_whitelist', 'ppm', '-f', 'ppm_pipe', '-i', 'pipe:0', '-show_entries', 'stream=width,height'] })
  await runRecoveryDecoder({ program: 'ffmpeg', asset, signal, outputLimit: smallReportBytes,
    args: ['-format_whitelist', 'ppm_pipe', '-codec_whitelist', 'ppm', '-threads', '1', '-f', 'ppm_pipe', '-i', 'pipe:0', '-threads', '1', '-f', 'null', '-'] })
}
