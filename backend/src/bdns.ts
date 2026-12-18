/* ============================================================
   Discovery · lectura de la BDNS (Base de Datos Nacional de Subvenciones)
   ------------------------------------------------------------
   1) Búsqueda: lo más reciente + búsquedas por título (innovación,
      investigación, I+D, innovador). Entran las del Estado (todos los
      ministerios) y las autonómicas; las locales no.
   2) Se puntúa cada una por su título y se piden las fichas de las
      prometedoras, pocas a la vez y con un tope por sincronización.
   3) Fuera las de concesión directa sin convocatoria y las cerradas.

   Memoria («bdns-seen» en AppData): las fichas leídas y descartadas
   (concesión directa, cerradas o inexistentes) no se vuelven a pedir.
   Antes cada sync pedía las mismas ~220 fichas —casi todas
   descartables— y el resto de la cola no llegaba a leerse nunca
   (dic. 2026: 0-4 convocatorias nuevas por sync de ~1.100 pendientes).

   También: leer una sola convocatoria por su código o su enlace
   («Add by link» con un enlace o un código BDNS).
   ============================================================ */

import type { CallFromUrl } from './callFromUrl.js'

const BDNS_SEARCH_BASE = 'https://www.pap.hacienda.gob.es/bdnstrans/api/convocatorias/busqueda'
const BDNS_DETAIL_BASE = 'https://www.pap.hacienda.gob.es/bdnstrans/api/convocatorias'
// BDNS corta cuando recibe demasiadas peticiones seguidas: pidiendo fichas de 30 en 30
// solo respondió 288 de 2.901 (nov. 2026) y se perdían convocatorias como
// INNTERCONECTA-STEP. Ahora se puntúa con lo que ya trae la búsqueda, se piden primero
// las fichas más prometedoras, pocas a la vez y con un tope por sincronización, y no se
// vuelven a pedir las que Discovery ya tiene ni las ya descartadas.
const BDNS_DETAIL_CONCURRENCY = 6
const BDNS_DETAIL_TIMEOUT_MS = 8000
const BDNS_DETAIL_BUDGET = 220 // fichas por sincronización
const BDNS_DETAIL_TIME_BUDGET_MS = 50000 // el sync completo debe quedar muy por debajo de 100 s
// 30 páginas × 200 = 6.000 registros (unas 3-4 semanas de BDNS). Lo que entra se conserva
// en Discovery mientras siga abierto, así que basta con no perder lo recién registrado.
const MAX_SEARCH_PAGES = 30
const DAY_MS = 86_400_000

const sleepMs = (ms: number) => new Promise<void>(resolve => setTimeout(resolve, ms))

/** Minúsculas y sin tildes, para comparar textos de BDNS con o sin acentos. */
export const foldAccents = (s: string) => s.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toLowerCase()

export interface BDNSSearchItem {
  numeroConvocatoria: string | number
  nivel1?: string
  nivel2?: string
  nivel3?: string
  descripcion?: string
  fechaRecepcion?: string
}

export interface BDNSSyncStats {
  scanned: number
  organoMatched: number
  known: number
  /** Ya leídas antes y descartadas (concesión directa, cerradas…): no se vuelven a pedir */
  seen: number
  directByTitle: number
  zeroScore: number
  candidates: number
  requested: number
  fetched: number
  failed: number
  pending: number
  stoppedEarly: boolean
  statuses: Record<string, number>
  returned: number
  /** Descartadas en esta sync que quedan apuntadas */
  remembered: number
}

/* ----------------------------------------------------------
   Memoria de fichas descartadas
   ---------------------------------------------------------- */

export type SeenReason = 'direct' | 'closed' | 'gone'
export type SeenEntry = { r: SeenReason; at: string }
export type SeenMap = Record<string, SeenEntry>
export type SeenStore = { load: () => Promise<SeenMap>; save: (map: SeenMap) => Promise<void> }

/** Una ficha que BDNS dio por inexistente se vuelve a probar al cabo de un mes. */
const SEEN_GONE_RETRY_DAYS = 30
/** Lo apuntado hace más de 400 días se olvida (si vuelve a salir, se lee una vez más). */
const SEEN_KEEP_DAYS = 400
export const SEEN_MAX = 20000

export const dayKey = (ms: number) => new Date(ms).toISOString().slice(0, 10)

