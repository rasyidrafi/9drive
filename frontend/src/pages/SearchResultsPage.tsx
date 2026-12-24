import { Navigate, useSearchParams } from 'react-router-dom'
import { driveLocation, hasFileFilters } from '@/lib/drive-listing'
import { FileBrowser } from './AllFilesPage'

export function SearchResultsPage() {
  const [params] = useSearchParams()
  if (!hasFileFilters(params)) return <Navigate replace to={driveLocation(params)} />
  return <FileBrowser view="search" />
}
