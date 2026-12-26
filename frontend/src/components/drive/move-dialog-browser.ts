import { useLayoutEffect, useMemo, useRef, useState } from 'react'
import type { FolderItem } from '@/data/drive-data'
import { folderIndex } from '@/lib/folder-browser'

export type MoveDialogProps = {
  description: string
  folders: FolderItem[]
  sourceId?: string
  loading: boolean
  error?: string
  retry: () => void
  onCreate: (name: string, parentId: string | null) => Promise<FolderItem>
  onMove: (id: string | null) => Promise<void>
  onClose: () => void
}

function useFolderNavigation(folders: FolderItem[]) {
  const [current, setCurrent] = useState('')
  const [query, setQuery] = useState('')
  const [created, setCreated] = useState<FolderItem[]>([])
  const index = useMemo(() => folderIndex([...created, ...folders]), [created, folders])
  const parts = index.path(current)
  const path = formatFolderPath(parts)
  const results = useMemo(() => index.list(current, query), [index, current, query])
  const searching = query.trim() !== ''
  const list = useRef<HTMLDivElement>(null)
  const heading = useRef<HTMLElement>(null)

  useLayoutEffect(() => {
    if (list.current) list.current.scrollTop = 0
  }, [query, current])

  function navigate(id: string) {
    setQuery('')
    setCurrent(id)
    heading.current?.focus({ preventScroll: true })
  }

  function addFolder(folder: FolderItem) {
    setCreated((previous) => [...previous, folder])
  }

  return {
    current,
    query,
    index,
    parts,
    path,
    results,
    searching,
    list,
    heading,
    setQuery,
    navigate,
    addFolder,
  }
}

export function useMoveBrowser(props: MoveDialogProps) {
  const { folders, sourceId, loading, error, onClose } = props
  const navigation = useFolderNavigation(folders)
  const [name, setName] = useState<string | null>(null)
  const [pending, setPending] = useState(false)
  const [failure, setFailure] = useState('')
  const creating = name !== null
  const sourceName = sourceId === undefined ? null : navigation.index.path(sourceId).at(-1)?.name
  const unavailable = loading || Boolean(error) || pending || !navigation.parts.length

  function browse(id: string) {
    if (pending) return
    setName(null)
    setFailure('')
    navigation.navigate(id)
  }

  async function submit() {
    if (unavailable || navigation.searching) return
    setPending(true)
    setFailure('')
    try {
      await submitDestination({ props, navigation, name, browse })
    } catch (err) {
      setFailure(err instanceof Error ? err.message : 'Could not complete this action. Try again.')
    } finally {
      setPending(false)
    }
  }

  function close() {
    if (pending) return
    if (creating) setName(null)
    else onClose()
  }

  return {
    ...navigation,
    name,
    pending,
    failure,
    creating,
    sourceName,
    unavailable,
    browse,
    submit,
    close,
    setName,
    setFailure,
  }
}

async function submitDestination({
  props,
  navigation,
  name,
  browse,
}: {
  props: MoveDialogProps
  navigation: ReturnType<typeof useFolderNavigation>
  name: string | null
  browse: (id: string) => void
}) {
  const { current, addFolder } = navigation
  const destinationId = current || null
  if (name !== null) {
    const trimmedName = name.trim()
    if (!trimmedName) return
    const folder = await props.onCreate(trimmedName, destinationId)
    if (typeof folder.id !== 'string' || !folder.id)
      throw new Error('Could not open the new folder.')
    addFolder(folder)
    browse(folder.id)
  } else if (current !== props.sourceId) {
    await props.onMove(destinationId)
  }
}

export type MoveBrowser = ReturnType<typeof useMoveBrowser>

export function formatFolderPath(parts: ReadonlyArray<{ name: string }>) {
  return parts.map((part) => part.name).join(' / ')
}
