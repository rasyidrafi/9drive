import { useCallback, useLayoutEffect, useState, useSyncExternalStore, type FormEvent } from 'react'
import { apiFetch } from '@/lib/api'
import { createShareDialog } from '@/lib/share-dialog'
import type { FileItem, FolderItem } from '@/data/drive-data'
import { hasFileId, hasFolderId } from './mapping'

type ShareDialogSnapshot = ReturnType<ReturnType<typeof createShareDialog>['getSnapshot']>

type InviteOptions = {
  activeFile: FileItem | null
  activeFolder: FolderItem | null
}

export function useShareDialog({
  setMessage,
  filesPath,
}: {
  setMessage: (message: string) => void
  filesPath: string
}) {
  const [share] = useState(() =>
    createShareDialog({
      createLink: async (id, signal) =>
        (
          await apiFetch<{ url: string }>(`/files/${encodeURIComponent(id)}/share`, {
            method: 'POST',
            signal,
          })
        ).url,
      createPublicLink: async (id, signal) =>
        (
          await apiFetch<{ url?: string }>(`/files/${encodeURIComponent(id)}/public-permission`, {
            method: 'POST',
            signal,
          })
        ).url,
      copyLink: (url) => navigator.clipboard.writeText(url),
    }),
  )
  const subscribe = useCallback((listener: () => void) => share.subscribe(listener), [share])
  const getSnapshot = useCallback(() => share.getSnapshot(), [share])
  const sharing = useSyncExternalStore(subscribe, getSnapshot)
  const closeShare = useCallback(() => {
    share.close()
  }, [share])
  useLayoutEffect(() => closeShare, [closeShare, filesPath])

  function openShare(file: FileItem | null) {
    if (!hasFileId(file)) return
    setMessage('')
    void share.open({ id: file.id, name: file.name, accountProvider: file.accountProvider })
  }

  return {
    sharing,
    openShare,
    closeShare,
    copyShare: (selected: ShareDialogSnapshot) => {
      void share.copy(selected)
    },
    makePublic: (selected: ShareDialogSnapshot) => {
      void share.makePublic(selected)
    },
  }
}

async function submitInvite(input: {
  email: string
  role: string
  targetType: 'file' | 'folder'
  targetId: string
}) {
  await apiFetch('/invites', { method: 'POST', body: JSON.stringify(input) })
}

type InviteState = {
  open: boolean
  email: string
  role: string
  targetType: 'file' | 'folder'
  targetId: string
  message: string
  inviting: boolean
}

const initialInviteState: InviteState = {
  open: false,
  email: '',
  role: 'viewer',
  targetType: 'file',
  targetId: '',
  message: '',
  inviting: false,
}

function useInviteState() {
  const [state, setState] = useState(initialInviteState)
  const patch = (change: Partial<InviteState>) => setState((current) => ({ ...current, ...change }))
  return { state, patch }
}

export function useInvites({ activeFile, activeFolder }: InviteOptions, notify: (message: string) => void) {
  const { state, patch } = useInviteState()

  async function sendInvite(event: FormEvent) {
    event.preventDefault()
    if (state.inviting || state.targetId === '') return
    patch({ inviting: true, message: '' })
    try {
      await submitInvite({
        email: state.email,
        role: state.role,
        targetType: state.targetType,
        targetId: state.targetId,
      })
      patch(initialInviteState)
      notify('Invite saved. Member will appear in Shared.')
      window.dispatchEvent(new Event('9drive:invites-changed'))
    } catch (error) {
      patch({ message: error instanceof Error ? error.message : 'Failed to send invite' })
    } finally {
      patch({ inviting: false })
    }
  }

  return {
    ...state,
    patch,
    inviteToFile: () => {
      if (hasFileId(activeFile)) patch({ targetType: 'file', targetId: activeFile.id, open: true })
    },
    inviteToFolder: () => {
      if (hasFolderId(activeFolder))
        patch({ targetType: 'folder', targetId: activeFolder.id, open: true })
    },
    closeInvite: () => patch({ open: false, message: '' }),
    sendInvite,
  }
}
