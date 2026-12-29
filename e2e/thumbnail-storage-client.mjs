import { clearAuthSession, getSessionId, setAccessToken, setAuthSession } from '../frontend/src/lib/auth'
import { acquireThumbnail, clearThumbnails } from '../frontend/src/lib/thumbnail-cache'
import { discardThumbnails, watchThumbnailSession } from '../frontend/src/lib/thumbnail-session'
import { saveThumbnail, thumbnailBinding, thumbnailIndex } from '../frontend/src/lib/thumbnail-database'

const version = 'a'.repeat(64)
const token = (sub, sid) => 'fixture.' + btoa(JSON.stringify({ sub, sid, exp: 4102444800 })) + '.fixture'
const stop = watchThumbnailSession()

async function read(id) {
  const lease = acquireThumbnail('/files/' + id + '/thumbnail?v=' + version, 'visible')
  try {
    const url = await lease.ready
    const image = new Image()
    image.src = url
    await image.decode()
    return image.naturalWidth
  } catch (error) { return error.status ?? error.name }
  finally { lease.release() }
}

function database(work) {
  return new Promise((resolve, reject) => {
    const request = indexedDB.open('9drive.private-covers', 1)
    request.onerror = () => reject(request.error)
    request.onsuccess = () => {
      const db = request.result
      const tx = db.transaction(['metadata', 'images', 'accounting'], 'readwrite')
      const value = work(tx.objectStore('metadata'), tx.objectStore('images'), tx.objectStore('accounting'))
      tx.oncomplete = () => { db.close(); resolve(value()) }
      tx.onabort = () => { db.close(); reject(tx.error) }
    }
  })
}

window.covers = {
  login(id, sessionId) {
    setAuthSession({ accessToken: token(id, sessionId), sessionId, user: { id, role: 'user' } })
  },
  resume(id) { setAccessToken(token(id, getSessionId())) },
  logout: clearAuthSession,
  close: stop,
  clear: clearThumbnails,
  remove: discardThumbnails,
  read,
  all: ids => Promise.all(ids.map(read)),
  state: () => database((metadata, images, accounting) => {
    const keys = images.getAllKeys()
    const records = metadata.getAll()
    const budget = accounting.get('current')
    return () => ({ keys: keys.result, records: records.result, budget: budget.result })
  }),
  corrupt: id => database((metadata, images) => {
    const request = metadata.get(id)
    request.onsuccess = () => images.put(new Blob([new Uint8Array(request.result.bytes)], { type: 'image/webp' }), id)
    return () => true
  }),
  async lateWrite(id) {
    const index = await thumbnailIndex([id], thumbnailBinding())
    return async () => {
      const blob = new Blob(['late'], { type: 'image/webp' })
      await saveThumbnail(index, { cover: { id, revision: version, bytes: blob.size }, blob })
    }
  },
  fill: () => database((metadata, images, accounting) => {
    const budget = accounting.get('current')
    budget.onsuccess = () => {
      const blob = new Blob(['x'], { type: 'image/webp' })
      for (let i = budget.result.count; i < 4096; i++) {
        const id = 'lru-' + i
        metadata.put({ id, revision: version, bytes: 1, touched: i })
        images.put(blob, id)
      }
      accounting.put({ ...budget.result, count: 4096, bytes: budget.result.bytes + 4096 - budget.result.count }, 'current')
    }
    return () => true
  }),
}
