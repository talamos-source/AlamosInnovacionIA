import { persistAppData } from './appData'

/**
 * Estados de propuestas y proyectos tal como los usa el CRM:
 *  · Propuestas: In Progress · Pending (pendiente de resolución) · Granted · Dismissed
 *  · Proyectos: Ongoing (en ejecución) · Ended (cerrado)
 * Se comparan sin mayúsculas ni espacios de más (hay datos antiguos con «in progress»).
 */
const norm = (s?: string | null) => (s || '').trim().toLowerCase()

/** Propuesta abierta: en preparación o presentada y pendiente de resolución (sin estado = en preparación). */
export const isOpenProposal = (status?: string | null) => {
  const s = norm(status)
  return s === '' || s === 'in progress' || s === 'pending'
}
export const isInProgressProposal = (status?: string | null) => {
  const s = norm(status)
  return s === '' || s === 'in progress'
}
export const isPendingProposal = (status?: string | null) => norm(status) === 'pending'

/** Proyecto en ejecución: todo lo que no esté cerrado. */
export const isActiveProject = (status?: string | null) => !['ended', 'completed', 'cancelled', 'closed'].includes(norm(status))

/** Año más reciente que aparece en los textos dados (callYear «2016», «RED.ES BCN 2020»…). */
export const latestYear = (...values: Array<string | number | null | undefined>): number | null => {
  let best: number | null = null
  for (const v of values) {
    if (v === null || v === undefined) continue
    for (const m of String(v).matchAll(/\b(20\d{2})\b/g)) {
      const y = Number(m[1])
      if (best === null || y > best) best = y
    }
  }
  return best
}

/**
 * Una ayuda concedida en una convocatoria de hace tres años o más ya está terminada
 * (en 2026: convocatorias de 2023 o anteriores). Decisión de Teresa, dic. 2026.
 */
export const HISTORIC_GAP_YEARS = 3
export const isHistoricYear = (year: number | null, now = new Date()) =>
  year !== null && year <= now.getFullYear() - HISTORIC_GAP_YEARS

/** Estado inicial de un proyecto creado a partir de una propuesta concedida. */
export const initialProjectStatus = (callYear?: string | number | null, callName?: string, title?: string) =>
  isHistoricYear(latestYear(callYear, callName, title)) ? 'Ended' : 'Ongoing'

type StoredProject = {
  id?: string
  source?: string
  status?: string
  callYear?: string | number
  call?: string
  title?: string
  historicCheckedAt?: string
  [key: string]: unknown
}

/**
 * Proyectos creados automáticamente a partir de propuestas o servicios concedidos antiguos
 * (importados): los de 2023 o antes pasan de «Ongoing» a «Ended». Cada proyecto se revisa
 * una sola vez (historicCheckedAt): si luego lo reabres a mano, no se vuelve a tocar.
 * Devuelve cuántos proyectos se han cerrado.
 */
export const endHistoricProjects = (now = new Date()): number => {
  let list: StoredProject[]
  try {
    const raw = localStorage.getItem('projects')
    if (!raw) return 0
    const parsed = JSON.parse(raw)
    if (!Array.isArray(parsed)) return 0
    list = parsed
  } catch {
    return 0
  }
  const stamp = now.toISOString()
  let reviewed = 0
  let ended = 0
  const next = list.map((p) => {
    if (!p || (p.source !== 'proposal' && p.source !== 'service') || p.historicCheckedAt) return p
    reviewed++
    const historic = p.status === 'Ongoing' && isHistoricYear(latestYear(p.callYear, p.call, p.title), now)
    if (!historic) return { ...p, historicCheckedAt: stamp }
    ended++
    return { ...p, status: 'Ended', autoEnded: true, historicCheckedAt: stamp, updatedAt: stamp }
  })
  if (reviewed > 0) persistAppData('projects', JSON.stringify(next))
  return ended
}
