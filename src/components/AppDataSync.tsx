import { useEffect, useRef } from 'react'
import { useAuth } from '../contexts/AuthContext'
import {
  APP_DATA_UPDATED_AT_KEY,
  APP_DATA_CHANGED_EVENT,
  APP_DATA_SYNC_APPLIED_EVENT,
  getLocalSnapshot,
  mergeSnapshot,
  countSnapshotEntities,
} from '../utils/appData'
import { endHistoricProjects } from '../utils/projectStatus'

type AppDataResponse = {
  data: Record<string, string> | null
  updatedAt: string | null
}

type AppDataPutResponse = {
  ok?: boolean
  updatedAt?: string
}

const API_BASE = import.meta.env.VITE_API_URL || 'https://alamosinnovacionia.onrender.com'
const SYNC_INTERVAL_MS = 15000

const AppDataSync = () => {
  const { isAuthenticated } = useAuth()
  const snapshotRef = useRef<string>('')
  const syncingRef = useRef(false)

  useEffect(() => {
    if (!isAuthenticated) return

    const token = localStorage.getItem('authToken')
    if (!token) return

    const pushSnapshot = async (snapshot: Record<string, string>): Promise<boolean> => {
      if (syncingRef.current) {
        console.log('[Sync] push skipped — already syncing')
        return false
      }
      syncingRef.current = true
      try {
        const res = await fetch(`${API_BASE}/app-data`, {
          method: 'PUT',
          headers: {
            'Content-Type': 'application/json',
            Authorization: `Bearer ${token}`
          },
          body: JSON.stringify({ data: snapshot })
        })
        if (res.ok) {
          const bytes = Object.values(snapshot).join('').length
          console.log(`[Sync] ✓ pushed snapshot (${Object.keys(snapshot).length} keys, ${(bytes / 1024).toFixed(1)} KB)`)
          try {
            const body = (await res.json()) as AppDataPutResponse
            if (body.updatedAt) {
              localStorage.setItem(APP_DATA_UPDATED_AT_KEY, body.updatedAt)
            }
          } catch { /* ignore */ }
          snapshotRef.current = JSON.stringify(snapshot)
          return true
        }
        console.error(`[Sync] ✗ push failed: HTTP ${res.status}`)
        return false
      } catch (error) {
        console.error('[Sync] ✗ push exception:', error)
        return false
      } finally {
        syncingRef.current = false
      }
    }

    const initialize = async () => {
      try {
        // 1) Snapshot del localUpdatedAt AL INICIO del fetch.
        //    Si después de la respuesta este valor ha cambiado, significa que
        //    el usuario creó/editó algo durante el fetch — NO podemos
        //    aplicar el snapshot del server porque pisaría esos cambios.
        const localUpdatedAtBeforeFetch = localStorage.getItem(APP_DATA_UPDATED_AT_KEY)

        console.log('[Sync] initialize: fetching server snapshot…')
        const response = await fetch(`${API_BASE}/app-data`, {
          headers: { Authorization: `Bearer ${token}` }
        })
        if (!response.ok) {
          console.error(`[Sync] initialize fetch failed: HTTP ${response.status}`)
          return
        }
        const payload = (await response.json()) as AppDataResponse
        const serverData = payload?.data
        const serverUpdatedAt = payload?.updatedAt ? Date.parse(payload.updatedAt) : 0

        // 2) RE-LEER localStorage TRAS la fetch.
        //    Durante los 1-2s del network, el usuario puede haber creado
        //    un cliente, editado algo, etc. Esos cambios actualizaron
        //    appDataUpdatedAt y los datos locales.
        const localSnapshot = getLocalSnapshot()
        const hasLocal = Object.keys(localSnapshot).length > 0
        const localUpdatedAtRaw = localStorage.getItem(APP_DATA_UPDATED_AT_KEY)
        const localUpdatedAt = localUpdatedAtRaw ? Date.parse(localUpdatedAtRaw) : 0

        // 3) DETECTAR RACE: ¿cambió localUpdatedAt durante el fetch?
        const localChangedDuringFetch =
          localUpdatedAtRaw !== localUpdatedAtBeforeFetch

        const serverCustomersN = serverData
          ? countSnapshotEntities(serverData.customers)
          : 0
        const localCustomersN = countSnapshotEntities(localSnapshot.customers)
        console.log('[Sync] initialize:', {
          hasLocal,
          localUpdatedAt: localUpdatedAtRaw,
          serverUpdatedAt: payload?.updatedAt,
          localCustomers: localCustomersN,
          serverCustomers: serverCustomersN,
          localChangedDuringFetch,
        })

        if (!serverData) {
          if (hasLocal) {
            console.log('[Sync] server vacío, pusheando local')
            await pushSnapshot(localSnapshot)
            const now = new Date().toISOString()
            localStorage.setItem(APP_DATA_UPDATED_AT_KEY, now)
            snapshotRef.current = JSON.stringify(localSnapshot)
          }
          return
        }

        // 4) CRÍTICO: si local cambió durante el fetch, NUNCA aplicar
        //    el snapshot del server — pisaría los cambios. Push local.
        if (localChangedDuringFetch) {
          console.warn('[Sync] RACE detectada: localStorage cambió durante el fetch — preservando local y pusheando')
          await pushSnapshot(localSnapshot)
          snapshotRef.current = JSON.stringify(localSnapshot)
          return
        }

        // Otro dispositivo / navegador nuevo: local vacío pero server tiene CRM
        const bootstrapFromServer =
          serverCustomersN > 0 &&
          localCustomersN === 0 &&
          !localChangedDuringFetch

        // Sin appDataUpdatedAt nunca hubo sync fiable en ESTE browser
        const neverSyncedHere = !localUpdatedAtRaw && serverCustomersN > 0 && !localChangedDuringFetch

        const serverIsNewer =
          !!localUpdatedAtRaw &&
          serverUpdatedAt > 0 &&
          localUpdatedAt < serverUpdatedAt &&
          !localChangedDuringFetch

        const shouldApplyServer =
          bootstrapFromServer ||
          neverSyncedHere ||
          serverIsNewer ||
          (!hasLocal && !!serverData)

        if (shouldApplyServer) {
          const reason = bootstrapFromServer
            ? 'bootstrap (local sin clientes, server sí)'
            : neverSyncedHere
              ? 'primer sync en este navegador'
              : serverIsNewer
                ? 'server más reciente'
                : 'sin datos locales'
          console.warn('[Sync] mergeSnapshot del server:', reason, {
            localUpdatedAt,
            serverUpdatedAt,
            localCustomersN,
            serverCustomersN,
          })
          mergeSnapshot(serverData)
          if (payload.updatedAt) {
            localStorage.setItem(APP_DATA_UPDATED_AT_KEY, payload.updatedAt)
          }
          snapshotRef.current = JSON.stringify(getLocalSnapshot())
          window.dispatchEvent(new Event(APP_DATA_SYNC_APPLIED_EVENT))
          return
        }

        console.log('[Sync] local gana, pusheando local al server')
        await pushSnapshot(localSnapshot)
        const now = new Date().toISOString()
        localStorage.setItem(APP_DATA_UPDATED_AT_KEY, now)
        snapshotRef.current = JSON.stringify(localSnapshot)
      } catch (error) {
        console.error('[Sync] initialize exception:', error)
      } finally {
        // Proyectos creados a partir de concesiones antiguas (importadas) → cerrados.
        // Una sola vez por proyecto; los cambios se sincronizan como cualquier otro.
        try {
          const ended = endHistoricProjects()
          if (ended > 0) console.log(`[Sync] ${ended} proyectos históricos marcados como cerrados (Ended)`)
        } catch (err) {
          console.warn('[Sync] endHistoricProjects failed:', err)
        }
      }
    }

    initialize()

    // Push inmediato tras persistAppData (debounced) — no esperar 15s
    let pushDebounceTimer: ReturnType<typeof setTimeout> | null = null
    const onAppDataChanged = () => {
      if (pushDebounceTimer) clearTimeout(pushDebounceTimer)
      pushDebounceTimer = setTimeout(async () => {
        const snapshot = getLocalSnapshot()
        const snapshotString = JSON.stringify(snapshot)
        if (snapshotString !== snapshotRef.current) {
          console.log('[Sync] push inmediato tras cambio local')
          await pushSnapshot(snapshot)
        }
      }, 400)
    }
    window.addEventListener(APP_DATA_CHANGED_EVENT, onAppDataChanged)

    // Push al cerrar pestaña / cambiar de app (móvil) para no perder datos en el server
    const flushToServer = () => {
      const snapshot = getLocalSnapshot()
      const snapshotString = JSON.stringify(snapshot)
      if (snapshotString === snapshotRef.current) return
      const body = JSON.stringify({ data: snapshot })
      fetch(`${API_BASE}/app-data`, {
        method: 'PUT',
        headers: {
          'Content-Type': 'application/json',
          Authorization: `Bearer ${token}`,
        },
        body,
        // Los navegadores rechazan «keepalive» con cuerpos de más de 64 KB (y la copia del CRM
        // pesa más de 1 MB): sin él, al pasar a segundo plano la petición sí se envía.
        keepalive: body.length < 60000,
      }).catch(() => { /* best effort */ })
    }
    const onVisibility = () => {
      if (document.visibilityState === 'hidden') flushToServer()
    }
    window.addEventListener('visibilitychange', onVisibility)
    window.addEventListener('pagehide', flushToServer)

    const interval = window.setInterval(async () => {
      const snapshot = getLocalSnapshot()
      const snapshotString = JSON.stringify(snapshot)
      if (snapshotString !== snapshotRef.current) {
        snapshotRef.current = snapshotString
        const now = new Date().toISOString()
        localStorage.setItem(APP_DATA_UPDATED_AT_KEY, now)
        await pushSnapshot(snapshot)
      }
    }, SYNC_INTERVAL_MS)

    return () => {
      window.clearInterval(interval)
      window.removeEventListener(APP_DATA_CHANGED_EVENT, onAppDataChanged)
      window.removeEventListener('visibilitychange', onVisibility)
      window.removeEventListener('pagehide', flushToServer)
      if (pushDebounceTimer) clearTimeout(pushDebounceTimer)
    }
  }, [isAuthenticated])

  return null
}

export default AppDataSync
