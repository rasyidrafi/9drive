import { useCallback, useEffect, useRef, useState } from 'react'
import type { GalleryFile } from '@/lib/gallery'
import { PEOPLE_PAGE_SIZE, groupFacesByFile, isPeopleAccessDenied, isStaleError, peopleApi, type FaceList } from './api'
import type { PeopleCollections } from './people-collections'

export type AlbumPage = { offset: number; data: FaceList }
type ViewerPage = AlbumPage & { files: GalleryFile[]; valid: boolean }

function makePage(page: AlbumPage, frames: boolean): ViewerPage {
  const groups = groupFacesByFile(page.data.items)
  const filesById = new Map((page.data.files ?? []).map(file => [file.id, file]))
  const files = groups.map(({ fileId, faces }) => filesById.get(fileId) ?? {
    id: fileId, name: 'Photo', mimeType: 'image/*', thumbnailVersion: '', createdAt: faces[0]?.date ?? '',
  })
  if (!frames) return { ...page, files, valid: true }
  const offset = groups[0]?.faces[0]?.fileIndex
  const valid = offset !== undefined && groups.every((group, index) => group.faces.every(face => face.fileIndex === offset + index))
  return { ...page, offset: offset ?? 0, files, valid }
}

function failureMessage(error: unknown) {
  return isStaleError(error) ? 'This album changed. Close the preview and refresh to continue.' : 'Couldn’t load that page. Try again.'
}

export function useAlbumViewer({ data, initial, fileId }: { data: PeopleCollections; initial: AlbumPage; fileId: string }) {
  const { nav, faces, viewer, status, faceView } = data
  const { clearViewer, setViewerFileId } = viewer
  const { adoptPage } = faces
  const { withdraw } = status
  const [page, setPage] = useState(() => makePage(initial, nav.frameMode))
  const [openedRevision] = useState(initial.data.revision)
  const [pending, setPending] = useState(false)
  const [error, setError] = useState('')
  const request = useRef<AbortController | null>(null)
  useEffect(() => () => request.current?.abort(), [])

  useEffect(() => {
    const refreshed = faces.data
    if (!refreshed || refreshed.revision === page.data.revision) return
    request.current?.abort()
    request.current = null
    setPending(false)
    const next = makePage({ offset: faces.offset, data: refreshed }, nav.frameMode)
    if (next.files.some(file => file.id === fileId)) {
      setError('')
      setPage(next)
      return
    }
    const localIndex = page.files.findIndex(file => file.id === fileId)
    if (faceView === null || localIndex < 0) { clearViewer(); return }
    const position = page.offset + localIndex
    const offset = Math.floor(position / PEOPLE_PAGE_SIZE) * PEOPLE_PAGE_SIZE
    const controller = new AbortController()
    request.current = controller
    void peopleApi.listFaces({ view: faceView, personId: nav.detailPersonId, profileId: nav.profileId,
      offset, revision: refreshed.revision, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      const updated = makePage({ offset, data: result }, false)
      if (result.revision !== refreshed.revision || updated.files.at(position - offset)?.id !== fileId) {
        clearViewer()
        return
      }
      setError('')
      setPage(updated)
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return
      if (isPeopleAccessDenied(failure)) withdraw()
      clearViewer()
    }).finally(() => {
      if (!controller.signal.aborted) request.current = null
    })
    return () => controller.abort()
  }, [faces.data, faces.offset, fileId, faceView, nav.detailPersonId, nav.frameMode, nav.profileId, page, clearViewer, withdraw])

  const availableAt = useCallback((position: number) => position < page.offset ? undefined : page.files.at(position - page.offset), [page])
  const select = useCallback((position: number) => {
    const loaded = availableAt(position)
    if (loaded) {
      request.current?.abort()
      request.current = null
      setPending(false)
      setError('')
      setViewerFileId(loaded.id)
      return
    }
    if (pending || faceView === null) return
    const offset = Math.floor(position / PEOPLE_PAGE_SIZE) * PEOPLE_PAGE_SIZE
    const controller = new AbortController()
    request.current = controller
    setPending(true)
    setError('')
    void peopleApi.listFaces({ view: faceView, personId: nav.detailPersonId, profileId: nav.profileId,
      offset, revision: page.data.revision, signal: controller.signal }).then(result => {
      if (controller.signal.aborted) return
      const next = makePage({ offset, data: result }, false)
      const target = next.files.at(position - offset)
      if (result.revision !== page.data.revision || !target) throw new Error('Album changed')
      setPage(next)
      setViewerFileId(target.id)
      if (!nav.frameMode) adoptPage(offset, result)
    }).catch((failure: unknown) => {
      if (controller.signal.aborted) return
      if (isPeopleAccessDenied(failure)) withdraw()
      else setError(failureMessage(failure))
    }).finally(() => {
      if (!controller.signal.aborted) { request.current = null; setPending(false) }
    })
  }, [availableAt, faceView, adoptPage, nav.detailPersonId, nav.frameMode, nav.profileId, page.data.revision, pending, withdraw, setViewerFileId])

  const localIndex = page.files.findIndex(file => file.id === fileId)
  const current = localIndex < 0 ? undefined : page.files.at(localIndex)
  const openedFrame = viewer.openedFrame
  const freshFrame = openedFrame && (faces.data?.revision === openedRevision || faces.data?.items.some(face => face.id === openedFrame.id)) ? openedFrame : null
  const currentFaces = freshFrame?.fileId === fileId ? [freshFrame] : page.data.items.filter(face => face.fileId === fileId)
  return { page, current, refreshing: faces.data !== null && faces.data.revision !== page.data.revision, index: page.offset + localIndex, availableAt, select, pending, error, currentFaces, openedFrame: freshFrame }
}