/** ¿Se salta esta ficha? Las de concesión directa y las cerradas, siempre. */
export function skipSeen(entry: SeenEntry | undefined, now = Date.now()): boolean {
  if (!entry) return false
  if (entry.r !== 'gone') return true
  const t = Date.parse(entry.at)
  return Number.isFinite(t) && now - t < SEEN_GONE_RETRY_DAYS * DAY_MS
}

/** Quita lo muy antiguo y, si hay demasiadas, se queda con las más recientes. */
export function pruneSeen(map: SeenMap, now = Date.now(), max = SEEN_MAX): SeenMap {
  const minAt = dayKey(now - SEEN_KEEP_DAYS * DAY_MS)
  const entries = Object.entries(map).filter(([, e]) => e && typeof e.at === 'string' && e.at >= minAt)
  if (entries.length > max) {
    entries.sort(([ka, a], [kb, b]) => b.at.localeCompare(a.at) || Number(kb) - Number(ka))
    entries.length = max
  }
  return Object.fromEntries(entries)
}

/** Lo guardado en AppData → memoria (descarta lo que no tenga la forma esperada). */
export function parseSeen(data: unknown): SeenMap {
  const items = data && typeof data === 'object' ? (data as { items?: unknown }).items : null
  if (!items || typeof items !== 'object') return {}
  const out: SeenMap = {}
  for (const [k, v] of Object.entries(items as Record<string, unknown>)) {
    if (!/^\d{1,9}$/.test(k) || !v || typeof v !== 'object') continue
    const { r, at } = v as { r?: unknown; at?: unknown }
    if ((r === 'direct' || r === 'closed' || r === 'gone') && typeof at === 'string' && /^\d{4}-\d{2}-\d{2}$/.test(at)) {
      out[k] = { r, at }
    }
  }
  return out
}

/* ----------------------------------------------------------
   Qué entra
   ---------------------------------------------------------- */

// nivel1 autonómico: BDNS usa varias formas
const AUTONOMIC_LEVEL_PATTERNS = [
  'AUTONOMICA', 'AUTONOMICO', 'AUTONÓMICA', 'AUTONÓMICO',
  'COMUNIDAD AUTONOMA', 'COMUNIDAD AUTÓNOMA',
  'CCAA', 'C.A.', 'AUTONOMIA',
]

/**
 * ¿Entra por su órgano? Autonómicas y del Estado (todos los ministerios: también convocan
 * I+D+i Vivienda, Transición Ecológica-IDAE, Agricultura, Sanidad, Defensa…); las locales
 * no. Antes solo entraban ocho ministerios y se perdía, p. ej., BDNS 948002 (Vivienda).
 * La relevancia la deciden después el título, la ficha y la cualificación con IA.
 */
export function isRelevantOrgano(nivel1?: string): boolean {
  const n1 = String(nivel1 || '').toUpperCase().trim()
  if (AUTONOMIC_LEVEL_PATTERNS.some(p => n1 === p || n1.startsWith(p))) return true
  return n1 === 'ESTADO'
}

/**
 * Por el título solo se descartan las que claramente no admiten solicitud: nominativas o
 * "concesión directa" sin convocatoria. Las de concesión directa CON convocatoria (p. ej.
 * GoToMarket Extremadura: se piden hasta agotar crédito) sí interesan.
 */
export function isDirectByTitle(title: string): boolean {
  const t = foldAccents(title)
  if (/nominativ/.test(t)) return true
  return /concesion\s+directa/.test(t) && !/convoca|convocatoria abierta|hasta agotar/.test(t)
}

/**
 * Por la ficha: fuera "Concesión directa - instrumental" (nominativas, beneficiario
 * predeterminado). "Concesión directa - canónica" sí tiene convocatoria y cualquiera que
 * cumpla requisitos puede pedirla (p. ej. GoToMarket).
 */
export function isDirectType(tipoConvocatoria: unknown): boolean {
  const tipo = foldAccents(String(tipoConvocatoria || ''))
  if (tipo.includes('instrumental')) return true
  return tipo.includes('concesion directa') && !tipo.includes('canonica')
}

/** ¿Terminó ya el plazo? (un día de gracia por la zona horaria). Sin fecha → no se sabe: sigue. */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function isClosedDetail(d: any, now = Date.now()): boolean {
  const closeStr = d?.fechaFinSolicitud
  if (!closeStr) return false
  const t = new Date(String(closeStr)).getTime()
  if (Number.isNaN(t)) return false
  return t < now - DAY_MS
}

