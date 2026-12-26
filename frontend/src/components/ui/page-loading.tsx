export function PageLoading({ label = 'Loading page' }: { label?: string }) {
  return <div className="page-loading" role="status" aria-label={label} />
}
