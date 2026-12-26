import { useCallback } from 'react'
import { useLocation, useNavigate } from 'react-router'

function openedFromFileListing(state: unknown) {
  return state !== null && typeof state === 'object' && 'fromFileListing' in state && state.fromFileListing === true
}

export function useFilePreviewRoute() {
  const location = useLocation()
  const { pathname, search, hash } = location
  const state: unknown = location.state
  const navigate = useNavigate()
  const previewId = new URLSearchParams(search).get('fileId')
  const selectPreview = useCallback((id: string | null) => {
    if (id === null && openedFromFileListing(state)) {
      void navigate(-1)
      return
    }
    const params = new URLSearchParams(search)
    if (id === null) params.delete('fileId')
    else params.set('fileId', id)
    const hasPreview = (previewId ?? '') !== ''
    void navigate({ pathname, search: params.toString(), hash }, {
      replace: id === null || hasPreview,
      state: (id ?? '') !== '' && !hasPreview ? { fromFileListing: true } : state,
      preventScrollReset: true,
    })
  }, [navigate, pathname, search, hash, state, previewId])
  return { previewId, selectPreview }
}