/* ----------------------------------------------------------
   Fichas
   ---------------------------------------------------------- */

// eslint-disable-next-line @typescript-eslint/no-explicit-any
export async function fetchBDNSDetailOutcome(numConv: string | number): Promise<{ data: any | null; status: string }> {
  const url = `${BDNS_DETAIL_BASE}?vpd=GE&numConv=${encodeURIComponent(String(numConv))}`
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), BDNS_DETAIL_TIMEOUT_MS)
  try {
    const r = await fetch(url, {
      headers: { Accept: 'application/json', 'User-Agent': 'AlamosInnovacionCRM/1.0' },
      signal: controller.signal,
    })
    if (!r.ok) return { data: null, status: String(r.status) }
    return { data: await r.json(), status: 'ok' }
  } catch {
    return { data: null, status: controller.signal.aborted ? 'timeout' : 'network' }
  } finally {
    clearTimeout(timer)
  }
}

/**
 * Pide fichas de BDNS sin saturar: pocas a la vez, un reintento para las que fallan y,
 * si BDNS empieza a rechazar seguido, pausa y baja el ritmo; si sigue, para y deja el
 * resto para la próxima sincronización.
 */
async function fetchBDNSDetailsPolite(numConvs: string[]) {
  const startedAt = Date.now()
  const outOfTime = () => Date.now() - startedAt > BDNS_DETAIL_TIME_BUDGET_MS
  const queue = numConvs.slice()
  const retryQueue: string[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const details: Array<{ num: string; data: any }> = []
  const notFound: string[] = []
  const statuses: Record<string, number> = {}
  let failed = 0
  let consecutiveFailures = 0
  let slowedDown = false
  let stoppedEarly = false
  let pauseUntil = 0
  let lanes = BDNS_DETAIL_CONCURRENCY

  const work = async (lane: number, list: string[], isRetry: boolean) => {
    while (!stoppedEarly && lane < lanes && !outOfTime()) {
      const wait = pauseUntil - Date.now()
      if (wait > 0) await sleepMs(wait)
      const n = list.shift()
      if (n === undefined) return
      const out = await fetchBDNSDetailOutcome(n)
      statuses[out.status] = (statuses[out.status] || 0) + 1
      if (out.data) {
        details.push({ num: n, data: out.data })
        consecutiveFailures = 0
        continue
      }
      if (out.status === '404') {
        notFound.push(n)
        continue
      }
      consecutiveFailures++
      if (isRetry) failed++
      else retryQueue.push(n)
      if (consecutiveFailures >= 10) {
        consecutiveFailures = 0
        if (!slowedDown) {
          slowedDown = true
          lanes = 2
          pauseUntil = Date.now() + 8000
        } else {
          stoppedEarly = true
        }
      }
    }
  }

  await Promise.all(Array.from({ length: BDNS_DETAIL_CONCURRENCY }, (_, i) => work(i, queue, false)))
  if (!stoppedEarly && retryQueue.length > 0 && !outOfTime()) {
    await sleepMs(1500)
    const retryList = retryQueue.splice(0)
    await Promise.all(Array.from({ length: Math.min(lanes, 3) }, (_, i) => work(i, retryList, true)))
    failed += retryList.length
  } else {
    failed += retryQueue.length
  }
  return { details, notFound, statuses, failed, notAttempted: queue.length, stoppedEarly, elapsedMs: Date.now() - startedAt }
}

/* ----------------------------------------------------------
   Sincronización
   ---------------------------------------------------------- */

export type BdnsSyncDeps<T> = {
  /** Puntuación I+D+i (0-100) con lo que trae la búsqueda (título y órgano). */
  score: (item: { externalId: string; title: string; fundingBody: string; program: string }) => number
  /** Ficha → convocatoria de Discovery. */
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  normalize: (raw: any) => T | null
  /** Memoria de fichas descartadas (sin ella, cada sync vuelve a pedirlas). */
  seen?: SeenStore
  now?: () => number
  log?: (msg: string) => void
}

export async function fetchBDNSCalls<T>(knownIds: Set<string>, deps: BdnsSyncDeps<T>): Promise<{ calls: T[]; stats: BDNSSyncStats }> {
  const now = deps.now || Date.now
  const log = deps.log || ((msg: string) => console.log(msg))
  const stats: BDNSSyncStats = {
    scanned: 0, organoMatched: 0, known: 0, seen: 0, directByTitle: 0, zeroScore: 0, candidates: 0,
    requested: 0, fetched: 0, failed: 0, pending: 0, stoppedEarly: false, statuses: {}, returned: 0, remembered: 0,
  }
  let seen: SeenMap = {}
  if (deps.seen) {
    try {
      seen = await deps.seen.load()
    } catch (err) {
      log(`   ⚠️ BDNS memory unavailable: ${err instanceof Error ? err.message : err}`)
    }
  }

  // ESTRATEGIA: paginar la búsqueda SIN filtro de fecha (excluye las que aún no han abierto)
  // y filtrar por órgano. BDNS sin filtro de fecha devuelve por numeroConvocatoria DESC: las
  // primeras páginas son las más recientes.
  const allRelevantSearchItems = new Map<string, BDNSSearchItem>()

  // Una página de búsqueda, con un reintento si BDNS falla
  const fetchSearchPage = async (queryParams: string, page: number) => {
    const url = `${BDNS_SEARCH_BASE}?${queryParams}&pageSize=200&page=${page}`
    for (let attempt = 0; attempt < 2; attempt++) {
      try {
        const resp = await fetch(url, {
          headers: { Accept: 'application/json', 'User-Agent': 'AlamosInnovacionCRM/1.0' },
        })
        if (resp.ok) return await resp.json() as { content?: unknown[]; last?: boolean }
      } catch {
        /* se reintenta una vez */
      }
      if (attempt === 0) await sleepMs(1500)
    }
    return null
  }

  // Pagina una búsqueda con filtros opcionales
  const paginatedSearch = async (label: string, queryParams: string, maxPages: number) => {
    let scanned = 0, relevant = 0, failedPages = 0
    let stopPaging = false
    const SEARCH_BATCH = 4
    for (let start = 0; start < maxPages && !stopPaging; start += SEARCH_BATCH) {
      const pages = Array.from({ length: Math.min(SEARCH_BATCH, maxPages - start) }, (_, i) => start + i)
      const responses = await Promise.all(pages.map(async p => ({ page: p, data: await fetchSearchPage(queryParams, p) })))
      for (const r of responses) {
        if (!r.data) { failedPages++; continue }
        const pageItems = (r.data.content || []) as Array<Partial<BDNSSearchItem>>
        scanned += pageItems.length
        for (const it of pageItems) {
          if (it.numeroConvocatoria === undefined || it.numeroConvocatoria === null) continue
          if (!isRelevantOrgano(it.nivel1)) continue
          const key = String(it.numeroConvocatoria)
          if (!allRelevantSearchItems.has(key)) relevant++
          allRelevantSearchItems.set(key, {
            numeroConvocatoria: it.numeroConvocatoria,
            nivel1: it.nivel1,
            nivel2: it.nivel2,
            nivel3: it.nivel3,
            descripcion: it.descripcion,
            fechaRecepcion: it.fechaRecepcion,
          })
        }
        if (r.data.last || pageItems.length < 200) stopPaging = true
      }
    }
    stats.scanned += scanned
    log(`   ↳ [${label}] scanned ${scanned}, ${relevant} new relevant added${failedPages ? `, ${failedPages} pages failed` : ''}`)
  }

  log(`📡 BDNS search — pagination + text searches in parallel…`)
  // Estrategias en paralelo (≈42 páginas en total, para no saturar BDNS):
  //  1) Lo más reciente (capta lo que aún no ha abierto y lo recién registrado)
  //  2-5) Títulos con innovación / investigación / I+D / innovador: llegan más atrás en
  //       el tiempo a las convocatorias que de verdad interesan
  await Promise.all([
    paginatedSearch('recent', 'vpd=GE', MAX_SEARCH_PAGES),
    paginatedSearch('INNOVACIÓN', `vpd=GE&descripcion=${encodeURIComponent('INNOVACIÓN')}`, 4),
    paginatedSearch('INVESTIGACIÓN', `vpd=GE&descripcion=${encodeURIComponent('INVESTIGACIÓN')}`, 4),
    paginatedSearch('I+D', `vpd=GE&descripcion=${encodeURIComponent('I+D')}`, 2),
    paginatedSearch('INNOVADOR', `vpd=GE&descripcion=${encodeURIComponent('INNOVADOR')}`, 2),
  ])
  stats.organoMatched = allRelevantSearchItems.size
  log(`   ✓ BDNS search: ${allRelevantSearchItems.size} unique calls passed organo filter across all strategies`)

  if (allRelevantSearchItems.size === 0) return { calls: [], stats }

  // Puntuar con lo que trae la búsqueda (título + órgano) y pedir ficha solo a las que
  // tienen alguna señal de I+D+i, de más nueva a más antigua.
  const nowMs = now()
  const candidates: Array<{ id: string; tier: number; num: number }> = []
  for (const [key, it] of allRelevantSearchItems) {
    if (knownIds.has(key)) { stats.known++; continue }
    if (skipSeen(seen[key], nowMs)) { stats.seen++; continue }
    const title = String(it.descripcion || '').trim()
    if (title && isDirectByTitle(title)) { stats.directByTitle++; continue }
    // Si la búsqueda no trae título no se puede puntuar: se pide la ficha igualmente
    let score = 50
    if (title) {
      score = deps.score({
        externalId: key,
        title,
        fundingBody: it.nivel3 || it.nivel2 || it.nivel1 || '',
        program: [it.nivel3, it.nivel2, it.nivel1].filter(Boolean).join(' · '),
      })
    }
    if (score <= 0) { stats.zeroScore++; continue }
    candidates.push({ id: key, tier: score >= 70 ? 0 : score >= 50 ? 1 : 2, num: Number(key) || 0 })
  }
  // Primero lo más reciente: lo recién registrado entra en la siguiente sync aunque su título
  // apenas hable de I+D+i (p. ej. BDNS 948002). Como lo descartado queda apuntado, el resto de
  // la cola se lee en las siguientes; a igual fecha, primero lo más relevante.
  candidates.sort((a, b) => b.num - a.num || a.tier - b.tier)
  stats.candidates = candidates.length
  const toFetch = candidates.slice(0, BDNS_DETAIL_BUDGET)
  stats.requested = toFetch.length

  log(`   📡 Fetching ${toFetch.length}/${candidates.length} BDNS details (known ${stats.known}, already discarded ${stats.seen}, direct by title ${stats.directByTitle}, no R+D+i signal ${stats.zeroScore})…`)
  const pool = await fetchBDNSDetailsPolite(toFetch.map(c => c.id))
  stats.fetched = pool.details.length
  stats.failed = pool.failed
  stats.statuses = pool.statuses
  stats.stoppedEarly = pool.stoppedEarly
  stats.pending = (candidates.length - toFetch.length) + pool.notAttempted + pool.failed
  log(`   ✓ Retrieved ${pool.details.length}/${toFetch.length} details in ${(pool.elapsedMs / 1000).toFixed(1)}s · statuses ${JSON.stringify(pool.statuses)} · pending for next sync ${stats.pending}${pool.stoppedEarly ? ' · STOPPED: BDNS rejecting requests' : ''}`)

  // Fuera las de concesión directa sin convocatoria y las cerradas; quedan apuntadas
  const today = dayKey(nowMs)
  const fresh: SeenMap = {}
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const competitive: any[] = []
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const stillOpen: any[] = []
  for (const { num, data } of pool.details) {
    if (isDirectType(data?.tipoConvocatoria)) { fresh[num] = { r: 'direct', at: today }; continue }
    competitive.push(data)
    if (isClosedDetail(data, nowMs)) { fresh[num] = { r: 'closed', at: today }; continue }
    stillOpen.push(data)
  }
  for (const num of pool.notFound) fresh[num] = { r: 'gone', at: today }
  log(`   📦 BDNS after tipoConvocatoria filter (excluded Concesión directa): ${competitive.length} (was ${pool.details.length})`)
  log(`   📦 BDNS after deadline filter: ${stillOpen.length} (was ${competitive.length})`)

  stats.remembered = Object.keys(fresh).length
  if (deps.seen && stats.remembered > 0) {
    try {
      const merged = pruneSeen({ ...seen, ...fresh }, nowMs)
      await deps.seen.save(merged)
      log(`   🧠 BDNS memory: ${stats.remembered} discarded calls noted (${Object.keys(merged).length} in total)`)
    } catch (err) {
      log(`   ⚠️ BDNS memory not saved: ${err instanceof Error ? err.message : err}`)
    }
  }

  const calls = stillOpen.map(d => deps.normalize(d)).filter((c): c is T => c !== null && c !== undefined)
  stats.returned = calls.length
  return { calls, stats }
}

/* ----------------------------------------------------------
   Una convocatoria por su código o enlace («Add by link»)
   ---------------------------------------------------------- */

const BDNS_HOST_RE = /(^|\.)(pap\.hacienda\.gob\.es|infosubvenciones\.(?:gob\.)?es)$/i

/** Enlace público de la ficha (el mismo que usa la sincronización). */
export const bdnsCallUrl = (code: string | number) => `https://www.pap.hacienda.gob.es/bdnstrans/GE/es/convocatoria/${code}`

/**
 * Código BDNS de un enlace de la BDNS o de un texto como «948002», «BDNS 948002» o
 * «BDNS (Identif.): 948002». Cualquier otro enlace → null.
 */
export function bdnsCodeOf(input: string): string | null {
  const t = String(input || '').trim()
  if (!t) return null
  const bare = t.match(/^(?:bdns\s*(?:\(\s*identif\.?\s*\))?\s*[:#.]?\s*)?(\d{4,8})$/i)
  if (bare) return bare[1]
  let u: URL
  try {
    u = new URL(/^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`)
  } catch {
    return null
  }
  if (!BDNS_HOST_RE.test(u.hostname)) return null
  const inPath = u.pathname.match(/\/convocatorias?\/(\d{4,8})(?:[/?#]|$)/i)
  if (inPath) return inPath[1]
  for (const [k, v] of u.searchParams) {
    if (/^(numcnv|numconv|codigo|id)$/i.test(k) && /^\d{4,8}$/.test(v)) return v
  }
  return null
}

const SMALL_WORDS = new Set([
  'de', 'del', 'la', 'las', 'el', 'los', 'y', 'e', 'o', 'u', 'a', 'al', 'en',
  'para', 'por', 'con', 'sin', 'sobre', 'i', 'les', 'dels', 'da', 'do', 'das', 'dos',
])
const KEEP_UPPER = new Set([
  'CDTI', 'AEI', 'IDAE', 'ENISA', 'ICEX', 'EOI', 'INCIBE', 'SEPE', 'FEDER', 'FSE', 'ISCIII', 'CSIC',
  'UE', 'PYME', 'PYMES', 'TIC', 'IA', 'I+D', 'I+D+I', 'MRR', 'PERTE', 'E.P.E.', 'EPE', 'S.A.', 'S.M.E.', 'O.A.', 'F.S.P.',
])

/** «DIRECCIÓN GENERAL DE AGENDA URBANA» → «Dirección General de Agenda Urbana» (solo si viene en mayúsculas). */
export function titleCaseEs(s: string): string {
  const t = String(s || '').replace(/\s+/g, ' ').trim()
  if (!t || t !== t.toUpperCase()) return t
  return t.split(' ').map((tok, i) => {
    const core = tok.replace(/^[^\p{L}\d]+|[^\p{L}\d.+]+$/gu, '')
    if (KEEP_UPPER.has(core)) return tok
    const lower = tok.toLocaleLowerCase('es')
    if (i > 0 && SMALL_WORDS.has(core.toLocaleLowerCase('es'))) return lower
    const at = lower.search(/\p{L}/u)
    return at < 0 ? lower : lower.slice(0, at) + lower.charAt(at).toLocaleUpperCase('es') + lower.slice(at + 1)
  }).join(' ')
}

/** Títulos en mayúsculas → frase normal. */
const sentenceIfUpper = (s: string): string => {
  const t = s.trim()
  if (t.length < 20 || t !== t.toUpperCase()) return t
  const lower = t.toLocaleLowerCase('es').replace(/\bi\+d\+i\b/g, 'I+D+i').replace(/\bi\+d\b/g, 'I+D')
  return lower.charAt(0).toLocaleUpperCase('es') + lower.slice(1)
}

/** «2027-02-16», «2027-02-16T00:00:00» o «16/02/2027» → «2027-02-16». */
const isoDayOf = (v: unknown): string => {
  const s = String(v || '').trim()
  const iso = s.match(/^(\d{4}-\d{2}-\d{2})/)
  if (iso) return iso[1]
  const es = s.match(/^(\d{2})\/(\d{2})\/(\d{4})/)
  return es ? `${es[3]}-${es[2]}-${es[1]}` : ''
}

const listOf = (v: unknown): string[] =>
  (Array.isArray(v) ? v : [])
    .map(x => (x && typeof x === 'object' ? String((x as { descripcion?: unknown }).descripcion || '') : String(x || '')))
    .map(x => x.replace(/\s+/g, ' ').trim())
    .filter(Boolean)

export type BdnsLinkWarning = 'closed' | 'no_deadline' | 'direct_award'

/** Ficha de la BDNS → lo mismo que devuelve la lectura de una página en «Add by link». */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function bdnsRecordToCall(raw: any, code: string, now = Date.now()): { call: CallFromUrl; warnings: BdnsLinkWarning[] } {
  const organo = (raw?.organo || {}) as { nivel1?: string; nivel2?: string; nivel3?: string }
  const n1 = foldAccents(String(organo.nivel1 || ''))
  const regional = /^autonom|^local|comunidad autonoma|^ccaa/.test(n1)
  const fundingBody = titleCaseEs(organo.nivel3 || organo.nivel2 || organo.nivel1 || 'Administración Pública')
  const level2 = titleCaseEs(organo.nivel2 || '')
  const program = level2 && level2 !== fundingBody ? level2 : ''
  const official = sentenceIfUpper(String(raw?.descripcion || raw?.descripcionLeng || `Convocatoria BDNS ${code}`).replace(/\s+/g, ' ').trim())

  const instruments = listOf(raw?.instrumentos)
  const tipo = String(raw?.tipoConvocatoria || '').trim()
  const typeOfAction = [instruments.join(', '), tipo && tipo !== instruments.join(', ') ? tipo : ''].filter(Boolean).join(' — ') || undefined
  const inst = foldAccents(instruments.join(' '))
  const loan = /prestamo/.test(inst)
  const grant = /subvencion|entrega dineraria/.test(inst)
  const aidType: CallFromUrl['aidType'] = loan && grant ? 'Mixed' : loan ? 'Loan' : 'Grant'

  const openDate = isoDayOf(raw?.fechaInicioSolicitud) || undefined
  const close = isoDayOf(raw?.fechaFinSolicitud)
  const closeMs = close ? Date.parse(`${close}T23:59:59Z`) : NaN
  const openMs = openDate ? Date.parse(`${openDate}T00:00:00Z`) : NaN
  let externalStatus: CallFromUrl['externalStatus'] = 'unknown'
  if (Number.isFinite(closeMs) && closeMs < now - DAY_MS) externalStatus = 'closed'
  else if (Number.isFinite(openMs) && openMs > now) externalStatus = 'forthcoming'
  else if (Number.isFinite(closeMs)) externalStatus = 'open'

  const total = typeof raw?.presupuestoTotal === 'number' ? raw.presupuestoTotal : Number(raw?.presupuestoTotal)
  const budget = Number.isFinite(total) && total > 0 ? `${Math.round(total).toLocaleString('es-ES')} € (presupuesto total)` : undefined

  const beneficiaries = listOf(raw?.tiposBeneficiarios).join(', ')
  const regions = listOf(raw?.regiones).join(', ')
  const summary = [
    `Convocatoria registrada en la BDNS (${code}) por ${fundingBody}${program ? ` · ${program}` : ''}.`,
    beneficiaries ? `Pueden solicitarla: ${beneficiaries.toLocaleLowerCase('es')}.` : '',
    regions ? `Ámbito: ${titleCaseEs(regions)}.` : '',
    official.length > 90 ? `Título oficial: ${official}` : '',
  ].filter(Boolean).join(' ')

  const warnings: BdnsLinkWarning[] = []
  if (isDirectType(tipo)) warnings.push('direct_award')
  if (!close) warnings.push('no_deadline')
  if (externalStatus === 'closed') warnings.push('closed')

  return {
    call: {
      isCall: true,
      title: official,
      fundingBody,
      program,
      geographicScope: regional ? 'Regional' : 'National',
      country: 'España',
      typeOfAction,
      aidType,
      openDate,
      closeDate: close || undefined,
      deadlines: close ? [{ label: 'Fin del plazo de solicitud', date: close, iso: close }] : [],
      budget,
      summary,
      externalStatus,
      url: bdnsCallUrl(code),
    },
    warnings,
  }
}
