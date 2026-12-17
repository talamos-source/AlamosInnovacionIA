/* ============================================================
   Discovery · «Add by link» — lógica sin React
   ------------------------------------------------------------
   · Reconocer enlaces del portal UE y de la BDNS (esas llegan
     con Sync; no hace falta leerlas).
   · Detectar si el enlace ya está en Discovery.
   · Convertir lo que extrae la IA (POST /discovery/from-url) en
     un borrador editable y el borrador en una convocatoria.
   · Guardar las añadidas a mano en una clave sincronizada
     (discoveryManualCalls): la lista de Discovery es una caché
     local por navegador, pero estas no las trae ningún sync.
   ============================================================ */

import type { DiscoveryCall, DiscoveryExternalStatus } from '../pages/Discovery'
import { persistAppData } from './appData'

export const MANUAL_CALLS_KEY = 'discoveryManualCalls'

export type GeographicScope = 'European' | 'National' | 'Regional' | 'International'
export type AidType = 'Grant' | 'Loan' | 'Mixed' | 'Tax Credit'

export const SCOPES: GeographicScope[] = ['European', 'National', 'Regional', 'International']
export const AID_TYPES: AidType[] = ['Grant', 'Loan', 'Mixed', 'Tax Credit']

/* ---------- enlaces ---------- */

/** «agroecology.ptj.de/call4» → «https://agroecology.ptj.de/call4». */
export const ensureScheme = (raw: string): string => {
  const t = (raw || '').trim()
  if (!t) return ''
  return /^[a-z][a-z0-9+.-]*:\/\//i.test(t) ? t : `https://${t}`
}

export const isValidLink = (raw: string): boolean => {
  try {
    const u = new URL(ensureScheme(raw))
    return (u.protocol === 'http:' || u.protocol === 'https:') && u.hostname.includes('.')
  } catch {
    return false
  }
}

const isEuPortal = (u: URL) => u.hostname.toLowerCase() === 'ec.europa.eu' && u.pathname.includes('/funding-tenders/')
const isBdns = (u: URL) => /(^|\.)(pap\.hacienda\.gob\.es|infosubvenciones\.(gob\.)?es)$/i.test(u.hostname)

/** Enlace de la ficha BDNS (el mismo que usan la sincronización y el servidor). */
export const bdnsUrl = (code: string): string => `https://www.pap.hacienda.gob.es/bdnstrans/GE/es/convocatoria/${code}`

