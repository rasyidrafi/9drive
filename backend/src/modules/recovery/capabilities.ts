const maxRasterBytes = 16_777_216n
const maxMovieBytes = 10_737_418_240n

type Capability = {
  format: string
  kind: 'image' | 'probe'
  inputLimit: bigint
  profile: string
  proofFixtures: readonly string[]
}

export const recoveryCapabilities: readonly Capability[] = [
  { format: 'gif', kind: 'image', inputLimit: maxRasterBytes, profile: 'GIF complete, terminal trailer, or validated unlooped prefix',
    proofFixtures: ['recovery-gif-presentation.test.ts', 'recovery-gif-partial.test.ts'] },
  { format: 'png', kind: 'image', inputLimit: maxRasterBytes, profile: 'Non-interlaced still PNG with optional missing IEND repair',
    proofFixtures: ['recovery-raster-presentation.test.ts'] },
  { format: 'jpeg', kind: 'image', inputLimit: maxRasterBytes, profile: 'Baseline single-scan JPEG, bounded JFIF profile, optional terminal EOI repair',
    proofFixtures: ['recovery-jpeg-proof.test.ts', 'recovery-jpeg-presentation.test.ts'] },
  { format: 'webp', kind: 'image', inputLimit: maxRasterBytes, profile: 'Lossless still and bounded animated WebP with optional RIFF length repair',
    proofFixtures: ['recovery-render-image.test.ts', 'recovery-image-plan.test.ts'] },
  { format: 'bmff', kind: 'probe', inputLimit: maxMovieBytes, profile: 'Fast-start AVC with optional single AAC-LC audio; damaged final movie header and proven 32-bit duration overflow',
    proofFixtures: ['recovery-video.test.ts', 'bmff-plan.test.ts'] },
]
