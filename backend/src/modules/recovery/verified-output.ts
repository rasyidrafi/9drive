export type VerifiedOutput = { digest: string; bytes: bigint }

export type VerifiedOutputOptions = {
  output: string
  signal: AbortSignal
  onVerified?: (proof: VerifiedOutput) => void
}
