/* ============================================================
   Estado de la sincronización guardado en el navegador
   ------------------------------------------------------------
   La «base» es la última versión de los datos que este
   navegador y el servidor tenían en común. Se guarda en una
   base IndexedDB propia (no en localStorage, que ya va justo
   de espacio, ni en la de documentos, para no tener que
   cambiar su versión con pestañas antiguas abiertas).
   ============================================================ */

import type { Snapshot } from './syncMerge'

export type SyncBase = {
  /** Versión del servidor (updatedAt) a la que corresponde la base */
  version: string | null
  data: Snapshot
}

const DB_NAME = 'alamos-crm-sync'
const STORE = 'state'
const KEY = 'base'

let dbPromise: Promise<IDBDatabase> | null = null

const openDb = (): Promise<IDBDatabase> => {
  if (dbPromise) return dbPromise
  dbPromise = new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB no disponible'))
      return
    }
    const req = indexedDB.open(DB_NAME, 1)
    req.onupgradeneeded = () => {
      if (!req.result.objectStoreNames.contains(STORE)) req.result.createObjectStore(STORE)
    }
    req.onsuccess = () => resolve(req.result)
    req.onerror = () => {
      dbPromise = null
      reject(req.error)
    }
  })
  return dbPromise
}

const withTimeout = <T,>(p: Promise<T>, ms: number): Promise<T> =>
  new Promise((resolve, reject) => {
    const t = setTimeout(() => reject(new Error('timeout')), ms)
    p.then((v) => { clearTimeout(t); resolve(v) }, (e) => { clearTimeout(t); reject(e) })
  })

export const loadSyncBase = async (): Promise<SyncBase | null> => {
  try {
    const db = await withTimeout(openDb(), 3000)
    return await withTimeout(
      new Promise<SyncBase | null>((resolve, reject) => {
        const req = db.transaction(STORE, 'readonly').objectStore(STORE).get(KEY)
        req.onsuccess = () => {
          const v = req.result as SyncBase | undefined
          resolve(v && typeof v === 'object' && v.data && typeof v.data === 'object' ? v : null)
        }
        req.onerror = () => reject(req.error)
      }),
      3000,
    )
  } catch (err) {
    console.warn('[Sync] no se pudo leer la base guardada:', err)
    return null
  }
}

export const saveSyncBase = async (base: SyncBase): Promise<void> => {
  try {
    const db = await withTimeout(openDb(), 3000)
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE, 'readwrite')
      tx.objectStore(STORE).put(base, KEY)
      tx.oncomplete = () => resolve()
      tx.onerror = () => reject(tx.error)
      tx.onabort = () => reject(tx.error)
    })
  } catch (err) {
    console.warn('[Sync] no se pudo guardar la base:', err)
  }
}
