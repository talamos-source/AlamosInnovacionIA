/* ============================================================
   Sincronización de la copia del CRM con el servidor (dic. 2026)
   ------------------------------------------------------------
   Antes: cada navegador subía su copia ENTERA y pisaba la del
   servidor, y solo descargaba la del servidor al abrir el CRM.
   Con dos navegadores abiertos (o uno antiguo) se pisaban los
   cambios y hasta desaparecían apartados enteros.

   Ahora:
   · Se suben solo los apartados que han cambiado, indicando la
     versión del servidor de la que se partía. Si el servidor ha
     cambiado entretanto, responde «conflicto»: se descarga, se
     fusiona (utils/syncMerge) y se vuelve a subir.
   · Cada 20 s (y al volver a la pestaña) se mira si hay una
     versión nueva en el servidor y, si la hay, se fusiona.
   · «Guards»: si una pantalla que aún tiene los datos anteriores
     escribe encima de lo recién fusionado, se rehace su cambio
     sobre la versión nueva. También sirven cuando este navegador
     no tiene sitio para guardar un apartado: el valor bueno se
     queda en memoria y es el que se sube (nunca la copia vieja).
   ============================================================ */

import { mergeSnapshots, mergeValue3, type MergeOptions, type Snapshot } from './syncMerge'
import type { SyncBase } from './syncState'

export type RemoteChangeSource = 'init' | 'server' | 'tab'

export type SyncDeps = {
  apiBase: string
  token: string
  storage: Pick<Storage, 'getItem' | 'setItem'>
  keys: readonly string[]
  fetch: typeof fetch
  loadBase: () => Promise<SyncBase | null>
  saveBase: (base: SyncBase) => Promise<void>
  /** Se han fusionado cambios de fuera (servidor u otra pestaña): las pantallas deben recargarse */
  onRemoteChanges: (keys: string[], source: RemoteChangeSource) => void
  /** Primera sincronización completa de la sesión (ya se pueden hacer ajustes automáticos) */
  onReady?: () => void
  /** Este navegador no tiene sitio para guardar algún apartado */
  onStorageFull?: (keys: string[]) => void
  /** Clave de localStorage con la fecha de la última sincronización */
  updatedAtKey?: string
  /** Valor de esa fecha ANTES de que ninguna pantalla escribiera en esta sesión */
  initialLocalStamp?: string | null
  now?: () => number
  log?: (...args: unknown[]) => void
}

export type SyncReason = 'init' | 'change' | 'poll' | 'focus'

type SendResult =
  | { status: 'ok'; version: string | null }
  | { status: 'conflict' }
  | { status: 'unsupported' }
  | { status: 'error' }

type Guard = {
  /** Lo que tienen (o pueden tener) las pantallas: la versión anterior a la primera fusión */
  before: string | undefined
  /** El valor bueno actual de este apartado */
  after: string
  /** No cabía en localStorage: el valor bueno solo está en memoria */
  unwritten: boolean
  /** Qué hay en localStorage si no cabía (para detectar escrituras nuevas de las pantallas) */
  stored?: string | undefined
  mergedAt: number
}

const EMPTY_BASE: SyncBase = { version: null, data: {} }