/** «948002», «BDNS 948002» o «BDNS (Identif.): 948002» → «948002». */
export const bareBdnsCode = (raw: string): string | null => {
  const m = (raw || '').trim().match(/^(?:bdns\s*(?:\(\s*identif\.?\s*\))?\s*[:#.]?\s*)?(\d{4,8})$/i)
  return m ? m[1] : null
}

/** Código BDNS de un enlace de la BDNS (o null). */
export const bdnsCodeOfUrl = (raw?: string): string | null => {
  if (!raw) return null
  try {
    const u = new URL(ensureScheme(raw))
    if (!isBdns(u)) return null
    const code = u.pathname.match(/convocatorias?\/(\d+)/) || u.search.match(/[?&](?:numCnv|numConv|codigo|id)=(\d+)/i)
    return code?.[1] || null
  } catch {
    return null
  }
}

/**
 * Códigos BDNS de las añadidas a mano desde un enlace o código BDNS: se mandan a la
 * sincronización como ya conocidos para que no las traiga otra vez (duplicadas).
 */
export const manualBdnsCodes = (calls: DiscoveryCall[]): string[] =>
  calls
    .filter(c => c.source === 'MANUAL')
    .map(c => bdnsCodeOfUrl(c.url))
    .filter((code): code is string => !!code)

/**
 * Clave para comparar enlaces: sin protocolo, sin «www.», sin barra final, sin #,
 * sin parámetros de campaña. En el portal UE se ignora toda la query (orden, página…).
 */
export const urlKey = (raw?: string): string => {
  if (!raw) return ''
  try {
    const u = new URL(ensureScheme(raw))
    const host = u.hostname.toLowerCase().replace(/^www\./, '')
    const path = u.pathname.replace(/\/+$/, '')
    let query = ''
    if (!isEuPortal(u)) {
      const params = [...u.searchParams.entries()]
        .filter(([k]) => !/^(utm_|fbclid$|gclid$|mc_|_hs)/i.test(k))
        .sort(([a], [b]) => a.localeCompare(b))
      if (params.length) query = `?${params.map(([k, v]) => `${k}=${v}`).join('&')}`
    }
    return `${host}${path}${query}`
  } catch {
    return raw.trim().toLowerCase()
  }
}

export type KnownSource = { source: 'EU_PORTAL' | 'BDNS'; id?: string; cascadeId?: string }

/** Enlaces de las fuentes que ya lee Discovery (portal UE y BDNS). */
export const knownSourceOf = (raw: string): KnownSource | null => {
  let u: URL
  try {
    u = new URL(ensureScheme(raw))
  } catch {
    return null
  }
  if (isEuPortal(u)) {
    const cascade = u.pathname.match(/competitive-calls-cs\/(\d+)/)
    if (cascade) return { source: 'EU_PORTAL', cascadeId: cascade[1] }
    const topic = u.pathname.match(/topic-details\/([^/]+)/)
    if (topic) return { source: 'EU_PORTAL', id: decodeURIComponent(topic[1]) }
    return { source: 'EU_PORTAL' }
  }
  if (isBdns(u)) {
    return { source: 'BDNS', id: bdnsCodeOfUrl(u.toString()) || undefined }
  }
  return null
}

/** ¿Este enlace ya está en Discovery? (mismo enlace, o el mismo topic / cascade / código BDNS) */
export const findExistingCall = (calls: DiscoveryCall[], raw: string): DiscoveryCall | undefined => {
  const key = urlKey(raw)
  if (!key) return undefined
  const sameUrl = calls.find(c => urlKey(c.url) === key)
  if (sameUrl) return sameUrl
  const known = knownSourceOf(raw)
  if (!known) return undefined
  if (known.cascadeId) {
    const re = new RegExp(`competitive-calls-cs/${known.cascadeId}(?:$|[/?#])`)
    return calls.find(c => c.source === 'EU_PORTAL' && re.test(c.url || ''))
  }
  if (known.id) {
    const id = known.id.toLowerCase()
    return calls.find(c =>
      (c.source === known.source &&
        ((c.externalId || '').toLowerCase() === id || (c.url || '').toLowerCase().includes(`/${id}`))) ||
      // Ya añadida a mano desde un enlace o código BDNS (con otra forma del enlace)
      (known.source === 'BDNS' && c.source === 'MANUAL' && bdnsCodeOfUrl(c.url) === known.id))
  }
  return undefined
}

/* ---------- borrador ---------- */

export interface LinkDeadline {
  label: string
  date: string
  time?: string
  timezone?: string
  iso?: string
}

/** Lo que devuelve POST /discovery/from-url en `call`. */
export interface ExtractedCall {
  isCall?: boolean
  title?: string
  fundingBody?: string
  program?: string
  geographicScope?: string
  country?: string
  typeOfAction?: string
  aidType?: string
  openDate?: string
  closeDate?: string
  deadlines?: LinkDeadline[]
  budget?: string
  summary?: string
  externalStatus?: string
  url?: string
}

export interface LinkDraft {
  url: string
  title: string
  fundingBody: string
  program: string
  geographicScope: GeographicScope
  typeOfAction: string
  aidType: '' | AidType
  openDate: string
  /** YYYY-MM-DD, o con hora y desfase si viene de la página (2027-02-12T14:00:00+01:00). */
  closeDate: string
  budget: string
  description: string
  deadlines: LinkDeadline[]
  /** Estado que dio la página (abierta, próxima…); al añadir se recalcula con la fecha. */
  pageStatus?: DiscoveryExternalStatus
}

const STATUSES: DiscoveryExternalStatus[] = ['open', 'forthcoming', 'closed', 'unknown']

export const emptyDraft = (url: string, title = ''): LinkDraft => ({
  url: ensureScheme(url),
  title,
  fundingBody: '',
  program: '',
  geographicScope: 'European',
  typeOfAction: '',
  aidType: '',
  openDate: '',
  closeDate: '',
  budget: '',
  description: '',
  deadlines: [],
})

export const draftFromExtraction = (call: ExtractedCall, fallbackUrl: string): LinkDraft => {
  const scope = SCOPES.find(s => s === call.geographicScope) || 'European'
  const aid = AID_TYPES.find(a => a === call.aidType) || ''
  const status = STATUSES.find(s => s === call.externalStatus)
  return {
    url: call.url || ensureScheme(fallbackUrl),
    title: call.title || '',
    fundingBody: call.fundingBody || '',
    program: call.program || '',
    geographicScope: scope,
    typeOfAction: call.typeOfAction || '',
    aidType: aid,
    openDate: (call.openDate || '').slice(0, 10),
    closeDate: call.closeDate || '',
    budget: call.budget || '',
    description: call.summary || '',
    deadlines: Array.isArray(call.deadlines) ? call.deadlines.filter(d => d && d.date) : [],
    pageStatus: status,
  }
}

/** Fecha que se ve en el campo «Deadline» (siempre YYYY-MM-DD). */
export const dayOf = (iso: string): string => (iso || '').slice(0, 10)

/** Final del plazo en ms: con hora si la hay; si solo hay día, hasta el final de ese día. */
const deadlineEnd = (closeDate: string): number => {
  if (!closeDate) return NaN
  if (/T\d/.test(closeDate)) return Date.parse(closeDate)
  const day = Date.parse(`${closeDate}T23:59:59`)
  return day
}

export const statusFor = (closeDate: string, pageStatus: DiscoveryExternalStatus | undefined, now = Date.now()): DiscoveryExternalStatus => {
  const end = deadlineEnd(closeDate)
  if (!Number.isNaN(end)) {
    if (end < now) return 'closed'
    return pageStatus === 'forthcoming' ? 'forthcoming' : 'open'
  }
  return pageStatus || 'unknown'
}

export const draftProblems = (d: LinkDraft): string[] => {
  const out: string[] = []
  if (!d.title.trim()) out.push('title')
  if (!d.fundingBody.trim()) out.push('fundingBody')
  if (!isValidLink(d.url)) out.push('url')
  return out
}

/** Hash corto (djb2) para un identificador estable a partir del enlace. */
export const linkHash = (s: string): string => {
  let h = 5381
  for (let i = 0; i < s.length; i++) h = ((h << 5) + h + s.charCodeAt(i)) | 0
  return (h >>> 0).toString(16)
}

const clean = (s: string, max: number) => s.replace(/\s+/g, ' ').trim().slice(0, max)

/** Convocatoria lista para Discovery: banda High (la añadiste tú) y en seguimiento. */
export const buildManualCall = (d: LinkDraft, now = new Date()): DiscoveryCall => {
  const url = ensureScheme(d.url).trim()
  return {
    id: `disc-${now.getTime()}-${Math.random().toString(36).slice(2, 8)}`,
    externalId: `link-${linkHash(urlKey(url))}`,
    source: 'MANUAL',
    title: clean(d.title, 300),
    fundingBody: clean(d.fundingBody, 200),
    program: clean(d.program, 200),
    typeOfAction: clean(d.typeOfAction, 160) || undefined,
    openDate: d.openDate || undefined,
    closeDate: d.closeDate || undefined,
    budget: clean(d.budget, 160) || undefined,
    externalStatus: statusFor(d.closeDate, d.pageStatus, now.getTime()),
    userStatus: 'new',
    url,
    description: d.description.trim().slice(0, 2000) || undefined,
    geographicScope: d.geographicScope,
    aidType: d.aidType || undefined,
    actionable: true,
    discoveredAt: now.toISOString(),
    rdiScore: 90,
    rdiReasons: ['Added by link'],
    watching: true,
  }
}

/* ---------- copia sincronizada ---------- */

/** Las añadidas por enlace tal como están en la clave sincronizada (null = aún no existe). */
export const readManualCalls = (): DiscoveryCall[] | null => {
  try {
    const raw = localStorage.getItem(MANUAL_CALLS_KEY)
    if (raw === null) return null
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return null
    return parsed.filter((c): c is DiscoveryCall =>
      !!c && typeof c === 'object' && typeof c.id === 'string' && c.source === 'MANUAL')
  } catch {
    return null
  }
}

/** La copia sincronizada manda sobre las añadidas por enlace de la caché local. */
export const withManualCalls = (list: DiscoveryCall[], manual: DiscoveryCall[] | null): DiscoveryCall[] => {
  if (manual === null) return list
  return [...list.filter(c => c.source !== 'MANUAL'), ...manual]
}

/** Guarda (y sincroniza) las añadidas por enlace si han cambiado. */
export const persistManualCalls = (list: DiscoveryCall[]): boolean => {
  const manual = list.filter(c => c.source === 'MANUAL')
  const next = JSON.stringify(manual)
  let current: string | null = null
  try { current = localStorage.getItem(MANUAL_CALLS_KEY) } catch { /* sin acceso */ }
  if (current === next) return false
  if (current === null && manual.length === 0) return false
  try {
    persistAppData(MANUAL_CALLS_KEY, next)
    return true
  } catch {
    // Sin sitio en este navegador: siguen en la caché de Discovery (IndexedDB)
    return false
  }
}
