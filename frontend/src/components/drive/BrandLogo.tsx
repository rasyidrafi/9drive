export function BrandLogo({ className }: { className?: string }) {
  return (
    <svg className={className} width="36" height="36" viewBox="0 0 40 40" role="img" aria-label="9Drive logo">
      <path fill="#72a278" d="M2 15Q1 12 4 11L22 3Q25 2 27 4L38 14 16 26Z" />
      <path fill="#d2a447" d="M2 21 24 11 38 20 17 33Z" />
      <path fill="#194d36" d="M2 27 23 17Q25 16 27 17L38 23Q40 25 37 27L17 37Q15 38 13 37L2 31Q-1 29 2 27Z" />
      <path fill="#fff9eb" fillRule="evenodd" d="M18 23C25 20 31 24 25 29L19 33 16 32 21 29C13 31 11 26 18 23M19 25C15 27 19 29 23 27S23 23 19 25" />
    </svg>
  )
}
