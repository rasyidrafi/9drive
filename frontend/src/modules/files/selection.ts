import { useCallback, useLayoutEffect, useState } from 'react'
import { apiFetch } from '@/lib/api'
import { useSelectAll, useSelectionRange } from '@/lib/collection-selection'
import { createLatestDriveRequest } from '@/lib/drive-listing'
import type { FileItem } from '@/data/drive-data'
import { fileWithId, maxFileBatch } from './mapping'

const selectionLimitMessage = `More than ${maxFileBatch} files match. Narrow your filters or select files individually.`

export type FileSelectionOptions = {
  pagePath: string
  filesPath: string
  starredOnly: boolean
  hasNextCursor: boolean
  files: FileItem[]
  page: { nextCursor: string | null } | undefined | null
  stars: ReadonlySet<string> | null
  total: number
  setMessage: (message: string) => void
}

type SelectionRequest = ReturnType<typeof createLatestDriveRequest>
type SelectionUpdate = (update: (selected: Set<string>) => Set<string>) => void

type SelectionReset = {
  request: SelectionRequest
  setSelecting: (value: boolean) => void
  setSelected: SelectionUpdate
}

type SelectionSource = Pick<FileSelectionOptions, 'page' | 'starredOnly' | 'stars' | 'files'>

type SelectionAllOptions = {
  options: FileSelectionOptions
  selectedFileIds: Set<string>
  request: SelectionRequest
  setSelecting: (value: boolean) => void
  setSelected: SelectionUpdate
  clearSelection: () => void
}

export function restrictSelection(selected: Set<string>, visible: ReadonlySet<string>) {
  if (selected.size === 0) return selected
  let changed = false
  for (const id of selected) {
    if (!visible.has(id)) {
      changed = true
      break
    }
  }
  if (!changed) return selected
  const next = new Set<string>()
  for (const id of selected) {
    if (visible.has(id)) next.add(id)
  }
  return next
}

export function visibleFileIds({ page, starredOnly, stars, files }: SelectionSource) {
  if ((page?.nextCursor ?? '') !== '' && starredOnly && stars !== null) return stars
  const ids = new Set<string>()
  for (const file of files) {
    const id = fileWithId(file)
    if (id !== undefined) ids.add(id)
  }
  return ids
}

export function allVisibleSelected(selected: Set<string>, options: Pick<FileSelectionOptions, 'total' | 'files'>) {
  if (options.total <= 0 || selected.size !== options.total) return false
  return options.files.every((file) => {
    const id = fileWithId(file)
    return id !== undefined && selected.has(id)
  })
}

function resetSelection({ request, setSelecting, setSelected }: SelectionReset) {
  request.cancel()
  setSelecting(false)
  setSelected((selected) => (selected.size === 0 ? selected : new Set()))
}

function useSelectionReset({ filesPath, starredOnly, request, setSelecting, setSelected }: SelectionReset & { filesPath: string; starredOnly: boolean }) {
  useLayoutEffect(() => {
    setSelecting(false)
    setSelected((selected) => (selected.size === 0 ? selected : new Set()))
    return request.cancel
  }, [filesPath, starredOnly, request, setSelecting, setSelected])
}

function useVisibleRestriction({ page, starredOnly, stars, files, setSelected }: SelectionSource & { setSelected: SelectionUpdate }) {
  useLayoutEffect(() => {
    if (page === undefined || page === null) return
    if ((page.nextCursor ?? '') !== '' && !starredOnly) return
    const visible = visibleFileIds({ page, starredOnly, stars, files })
    setSelected((selected) => restrictSelection(selected, visible))
  }, [page, starredOnly, stars, files, setSelected])
}

function useClearSelection({ request, setSelecting, setSelected }: SelectionReset) {
  return useCallback(() => {
    resetSelection({ request, setSelecting, setSelected })
  }, [request, setSelecting, setSelected])
}

function useToggleFileSelection({ request, setSelecting, setSelected }: SelectionReset, rangeFor: ReturnType<typeof useSelectionRange>) {
  return useCallback((file: FileItem, shift = false) => {
    const fileId = fileWithId(file)
    if (fileId === undefined) return
    const range = rangeFor(fileId, shift)
    request.cancel()
    setSelecting(false)
    setSelected((current) => {
      if (range) return new Set([...current, ...range])
      const next = new Set(current)
      if (!current.has(fileId)) next.add(fileId)
      else next.delete(fileId)
      return next
    })
  }, [request, setSelecting, setSelected, rangeFor])
}

function useForgetSelection(setSelected: SelectionUpdate) {
  return useCallback((ids: string[]) => {
    setSelected((current) => {
      const present = ids.some((id) => current.has(id))
      if (!present) return current
      const next = new Set(current)
      for (const id of ids) next.delete(id)
      return next
    })
  }, [setSelected])
}

function useToggleAllVisible({ options, selectedFileIds, request, setSelecting, setSelected, clearSelection }: SelectionAllOptions) {
  return useCallback(() => {
    if (allVisibleSelected(selectedFileIds, options)) {
      clearSelection()
      return
    }
    if (options.total > maxFileBatch || options.files.length > maxFileBatch) {
      options.setMessage(selectionLimitMessage)
      return
    }
    if ((options.page?.nextCursor ?? '') === '') {
      const ids = new Set<string>()
      for (const file of options.files) {
        const id = fileWithId(file)
        if (id !== undefined) ids.add(id)
      }
      setSelected(() => ids)
      return
    }
    setSelecting(true)
    void request.run({
      load: (signal) => apiFetch<{ ids: string[] }>(`${options.pagePath}&idsOnly=1`, { signal }),
      onSuccess: ({ ids }) => {
        setSelected(() => new Set(ids))
        setSelecting(false)
      },
      onError: (error) => {
        const atLimit = error instanceof Error && 'code' in error && error.code === 'FILE_SELECTION_LIMIT'
        options.setMessage(atLimit ? selectionLimitMessage : 'Failed to select all files.')
        setSelecting(false)
      },
    })
  }, [clearSelection, options, request, selectedFileIds, setSelecting, setSelected])
}

export function useFileSelection(options: FileSelectionOptions) {
  const [request] = useState(createLatestDriveRequest)
  const [selecting, setSelecting] = useState(false)
  const [selectedFileIds, setSelectedFileIds] = useState<Set<string>>(new Set())
  const reset: SelectionReset = { request, setSelecting, setSelected: setSelectedFileIds }
  const clearSelection = useClearSelection(reset)
  const rangeFor = useSelectionRange(selectedFileIds, () => options.files.map(fileWithId).filter(id => id !== undefined))
  const toggleFileSelection = useToggleFileSelection(reset, rangeFor)
  const forgetSelection = useForgetSelection(setSelectedFileIds)
  const toggleAllVisibleFiles = useToggleAllVisible({
    options, selectedFileIds, request, setSelecting, setSelected: setSelectedFileIds, clearSelection,
  })
  const allSelected = allVisibleSelected(selectedFileIds, options)
  useSelectAll(options.files.length > 0, () => {
    if (!selecting && !allSelected) toggleAllVisibleFiles()
  })

  useSelectionReset({ ...reset, filesPath: options.filesPath, starredOnly: options.starredOnly })
  useVisibleRestriction({
    page: options.page, starredOnly: options.starredOnly, stars: options.stars,
    files: options.files, setSelected: setSelectedFileIds,
  })

  return {
    selectedFileIds,
    selecting,
    allVisibleSelected: allSelected,
    toggleFileSelection,
    toggleAllVisibleFiles,
    clearSelection,
    forgetSelection,
  }
}
