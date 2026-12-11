import { useEffect } from 'react'
import { useAuth } from '../contexts/AuthContext'
import {
  APP_DATA_KEYS,
  APP_DATA_UPDATED_AT_KEY,
  APP_DATA_CHANGED_EVENT,
  APP_DATA_SYNC_APPLIED_EVENT,
  APP_DATA_BEFORE_VIEWS_REFRESH_EVENT,
  APP_DATA_VIEWS_REFRESHED_EVENT,
  APP_DATA_STORAGE_FULL_EVENT,
} from '../utils/appData'
import { createSyncEngine } from '../utils/syncEngine'
import { loadSyncBase, saveSyncBase } from '../utils/syncState'
import { endHistoricProjects } from '../utils/projectStatus'
import { enableProjectAutoCreation, ensureProjectsFromGranted, normalizeStoredServices } from '../utils/serviceProjects'

const API_BASE = import.meta.env.VITE_API_URL || 'https://alamosinnovacionia.onrender.com'
/** Cada cuánto se mira si hay cambios de otro navegador (y se sube lo pendiente) */
const SYNC_INTERVAL_MS = 20000

// Fecha de la última sincronización tal como quedó en la sesión anterior: se lee al cargar,
// antes de que ninguna pantalla guarde nada (al guardar se actualiza y ya no serviría).
const INITIAL_LOCAL_STAMP = (() => {
  try {
    return localStorage.getItem(APP_DATA_UPDATED_AT_KEY)
  } catch {
    return null
  }
})()

/**
 * Mantiene la copia local del CRM sincronizada con el servidor (ver utils/syncEngine):
 * sube solo lo que cambia, sin pisar lo que haya hecho otro navegador, y trae sus cambios.
 */
const AppDataSync = () => {
  const { isAuthenticated } = useAuth()

  useEffect(() => {
    if (!isAuthenticated) return
    const token = localStorage.getItem('authToken')
    if (!token) return

    // Ajustes automáticos de los datos, solo cuando ya se ha fusionado con el servidor:
    // concesiones antiguas → cerradas; estados de servicios como los de propuestas;
    // proyectos para lo concedido que aún no lo tenga.
    const tidy = () => {
      try {
        enableProjectAutoCreation()
        const ended = endHistoricProjects()
        if (ended > 0) console.log(`[Sync] ${ended} proyectos históricos marcados como cerrados (Ended)`)
        normalizeStoredServices()
        const created = ensureProjectsFromGranted()
        if (created > 0) console.log(`[Sync] ${created} proyectos creados a partir de concesiones`)
      } catch (err) {
        console.warn('[Sync] ajustes de datos fallidos:', err)
      }
    }

    const engine = createSyncEngine({
      apiBase: API_BASE,
      token,
      storage: localStorage,
      keys: APP_DATA_KEYS,
      fetch: (input, init) => window.fetch(input, init),
      loadBase: loadSyncBase,
      saveBase: saveSyncBase,
      updatedAtKey: APP_DATA_UPDATED_AT_KEY,
      initialLocalStamp: INITIAL_LOCAL_STAMP,
      onRemoteChanges: (keys, source) => {
        window.dispatchEvent(new CustomEvent(APP_DATA_SYNC_APPLIED_EVENT, { detail: { keys, source } }))
      },
      onReady: () => setTimeout(tidy, 0),
      onStorageFull: (keys) => {
        window.dispatchEvent(new CustomEvent(APP_DATA_STORAGE_FULL_EVENT, { detail: { keys } }))
      },
      log: (...args) => console.log(...args),
    })

    void engine.run('init')

    let debounce: ReturnType<typeof setTimeout> | null = null
    const onLocalChange = () => {
      if (debounce) clearTimeout(debounce)
      debounce = setTimeout(() => void engine.run('change'), 400)
    }
    const onVisibility = () => {
      if (document.visibilityState === 'visible') void engine.run('focus')
      else engine.flush()
    }
    const onPageHide = () => engine.flush()
    const onOnline = () => void engine.run('poll')
    const onBeforeRefresh = () => engine.reconcile()
    const onRefreshed = () => engine.viewsRefreshed()
    // Otra pestaña del CRM en este mismo navegador ha guardado algo
    const onStorage = (e: StorageEvent) => {
      if (e.storageArea !== localStorage) return
      engine.externalChange(e.key, e.oldValue, e.newValue)
    }

    window.addEventListener(APP_DATA_CHANGED_EVENT, onLocalChange)
    window.addEventListener(APP_DATA_BEFORE_VIEWS_REFRESH_EVENT, onBeforeRefresh)
    window.addEventListener(APP_DATA_VIEWS_REFRESHED_EVENT, onRefreshed)
    window.addEventListener('storage', onStorage)
    document.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', onPageHide)
    window.addEventListener('online', onOnline)

    // Cada 20 s: con la pestaña visible, sube lo pendiente y trae lo de otros navegadores;
    // en segundo plano, solo sube.
    const interval = window.setInterval(() => {
      void engine.run(document.visibilityState === 'visible' ? 'poll' : 'change')
    }, SYNC_INTERVAL_MS)

    return () => {
      engine.flush()
      engine.dispose()
      window.clearInterval(interval)
      if (debounce) clearTimeout(debounce)
      window.removeEventListener(APP_DATA_CHANGED_EVENT, onLocalChange)
      window.removeEventListener(APP_DATA_BEFORE_VIEWS_REFRESH_EVENT, onBeforeRefresh)
      window.removeEventListener(APP_DATA_VIEWS_REFRESHED_EVENT, onRefreshed)
      window.removeEventListener('storage', onStorage)
      document.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', onPageHide)
      window.removeEventListener('online', onOnline)
    }
  }, [isAuthenticated])

  return null
}

export default AppDataSync
