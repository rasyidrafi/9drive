import { useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router-dom'

export function useFilePreviewRoute() {
  const { pathname, search, hash, state } = useLocation()
  const navigate = useNavigate()
  const previewId = new URLSearchParams(search).get('fileId')
  const selectPreview = useCallback((id: string | null) => {
    // Only go back when we pushed the preview over a listing in this tab.
    if (id === null && state?.fromFileListing) {
      navigate(-1)
      return
    }
    const params = new URLSearchParams(search)
    if (id === null) params.delete('fileId')
    else params.set('fileId', id)
    navigate({ pathname, search: params.toString(), hash }, {
      replace: id === null || !!previewId,
      state: id && !previewId ? { fromFileListing: true } : state,
      preventScrollReset: true,
    })
  }, [navigate, pathname, search, hash, state, previewId])
  return { previewId, selectPreview }
}
