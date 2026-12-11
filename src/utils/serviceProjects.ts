/* ============================================================
   Other Services con el mismo ciclo que las propuestas (dic. 2026)
   ------------------------------------------------------------
   · Estados: In Progress → Pending → Granted / Dismissed
     (antes «In progress» y «Offer sent»; se convierten solos).
   · Lo concedido (propuesta o servicio) genera su proyecto, con
     los mismos estados que el resto (Ongoing / Ended; los de 2023
     o antes, ya cerrados).
   ============================================================ */

import { persistAppData } from './appData'
import { initialProjectStatus } from './projectStatus'

export const SERVICE_STATUSES = ['In Progress', 'Pending', 'Granted', 'Dismissed'] as const

export const SERVICE_TYPES = [
  'Coaching',
  'Evaluation',
  'Mentoring',
  'Project Management',
  'Tax Credit',
  'Training',
] as const

/** Estado de un servicio con los nombres de las propuestas (acepta los antiguos). */
export const normalizeServiceStatus = (status?: string | null): string => {
  const s = (status || '').trim().toLowerCase()
  if (!s || s === 'in progress') return 'In Progress'
  if (s === 'pending' || s === 'offer sent') return 'Pending'
  if (s === 'granted') return 'Granted'
  if (s === 'dismissed') return 'Dismissed'
  return (status || '').trim()
}

export const isOpenService = (status?: string | null) => {
  const s = normalizeServiceStatus(status)
  return s === 'In Progress' || s === 'Pending'
}

export const isPendingService = (status?: string | null) => normalizeServiceStatus(status) === 'Pending'

type Json = Record<string, unknown>

const readList = (key: string): Json[] => {
  try {
    const raw = localStorage.getItem(key)
    const parsed = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((x) => x && typeof x === 'object') : []
  } catch {
    return []
  }
}

/** Pasa los estados antiguos de los servicios a los nuevos («Offer sent» → «Pending»…). */
export const normalizeStoredServices = (): number => {
  const services = readList('otherServices')
  let changed = 0
  const next = services.map((s) => {
    const status = normalizeServiceStatus(s.status as string | undefined)
    if (status === s.status) return s
    changed++
    return { ...s, status }
  })
  if (changed > 0) persistAppData('otherServices', JSON.stringify(next))
  return changed
}

type CallLite = { id?: string; year?: string | number; fundingBody?: string }

const str = (v: unknown) => (typeof v === 'string' ? v : v === undefined || v === null ? '' : String(v))

/** Proyecto nuevo a partir de una propuesta concedida (mismos campos que hasta ahora). */
export const projectFromProposal = (proposal: Json, calls: CallLite[], now = new Date()) => {
  const callData = calls.find((c) => c.id === proposal.callId)
  const stamp = now.toISOString()
  return {
    id: `proposal-${str(proposal.id)}`,
    title: str(proposal.proposal),
    source: 'proposal' as const,
    sourceId: str(proposal.id),
    call: str(proposal.call),
    callId: str(proposal.callId),
    callYear: callData?.year ? String(callData.year) : '',
    fundingBody: callData?.fundingBody || '',
    primaryClients: Array.isArray(proposal.primaryClients) ? proposal.primaryClients : [],
    secondaryClients: Array.isArray(proposal.secondaryClients) ? proposal.secondaryClients : [],
    budgetFunding: str(proposal.budgetFunding),
    fee: str(proposal.fee),
    // Concesiones de convocatorias antiguas (p. ej. importadas) se crean ya cerradas
    status: initialProjectStatus(callData?.year, str(proposal.call), str(proposal.proposal)),
    startDate: stamp.split('T')[0],
    historicCheckedAt: stamp,
    billingSchedule: [],
    tasks: [],
    createdAt: stamp,
  }
}

/** Proyecto nuevo a partir de un servicio concedido: mismos estados que los de propuestas. */
export const projectFromService = (service: Json, now = new Date()) => {
  const stamp = now.toISOString()
  const secondary = str(service.secondaryClient)
  return {
    id: `service-${str(service.id)}`,
    title: str(service.title),
    source: 'service' as const,
    sourceId: str(service.id),
    service: str(service.service),
    primaryClients: service.primaryClient ? [str(service.primaryClient)] : [],
    secondaryClients: secondary ? [secondary] : [],
    fee: str(service.fee),
    // Igual que las propuestas: un servicio de 2023 o antes se crea ya cerrado
    status: initialProjectStatus(undefined, str(service.title), str(service.internalNotes)),
    startDate: stamp.split('T')[0],
    historicCheckedAt: stamp,
    billingSchedule: [],
    tasks: [],
    createdAt: stamp,
  }
}

// No se crean proyectos hasta que la copia local se ha fusionado con la del servidor: si no, un
// navegador con datos atrasados crearía un proyecto vacío que chocaría con el real (tareas,
// facturación…). AppDataSync lo activa tras la primera sincronización.
let autoCreationEnabled = false
export const enableProjectAutoCreation = () => {
  autoCreationEnabled = true
}

/**
 * Crea el proyecto de cada propuesta o servicio concedido que aún no lo tenga.
 * Los identificadores son fijos (proposal-<id> / service-<id>), así que nunca se duplica,
 * aunque lo hagan a la vez dos navegadores. Devuelve cuántos proyectos se han creado.
 */
export const ensureProjectsFromGranted = (now = new Date()): number => {
  if (!autoCreationEnabled) return 0
  const projects = readList('projects')
  const existing = new Set(projects.map((p) => str(p.id)))
  const calls = readList('calls') as CallLite[]
  const created: Json[] = []

  for (const proposal of readList('proposals')) {
    if (str(proposal.status).trim() !== 'Granted' || !proposal.id) continue
    const project = projectFromProposal(proposal, calls, now)
    if (existing.has(project.id)) continue
    existing.add(project.id)
    created.push(project)
  }
  for (const service of readList('otherServices')) {
    if (normalizeServiceStatus(service.status as string | undefined) !== 'Granted' || !service.id) continue
    const project = projectFromService(service, now)
    if (existing.has(project.id)) continue
    existing.add(project.id)
    created.push(project)
  }

  if (created.length > 0) persistAppData('projects', JSON.stringify([...projects, ...created]))
  return created.length
}
