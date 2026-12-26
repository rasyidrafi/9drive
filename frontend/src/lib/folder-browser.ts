import type { FolderItem } from '../data/drive-data'

type Destination = Pick<FolderItem, 'name' | 'color' | 'iconUrl' | 'parentId'> & { id: string }
export const driveRoot: Destination = { id: '', name: 'My drive', color: '' }

export function folderIndex(folders: readonly FolderItem[]) {
  const byId = new Map<string, Destination>()
  for (const folder of folders) {
    if (folder.id != null && folder.id !== '') byId.set(folder.id, { ...folder, id: folder.id })
  }
  const sorted = [...byId.values()].sort((left, right) => left.name.localeCompare(right.name, undefined, { numeric: true }))
  function path(id: string) {
    const seen = new Set<string>()
    const parts: Destination[] = []
    while (id) {
      const folder = byId.get(id)
      if (!folder || seen.has(id)) return []
      seen.add(id)
      parts.push(folder)
      id = folder.parentId ?? ''
    }
    return [driveRoot, ...parts.reverse()]
  }
  function list(parentId: string, query: string) {
    const term = query.trim().toLocaleLowerCase()
    return term ? sorted.filter(folder => folder.name.toLocaleLowerCase().includes(term))
      : sorted.filter(folder => (folder.parentId ?? '') === parentId)
  }
  return { path, list }
}