export const createSyncEngine = (deps: SyncDeps) => {
  const log = deps.log || (() => {})
  const now = deps.now || (() => Date.now())
  let base: SyncBase | null = null
  let busy = false
  let queued: SyncReason | null = null
  let ready = false
  let disposed = false
  /** false si el servidor aún no tiene la sincronización por apartados (se reintenta al minuto) */
  let supported = true
  let unsupportedSince = 0
  let storageFullNotified = false
  const guards = new Map<string, Guard>()

  const getStored = (key: string): string | undefined => {
    const v = deps.storage.getItem(key)
    return v === null ? undefined : v
  }

  const write = (key: string, value: string): boolean => {
    try {
      deps.storage.setItem(key, value)
      return true
    } catch (err) {
      log('[Sync] no cabe en este navegador:', key, err)
      return false
    }
  }

  const api = (path: string, init: RequestInit = {}) =>
    deps.fetch(`${deps.apiBase}${path}`, {
      ...init,
      cache: 'no-store',
      headers: { Authorization: `Bearer ${deps.token}`, ...(init.headers || {}) },
    })

  // Mientras se despliega el servidor nuevo, las rutas aún no existen: se espera y se reintenta.
  // Se descarta la base: al reconectar se hace la unión (nada de lo que falte se tomará por borrado).
  const markUnsupported = () => {
    if (supported) log('[Sync] el servidor aún no tiene la sincronización nueva: se reintentará')
    supported = false
    unsupportedSince = now()
    base = null
    void deps.saveBase(EMPTY_BASE)
  }

  const fetchServer = async (): Promise<{ data: Snapshot | null; version: string | null }> => {
    const res = await api('/app-data')
    if (!res.ok) throw new Error(`GET /app-data → HTTP ${res.status}`)
    const body = (await res.json()) as { data?: unknown; updatedAt?: unknown }
    const data = body?.data && typeof body.data === 'object' ? (body.data as Snapshot) : null
    return { data, version: typeof body?.updatedAt === 'string' ? body.updatedAt : null }
  }

  /** undefined = no se sabe (error o servidor sin este servicio) */
  const fetchVersion = async (): Promise<string | null | undefined> => {
    const res = await api('/app-data/version')
    if (res.status === 404) {
      markUnsupported()
      return undefined
    }
    if (!res.ok) return undefined
    const body = (await res.json()) as { updatedAt?: unknown }
    return typeof body?.updatedAt === 'string' ? body.updatedAt : null
  }

  const send = async (changes: Snapshot, baseVersion: string | null, keepalive = false): Promise<SendResult> => {
    const body = JSON.stringify({ base: baseVersion, data: changes })
    const res = await api('/app-data', {
      method: 'PATCH',
      headers: { 'Content-Type': 'application/json' },
      body,
      // Los navegadores rechazan keepalive con cuerpos de más de 64 KB
      keepalive: keepalive && body.length < 60000,
    })
    if (res.status === 404) {
      markUnsupported()
      return { status: 'unsupported' }
    }
    if (res.status === 409) return { status: 'conflict' }
    if (!res.ok) return { status: 'error' }
    const out = (await res.json()) as { updatedAt?: unknown }
    return { status: 'ok', version: typeof out?.updatedAt === 'string' ? out.updatedAt : null }
  }

  /** Base guardada en el navegador: de los apartados que no caben, lo que hay de verdad en localStorage. */
  const persistBase = () => {
    if (!base) return
    const data: Snapshot = { ...base.data }
    for (const [key, g] of guards) {
      if (!g.unwritten) continue
      const stored = getStored(key)
      if (stored === undefined) delete data[key]
      else data[key] = stored
    }
    void deps.saveBase({ version: base.version, data })
  }

  const setBase = (next: SyncBase) => {
    base = next
    persistBase()
  }

  const noteStorageFull = (keys: string[]) => {
    if (!keys.length || storageFullNotified) return
    storageFullNotified = true
    deps.onStorageFull?.(keys)
  }

  /**
   * Corrige lo que hayan escrito las pantallas con datos anteriores a una fusión: se rehace su
   * cambio sobre la versión buena. Se mantienen hasta que las pantallas se recargan.
   */
  const reconcileStaleWrites = () => {
    const full: string[] = []
    for (const [key, g] of guards) {
      const current = getStored(key)
      if (g.unwritten) {
        if (current === g.stored) continue // las pantallas no han escrito nada nuevo
        const fixed = mergeValue3(g.stored, current, g.after) ?? g.after
        if (write(key, fixed)) {
          g.unwritten = false
          g.stored = undefined
        } else {
          g.stored = current
          full.push(key)
        }
        g.after = fixed
        continue
      }
      if (current === undefined || current === g.after) continue
      const fixed = mergeValue3(g.before, current, g.after) ?? current
      if (fixed !== current && !write(key, fixed)) {
        g.unwritten = true
        g.stored = current
        full.push(key)
      }
      g.after = fixed
    }
    noteStorageFull(full)
  }

  /** La copia local efectiva: lo de localStorage, salvo los apartados que no caben (en memoria). */
  const effectiveLocal = (): Snapshot => {
    reconcileStaleWrites()
    const out: Snapshot = {}
    for (const key of deps.keys) {
      const g = guards.get(key)
      if (g && g.unwritten) {
        out[key] = g.after
        continue
      }
      const v = getStored(key)
      if (v !== undefined) out[key] = v
    }
    return out
  }

  /** Escribe en local lo fusionado y avisa a las pantallas. */
  const applyMerged = (merged: Snapshot, local: Snapshot, source: RemoteChangeSource): string[] => {
    const changed: string[] = []
    const full: string[] = []
    for (const key of deps.keys) {
      const value = merged[key]
      if (value === undefined || local[key] === value) continue
      const previous = guards.get(key)
      const stored = getStored(key)
      const ok = write(key, value)
      if (!ok) full.push(key)
      guards.set(key, {
        before: previous ? previous.before : stored,
        after: value,
        unwritten: !ok,
        stored: ok ? undefined : stored,
        mergedAt: now(),
      })
      changed.push(key)
    }
    noteStorageFull(full)
    if (changed.length) {
      log('[Sync] cambios de fuera fusionados en', changed.join(', '))
      deps.onRemoteChanges(changed, source)
    }
    return changed
  }

  const pullAndMerge = async (source: RemoteChangeSource, opts: MergeOptions = {}, mergeBase: Snapshot | null = base ? base.data : null) => {
    const server = await fetchServer()
    const local = effectiveLocal()
    const merged = mergeSnapshots(mergeBase, local, server.data || {}, opts, deps.keys)
    applyMerged(merged, local, source)
    setBase({ version: server.version, data: server.data || {} })
  }

  const localChanges = (): Snapshot => {
    const out: Snapshot = {}
    for (const [key, value] of Object.entries(effectiveLocal())) {
      if (!base || base.data[key] !== value) out[key] = value
    }
    return out
  }

  const markSynced = (version: string | null, changes: Snapshot) => {
    setBase({ version, data: { ...(base ? base.data : {}), ...changes } })
    if (deps.updatedAtKey && version) {
      try { deps.storage.setItem(deps.updatedAtKey, version) } catch { /* sin espacio: no importa */ }
    }
  }

  const pushOnce = async (): Promise<'none' | 'ok' | 'conflict' | 'error'> => {
    const changes = localChanges()
    const keys = Object.keys(changes)
    if (!keys.length) return 'none'
    if (!supported || !base) return 'error'
    const res = await send(changes, base.version)
    if (res.status === 'ok') {
      markSynced(res.version, changes)
      log(`[Sync] ✓ subido: ${keys.join(', ')}`)
      return 'ok'
    }
    if (res.status === 'conflict') {
      log('[Sync] el servidor tiene cambios de otro navegador: se fusionan antes de subir')
      return 'conflict'
    }
    return 'error'
  }

  /** Primera sincronización de la sesión: fusiona la copia local con la del servidor. */
  const initialize = async () => {
    const stored = await deps.loadBase()
    if (stored && Object.keys(stored.data).length > 0) {
      await pullAndMerge('init', {}, stored.data)
      return
    }
    const server = await fetchServer()
    const serverData = server.data || {}
    const local = effectiveLocal()
    const stamp = deps.initialLocalStamp ?? null
    let merged: Snapshot
    if (stamp && server.version && Date.parse(stamp) === Date.parse(server.version)) {
      // Lo último que se sincronizó desde aquí es lo que hay en el servidor: es la base común
      merged = mergeSnapshots(serverData, local, serverData, {}, deps.keys)
    } else {
      // Sin base (primera vez con esta versión del CRM): unión sin perder nada.
      // En un choque sin fechas gana la copia sincronizada más recientemente.
      const localTs = (stamp && Date.parse(stamp)) || 0
      const serverTs = (server.version && Date.parse(server.version)) || 0
      merged = mergeSnapshots(null, local, serverData, { preferServer: serverTs > localTs }, deps.keys)
    }
    applyMerged(merged, local, 'init')
    setBase({ version: server.version, data: serverData })
  }

  const run = async (reason: SyncReason): Promise<void> => {
    if (disposed) return
    if (busy) {
      if (queued !== 'poll' && queued !== 'focus') queued = reason
      return
    }
    busy = true
    let current: SyncReason = reason
    if (!supported && now() - unsupportedSince > 60000) supported = true
    try {
      if (!base) {
        if (!supported) return
        await initialize()
        if (!ready && base) {
          ready = true
          deps.onReady?.()
        }
      }
      for (let attempt = 0; attempt < 4 && !disposed; attempt++) {
        const pushed = await pushOnce()
        if (pushed === 'conflict') {
          await pullAndMerge('server')
          continue
        }
        if (pushed !== 'none') break
        if (current === 'change' || !supported) break
        const version = await fetchVersion()
        if (version === undefined || !base || version === base.version) break
        await pullAndMerge('server')
        current = 'change' // tras fusionar, solo falta subir lo propio
      }
    } catch (err) {
      log('[Sync] error:', err)
    } finally {
      busy = false
      if (queued && !disposed) {
        const next = queued
        queued = null
        void run(next)
      }
    }
  }

  /** Al ocultar o cerrar la pestaña: sube lo pendiente sin esperar (si cabe, con keepalive). */
  const flush = () => {
    if (disposed) return
    if (busy) {
      queued = 'change'
      return
    }
    if (!base || !supported) return
    const changes = localChanges()
    if (!Object.keys(changes).length) return
    const sentFrom = base
    busy = true
    send(changes, sentFrom.version, true)
      .then((res) => {
        if (res.status === 'ok' && base === sentFrom) markSynced(res.version, changes)
      })
      .catch(() => { /* se reintenta en la siguiente sincronización */ })
      .finally(() => {
        busy = false
        if (queued && !disposed) {
          const next = queued
          queued = null
          void run(next)
        }
      })
  }

  /** Otra pestaña de este navegador ha cambiado un apartado (evento «storage»). */
  const externalChange = (key: string | null, oldValue: string | null, newValue: string | null) => {
    if (disposed || key === null || newValue === null || !deps.keys.includes(key)) return
    const previous = guards.get(key)
    if (previous && previous.unwritten) return // aquí manda el valor en memoria
    guards.set(key, {
      before: previous ? previous.before : oldValue ?? undefined,
      after: newValue,
      unwritten: false,
      mergedAt: now(),
    })
    deps.onRemoteChanges([key], 'tab')
  }

  return {
    run,
    flush,
    externalChange,
    /** Justo antes de recargar las pantallas: corrige lo que hayan escrito con datos anteriores */
    reconcile: () => reconcileStaleWrites(),
    /** Las pantallas se han recargado con los datos actuales: ya no hay escrituras antiguas que corregir
        (salvo los apartados que no caben, cuyo valor bueno sigue en memoria) */
    viewsRefreshed: () => {
      reconcileStaleWrites()
      for (const [key, g] of guards) if (!g.unwritten) guards.delete(key)
    },
    isReady: () => ready,
    dispose: () => {
      disposed = true
    },
    /** Para pruebas */
    _state: () => ({ base, guards, supported, busy, ready }),
  }
}

export type SyncEngine = ReturnType<typeof createSyncEngine>
