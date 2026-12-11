import { useEffect, useMemo, useState } from 'react'
import { Link, useNavigate } from 'react-router-dom'
import {
  Users,
  FileText,
  Briefcase,
  Plus,
  ArrowRight,
  Calendar,
  Clock,
  Activity as ActivityIcon,
  AlertCircle,
  Route as RouteIcon,
  PieChart,
  UserRound,
  Brain,
  FileEdit,
  Building2,
  Megaphone,
} from 'lucide-react'
import './Page.css'
import './Dashboard.css'

import { useAuth } from '../contexts/AuthContext'
import { isActiveProject, isInProgressProposal, isOpenProposal, isPendingProposal } from '../utils/projectStatus'
import { isOpenService, isPendingService } from '../utils/serviceProjects'
import { parseEuropeanNumber } from '../utils/formatCurrency'

/* ============================================================
   Tipos mínimos para parsear localStorage
   ============================================================ */

interface Customer {
  id: string
  name: string
  company?: string
  status?: string
  createdAt?: string
  updatedAt?: string
}

interface Call {
  id: string
  name: string
  status?: string
  deadline?: string
  fundingBody?: string
  createdAt?: string
}

interface Proposal {
  id: string
  proposal?: string
  status?: string
  fee?: string
  budgetFunding?: string
  call?: string
  createdAt?: string
  primaryClients?: string[]
}

interface OtherService {
  id: string
  title?: string
  service?: string
  primaryClient?: string
  fee?: string
  status?: string
}

interface Project {
  id: string
  title?: string
  status?: string
  fee?: string
  call?: string
  service?: string
  primaryClients?: string[]
  startDate?: string
  endDate?: string
  createdAt?: string
  billingSchedule?: Array<{ amount?: string; invoiceStatus?: string; dueDate?: string }>
}

interface Invoice {
  id: string
  total?: string
  status?: string
  createdAt?: string
}

/* ============================================================
   Utilidades
   ============================================================ */

const safeParse = <T,>(key: string): T[] => {
  try {
    const raw = localStorage.getItem(key)
    if (!raw) return []
    const parsed = JSON.parse(raw)
    return Array.isArray(parsed) ? parsed : []
  } catch {
    return []
  }
}

/** Importes del CRM en formato europeo («466.126,20»). Vacíos o «-» cuentan 0. */
const parseAmount = (value?: string): number => {
  const n = parseEuropeanNumber(value)
  return Number.isFinite(n) ? n : 0
}

// Mismo formato que el resto del CRM (punto de miles también en cifras de 4 dígitos: 8.000 €)
const formatEuros = (value: number): string =>
  new Intl.NumberFormat('de-DE', {
    style: 'currency',
    currency: 'EUR',
    maximumFractionDigits: 0,
  }).format(value)

/** Fechas del CRM: «dd/mm/aaaa» (formularios) o ISO. */
const parseDate = (value?: string): Date | null => {
  if (!value) return null
  const m = /^(\d{1,2})\/(\d{1,2})\/(\d{4})$/.exec(value.trim())
  const date = m ? new Date(Number(m[3]), Number(m[2]) - 1, Number(m[1])) : new Date(value)
  return Number.isNaN(date.getTime()) ? null : date
}

const formatDate = (value?: string): string => {
  const date = parseDate(value)
  if (!date) return '—'
  return date.toLocaleDateString('es-ES', { day: '2-digit', month: 'short' })
}

const daysFromNow = (value?: string): number | null => {
  const date = parseDate(value)
  if (!date) return null
  const today = new Date()
  today.setHours(0, 0, 0, 0)
  date.setHours(0, 0, 0, 0)
  return Math.round((date.getTime() - today.getTime()) / 86400000)
}

const sortByNewest = <T extends { createdAt?: string }>(list: T[]): T[] =>
  [...list].sort((a, b) => (Date.parse(b.createdAt || '') || 0) - (Date.parse(a.createdAt || '') || 0))

const PANEL_ROWS = 6
const STALE_MONTHS = 6

/* ============================================================
   Componente
   ============================================================ */

const Dashboard = () => {
  const navigate = useNavigate()
  const { user } = useAuth()
  const firstName = (user?.name || '').trim().split(/\s+/)[0] || ''
  const [tick, setTick] = useState(0) // se incrementa al recargar datos

  // Lee localStorage cada vez que cambia tick
  const data = useMemo(() => {
    const customers = safeParse<Customer>('customers')
    const calls = safeParse<Call>('calls')
    const proposals = safeParse<Proposal>('proposals')
    const projects = safeParse<Project>('projects')
    const services = safeParse<OtherService>('otherServices')
    const invoices = safeParse<Invoice>('invoices')
    return { customers, calls, proposals, projects, services, invoices }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [tick])

  // Recarga datos si cambia localStorage (por ejemplo cuando AppDataSync hidrata)
  useEffect(() => {
    const handler = () => setTick((t) => t + 1)
    window.addEventListener('storage', handler)
    const interval = window.setInterval(handler, 5000)
    return () => {
      window.removeEventListener('storage', handler)
      window.clearInterval(interval)
    }
  }, [])

  const customerName = useMemo(() => {
    const byId = new Map(data.customers.map((c) => [c.id, c.name || c.company || '']))
    return (id?: string) => (id && byId.get(id)) || ''
  }, [data.customers])

  /* ============================================================
     ROADMAP DEADLINES — recomendaciones con deadline próximo
     ============================================================
     Cruza:
       · cdtiRoadmaps (localStorage) → recomendaciones por customer
       · discoveryCalls (IndexedDB) → fecha closeDate por externalId
     Devuelve recs con closeDate dentro de los próximos 90 días, ordenadas
     por urgencia (más cercano primero).
     ============================================================ */
  // discoveryCalls vive en IDB. Lo cargamos async y guardamos en state.
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  const [discoveryCallsCache, setDiscoveryCallsCache] = useState<any[]>([])
  useEffect(() => {
    let cancelled = false
    ;(async () => {
      try {
        const { idbGet } = await import('../utils/idbStorage')
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const stored = await idbGet<any[]>('discovery', 'allCalls')
        if (cancelled) return
        if (Array.isArray(stored) && stored.length > 0) {
          setDiscoveryCallsCache(stored)
          return
        }
      } catch { /* fallback */ }
      // Fallback localStorage (legacy)
      try {
        // eslint-disable-next-line @typescript-eslint/no-explicit-any
        const raw: any[] = JSON.parse(localStorage.getItem('discoveryCalls') || '[]')
        if (!cancelled) setDiscoveryCallsCache(raw)
      } catch { /* noop */ }
    })()
    return () => { cancelled = true }
  }, [tick])

  const roadmapDeadlines = useMemo(() => {
    try {
      // eslint-disable-next-line @typescript-eslint/no-explicit-any
      const roadmaps = JSON.parse(localStorage.getItem('cdtiRoadmaps') || '[]') as any[]
      const calls = discoveryCallsCache
      const customers = data.customers
      const callsById = new Map(calls.map(c => [c.externalId, c]))
      const customersById = new Map(customers.map(c => [c.id, c]))

      const today = new Date()
      const horizon90 = new Date(today.getTime() + 90 * 86400000)

      const items: Array<{
        callId: string
        customerName: string
        customerId: string
        roadmapId: string
        title: string
        source: 'EU_PORTAL' | 'BDNS' | 'MANUAL'
        fitScore: number
        priorityOrder: number
        closeDate: Date
        daysLeft: number
        program?: string
      }> = []

      // Roadmap activo = más reciente por customer (no enumerar todas las versiones,
      // solo la última generada por cliente)
      const latestByCustomer = new Map<string, typeof roadmaps[number]>()
      for (const rm of roadmaps) {
        const cur = latestByCustomer.get(rm.customerId)
        if (!cur || new Date(rm.generatedAt) > new Date(cur.generatedAt)) {
          latestByCustomer.set(rm.customerId, rm)
        }
      }

      latestByCustomer.forEach(rm => {
        const customer = customersById.get(rm.customerId)
        if (!customer) return
        const recs = rm.result?.recommendations || []
        for (const rec of recs) {
          const call = callsById.get(rec.callId)
          if (!call?.closeDate) continue
          const closeDate = new Date(call.closeDate)
          if (Number.isNaN(closeDate.getTime())) continue
          if (closeDate < today || closeDate > horizon90) continue
          const daysLeft = Math.ceil((closeDate.getTime() - today.getTime()) / 86400000)
          items.push({
            callId: rec.callId,
            customerName: customer.name,
            customerId: customer.id,
            roadmapId: rm.id,
            title: rec.title,
            source: rec.source,
            fitScore: rec.fitScore,
            priorityOrder: rec.priorityOrder,
            closeDate,
            daysLeft,
            program: call.program,
          })
        }
      })

      items.sort((a, b) => a.daysLeft - b.daysLeft)
      return items
    } catch (err) {
      console.warn('Failed to compute upcoming deadlines:', err)
      return []
    }
  }, [data.customers, tick, discoveryCallsCache])

  /* ----------------------------------------------------------
     KPIs y resumen
     ---------------------------------------------------------- */

  const stats = useMemo(() => {
    const proposals = data.proposals
    const inProgress = proposals.filter((p) => isInProgressProposal(p.status)).length
    const pending = proposals.filter((p) => isPendingProposal(p.status)).length
    const granted = proposals.filter((p) => (p.status || '').toLowerCase() === 'granted')
    const dismissed = proposals.filter((p) => (p.status || '').toLowerCase() === 'dismissed').length
    const resolved = granted.length + dismissed
    const activeProjects = data.projects.filter((p) => isActiveProject(p.status))

    // Convocatorias activas: las de Discovery abiertas o próximas; si aún no hay
    // caché de Discovery en este navegador, las de la lista de Calls.
    const today = new Date()
    today.setHours(0, 0, 0, 0)
    const trackedOpen = data.calls.filter((c) => ['open', 'upcoming', 'forthcoming'].includes((c.status || '').toLowerCase())).length
    const discoveryOpen = discoveryCallsCache.filter((c) => {
      const st = String(c?.externalStatus || '').toLowerCase()
      if (st === 'open' || st === 'forthcoming') return true
      if (st === 'closed') return false
      const close = c?.closeDate ? new Date(c.closeDate) : null
      return !!close && !Number.isNaN(close.getTime()) && close >= today
    }).length

    // Clientes activos sin actualizar desde hace más de 6 meses
    const limit = new Date()
    limit.setMonth(limit.getMonth() - STALE_MONTHS)
    const staleClients = data.customers
      .filter((c) => (c.status || 'Active').toLowerCase() === 'active')
      .filter((c) => {
        const last = Date.parse(c.updatedAt || c.createdAt || '')
        return Number.isFinite(last) && last < limit.getTime()
      })
      .sort((a, b) => (a.name || '').localeCompare(b.name || '', 'es'))

    return {
      customers: data.customers.length,
      activeCustomers: data.customers.filter((c) => (c.status || 'Active').toLowerCase() === 'active').length,
      discoveryOpen,
      trackedOpen,
      activeProjects: activeProjects.length,
      totalProjects: data.projects.length,
      proposals: proposals.length,
      openProposals: inProgress + pending,
      inProgress,
      pending,
      granted: granted.length,
      dismissed,
      successRate: resolved > 0 ? Math.round((granted.length / resolved) * 100) : null,
      budget: proposals.reduce((sum, p) => sum + parseAmount(p.budgetFunding), 0),
      fees: proposals.reduce((sum, p) => sum + parseAmount(p.fee), 0),
      achieved: granted.reduce((sum, p) => sum + parseAmount(p.fee), 0),
      staleClients,
    }
  }, [data, discoveryCallsCache])

  /* ----------------------------------------------------------
     Los tres paneles: propuestas abiertas, otros servicios abiertos y proyectos activos
     ---------------------------------------------------------- */

  const openProposals = useMemo(
    () =>
      sortByNewest(data.proposals.filter((p) => isOpenProposal(p.status))).map((p) => ({
        id: p.id,
        title: p.proposal || p.call || 'Untitled',
        subtitle: [customerName(p.primaryClients?.[0]), p.call].filter(Boolean).join(' · '),
        status: isPendingProposal(p.status) ? 'Pending' : 'In Progress',
        tone: isPendingProposal(p.status) ? 'warning' : 'brand',
        amount: parseAmount(p.budgetFunding),
        fee: parseAmount(p.fee),
        link: `/proposals?focus=${p.id}`,
      })),
    [data.proposals, customerName]
  )

  // Otros servicios: In Progress y Pending (mismo ciclo que las propuestas). Los más recientes primero.
  const openServices = useMemo(
    () =>
      [...data.services]
        .reverse()
        .filter((s) => isOpenService(s.status))
        .map((s) => {
          const pending = isPendingService(s.status)
          return {
            id: s.id,
            title: s.title || s.service || 'Untitled',
            subtitle: [customerName(s.primaryClient), s.service].filter(Boolean).join(' · '),
            status: pending ? 'Pending' : 'In Progress',
            tone: pending ? 'warning' : 'brand',
            amount: 0,
            fee: parseAmount(s.fee),
            link: '/other-services',
          }
        }),
    [data.services, customerName]
  )

  const activeProjectRows = useMemo(
    () =>
      [...data.projects]
        .filter((p) => isActiveProject(p.status))
        .sort((a, b) => (Date.parse(b.startDate || b.createdAt || '') || 0) - (Date.parse(a.startDate || a.createdAt || '') || 0))
        .map((p) => {
          const billed = (p.billingSchedule || []).reduce((sum, b) => sum + (b.invoiceStatus === 'Paid' ? parseAmount(b.amount) : 0), 0)
          const end = p.endDate ? formatDate(p.endDate) : null
          return {
            id: p.id,
            title: p.title || 'Untitled',
            subtitle: [customerName(p.primaryClients?.[0]), p.call || p.service].filter(Boolean).join(' · '),
            status: end ? `Until ${end}` : 'In execution',
            tone: 'success',
            amount: 0,
            fee: parseAmount(p.fee),
            billed,
            link: `/projects/${encodeURIComponent(p.id)}`,
          }
        }),
    [data.projects, customerName]
  )

  /* ----------------------------------------------------------
     Próximos plazos (convocatorias de Calls + cobros de proyectos)
     ---------------------------------------------------------- */

  const upcomingDeadlines = useMemo(() => {
    const callDeadlines = data.calls
      .filter((c) => c.deadline && (c.status || '').toLowerCase() !== 'closed')
      .map((c) => ({
        id: `call-${c.id}`,
        kind: 'Call' as const,
        label: c.name,
        sub: c.fundingBody || '',
        status: c.status || 'Open',
        date: c.deadline as string,
        days: daysFromNow(c.deadline) ?? 999,
        link: `/calls`,
      }))

    const billingDeadlines = data.projects.flatMap((p) =>
      (p.billingSchedule || [])
        .filter((item) => item.invoiceStatus !== 'Paid' && item.dueDate)
        .map((item, idx) => ({
          id: `bill-${p.id}-${idx}`,
          kind: 'Billing' as const,
          label: `${p.title || 'Project'} — ${formatEuros(parseAmount(item.amount))}`,
          sub: customerName(p.primaryClients?.[0]),
          status: item.invoiceStatus || 'To invoice',
          date: item.dueDate as string,
          days: daysFromNow(item.dueDate) ?? 999,
          link: `/billing`,
        }))
    )

    return [...callDeadlines, ...billingDeadlines]
      .filter((d) => d.days >= -30 && d.days <= 60)
      .sort((a, b) => a.days - b.days)
      .slice(0, 6)
  }, [data, customerName])

  /* ----------------------------------------------------------
     Render
     ---------------------------------------------------------- */

  const donut = [
    { key: 'progress', label: 'In Progress', value: stats.inProgress, color: 'var(--dash-c-progress)' },
    { key: 'pending', label: 'Pending', value: stats.pending, color: 'var(--dash-c-pending)' },
    { key: 'funded', label: 'Funded', value: stats.granted, color: 'var(--dash-c-funded)' },
    { key: 'dismissed', label: 'Dismissed', value: stats.dismissed, color: 'var(--dash-c-dismissed)' },
  ]

  return (
    <div className="page page--dashboard">
      <div className="page-header">
        <div className="page-header-content">
          {firstName && <span className="page-greeting">Hi, {firstName}</span>}
          <h1 className="page-title">Your activity</h1>
          <p className="page-subtitle">
            Clients, proposals, services, projects and upcoming deadlines at a glance
          </p>
        </div>
      </div>

      {/* KPIs principales */}
      <div className="kpi-grid">
        <KpiCard
          icon={<Users size={20} />}
          label="Total clients"
          value={stats.customers.toLocaleString('de-DE')}
          hint={`${stats.activeCustomers} active`}
          onClick={() => navigate('/customers')}
        />
        <KpiCard
          icon={<Megaphone size={20} />}
          label="Active calls"
          value={(discoveryCallsCache.length > 0 ? stats.discoveryOpen : stats.trackedOpen).toLocaleString('de-DE')}
          hint={discoveryCallsCache.length > 0 ? `open in Discovery · ${stats.trackedOpen} in your calls` : 'open or upcoming in your calls'}
          onClick={() => navigate(discoveryCallsCache.length > 0 ? '/discovery' : '/calls')}
        />
        <KpiCard
          icon={<Briefcase size={20} />}
          label="Active projects"
          value={stats.activeProjects.toLocaleString('de-DE')}
          hint={`in execution · ${stats.totalProjects} in total`}
          onClick={() => navigate('/projects')}
        />
        <KpiCard
          icon={<FileEdit size={20} />}
          label="Open proposals"
          value={stats.openProposals.toLocaleString('de-DE')}
          hint={`${stats.inProgress} in progress · ${stats.pending} pending`}
          highlight
          onClick={() => navigate('/proposals')}
        />
      </div>

      {/* Clientes sin actualizar desde hace más de 6 meses */}
      {stats.staleClients.length > 0 && (
        <section className="dash-stale" aria-labelledby="dash-stale-title">
          <h2 id="dash-stale-title">
            <AlertCircle size={16} />
            Clients to update
            <span className="dash-count">{stats.staleClients.length}</span>
          </h2>
          <p>No changes in more than {STALE_MONTHS} months. Open the client and add a note to bring it up to date.</p>
          <div className="dash-stale-chips">
            {stats.staleClients.map((c) => (
              <Link key={c.id} to={`/customers/${c.id}`} className="dash-chip">
                <Building2 size={13} />
                {c.name || c.company}
                <ArrowRight size={12} />
              </Link>
            ))}
          </div>
        </section>
      )}

      {/* ─── ROADMAP DEADLINES — bloque destacado si hay calls urgentes ─── */}
      {roadmapDeadlines.length > 0 && (
        <section className={`surface-card dashboard-deadlines ${roadmapDeadlines.some(d => d.daysLeft < 30) ? 'dashboard-deadlines--urgent' : ''}`}>
          <header className="surface-card-header">
            <h2>
              <AlertCircle size={18} />
              Deadlines próximos del roadmap
              <span className="dashboard-deadlines-count">{roadmapDeadlines.length}</span>
            </h2>
            <span className="muted">Recomendaciones de los roadmaps activos con cierre en &lt;90 días</span>
          </header>
          <ul className="dashboard-deadlines-list">
            {roadmapDeadlines.slice(0, 6).map(item => (
              <li
                key={`${item.customerId}-${item.callId}`}
                className={`dashboard-deadline-row ${item.daysLeft < 14 ? 'critical' : item.daysLeft < 30 ? 'warning' : ''}`}
                onClick={() => navigate(`/roadmap/${item.customerId}`)}
              >
                <div className="dashboard-deadline-countdown">
                  <span className="dashboard-deadline-days">{item.daysLeft}</span>
                  <span className="dashboard-deadline-days-label">días</span>
                </div>
                <div className="dashboard-deadline-content">
                  <div className="dashboard-deadline-title">
                    <strong>{item.customerName}</strong>
                    <span className="dashboard-deadline-priority">#{item.priorityOrder}</span>
                  </div>
                  <p className="dashboard-deadline-call">{item.title}</p>
                  <p className="dashboard-deadline-meta">
                    {item.source === 'EU_PORTAL' ? 'EU Portal' : item.source === 'MANUAL' ? 'Added by link' : 'BDNS'}
                    {item.program && <> · {item.program}</>}
                    {' · '}
                    Cierra el {item.closeDate.toLocaleDateString('es-ES', { day: 'numeric', month: 'short', year: 'numeric' })}
                    {' · '}
                    Fit {item.fitScore}
                  </p>
                </div>
                <RouteIcon size={14} className="dashboard-deadline-arrow" />
              </li>
            ))}
          </ul>
          {roadmapDeadlines.length > 6 && (
            <p className="muted dashboard-deadlines-more">
              + {roadmapDeadlines.length - 6} deadlines más entre los próximos 90 días
            </p>
          )}
        </section>
      )}

      {/* Resumen de propuestas + tu resumen */}
      <div className="dash-overview">
        <section className="surface-card">
          <header className="surface-card-header">
            <h2>
              <PieChart size={18} />
              Proposals overview
            </h2>
            <Link to="/call-analytics" className="link-cta">
              View analytics <ArrowRight size={14} />
            </Link>
          </header>
          {stats.proposals === 0 ? (
            <EmptyState text="No proposals yet." cta={{ label: 'Create first proposal', onClick: () => navigate('/proposals') }} />
          ) : (
            <div className="dash-donut-wrap">
              <Donut segments={donut} total={stats.proposals} />
              <ul className="dash-legend">
                {donut.map((s) => (
                  <li key={s.key}>
                    <span className="dash-legend-dot" style={{ background: s.color }} aria-hidden="true" />
                    <span className="dash-legend-label">{s.label}</span>
                    <strong className="tabular-nums">{s.value}</strong>
                  </li>
                ))}
              </ul>
            </div>
          )}
        </section>

        <section className="surface-card dash-summary" aria-labelledby="dash-summary-title">
          <header className="surface-card-header">
            <h2 id="dash-summary-title">
              <UserRound size={18} />
              Your summary
            </h2>
          </header>
          <div className="dash-summary-top">
            <div>
              <span className="dash-summary-label">Proposals</span>
              <span className="dash-summary-value tabular-nums">
                {stats.proposals}
                <small>({stats.granted} funded)</small>
              </span>
            </div>
            <div>
              <span className="dash-summary-label">Projects</span>
              <span className="dash-summary-value tabular-nums">
                {stats.totalProjects}
                <small>({stats.activeProjects} active)</small>
              </span>
            </div>
            <div>
              <span className="dash-summary-label">Success rate</span>
              <span className="dash-summary-value tabular-nums">
                {stats.successRate === null ? '—' : `${stats.successRate} %`}
                <small>funded / decided</small>
              </span>
            </div>
          </div>
          <div className="dash-summary-bottom">
            <div>
              <span className="dash-summary-label">Budget</span>
              <span className="dash-summary-amount tabular-nums">{formatEuros(stats.budget)}</span>
            </div>
            <div>
              <span className="dash-summary-label">Total fees</span>
              <span className="dash-summary-amount tabular-nums">{formatEuros(stats.fees)}</span>
            </div>
            <div className="dash-summary-achieved">
              <span className="dash-summary-label">Achieved</span>
              <span className="dash-summary-amount tabular-nums">{formatEuros(stats.achieved)}</span>
              <small>fees of funded proposals</small>
            </div>
          </div>
        </section>
      </div>

      {/* Tres paneles: propuestas, otros servicios y proyectos */}
      <div className="dash-panels">
        <DashPanel
          icon={<FileEdit size={18} />}
          title="Proposals"
          subtitle="In progress or pending"
          count={openProposals.length}
          viewAll="/proposals"
          rows={openProposals.slice(0, PANEL_ROWS)}
          empty="No proposals in progress or pending."
          onOpen={(link) => navigate(link)}
        />
        <DashPanel
          icon={<Brain size={18} />}
          title="Other services"
          subtitle="In progress or pending"
          count={openServices.length}
          viewAll="/other-services"
          rows={openServices.slice(0, PANEL_ROWS)}
          empty="No services in progress or pending."
          onOpen={(link) => navigate(link)}
        />
        <DashPanel
          icon={<Briefcase size={18} />}
          title="Active projects"
          subtitle="In execution"
          count={activeProjectRows.length}
          viewAll="/projects"
          rows={activeProjectRows.slice(0, PANEL_ROWS)}
          empty="No projects in execution."
          onOpen={(link) => navigate(link)}
        />
      </div>

      {/* Próximos plazos */}
      <section className="surface-card">
        <header className="surface-card-header">
          <h2>
            <Clock size={18} />
            Upcoming deadlines
          </h2>
          <Link to="/calls" className="link-cta">
            View all <ArrowRight size={14} />
          </Link>
        </header>
        {upcomingDeadlines.length === 0 ? (
          <EmptyState text="No call deadlines or billing items in the next 60 days." />
        ) : (
          <ul className="dash-deadlines">
            {upcomingDeadlines.map((d) => (
              <li key={d.id} className="dash-deadline" onClick={() => navigate(d.link)}>
                <div className="dash-deadline-main">
                  <span className="dash-deadline-title" title={d.label}>{d.label}</span>
                  <span className="dash-deadline-sub">
                    {d.kind === 'Call' ? 'Call' : 'Billing'}
                    {d.sub ? ` · ${d.sub}` : ''}
                    {' · '}
                    {formatDate(d.date)}
                  </span>
                </div>
                <span className={`dash-pill dash-pill--${d.kind === 'Call' ? 'success' : 'neutral'}`}>{d.status}</span>
                <span className={`deadline-days deadline-days--${getDeadlineUrgency(d.days)}`}>
                  {d.days < 0 ? `${Math.abs(d.days)} days ago` : d.days === 0 ? 'Today' : `${d.days} days`}
                </span>
              </li>
            ))}
          </ul>
        )}
      </section>

      {/* Acciones rápidas */}
      <section className="surface-card">
        <header className="surface-card-header">
          <h2>
            <ActivityIcon size={18} />
            Quick actions
          </h2>
        </header>
        <div className="quick-actions-row">
          <QuickAction label="New client" icon={<Users size={18} />} onClick={() => navigate('/customers')} />
          <QuickAction label="New proposal" icon={<FileText size={18} />} onClick={() => navigate('/proposals')} />
          <QuickAction label="New service" icon={<Brain size={18} />} onClick={() => navigate('/other-services')} />
          <QuickAction label="New call" icon={<Calendar size={18} />} onClick={() => navigate('/calls')} />
        </div>
      </section>
    </div>
  )
}

/* ============================================================
   Componentes auxiliares
   ============================================================ */

type PanelRow = {
  id: string
  title: string
  subtitle: string
  status: string
  tone: string
  amount: number
  fee: number
  billed?: number
  link: string
}

const DashPanel = ({
  icon,
  title,
  subtitle,
  count,
  viewAll,
  rows,
  empty,
  onOpen,
}: {
  icon: React.ReactNode
  title: string
  subtitle: string
  count: number
  viewAll: string
  rows: PanelRow[]
  empty: string
  onOpen: (link: string) => void
}) => (
  <section className="surface-card dash-panel">
    <header className="surface-card-header">
      <h2>
        {icon}
        {title}
        <span className="dash-count dash-count--soft">{count}</span>
      </h2>
      <Link to={viewAll} className="link-cta">
        View all <ArrowRight size={14} />
      </Link>
    </header>
    <p className="dash-panel-sub">{subtitle}</p>
    {rows.length === 0 ? (
      <EmptyState text={empty} />
    ) : (
      <ul className="dash-rows">
        {rows.map((r) => (
          <li
            key={r.id}
            className="dash-row"
            onClick={() => onOpen(r.link)}
            role="link"
            tabIndex={0}
            onKeyDown={(e) => {
              if (e.key === 'Enter') onOpen(r.link)
            }}
          >
            <div className="dash-row-main">
              <span className="dash-row-title" title={r.title}>{r.title}</span>
              {r.subtitle && <span className="dash-row-sub" title={r.subtitle}>{r.subtitle}</span>}
            </div>
            <div className="dash-row-side">
              <span className={`dash-pill dash-pill--${r.tone}`}>{r.status}</span>
              {r.amount > 0 ? (
                <span className="dash-row-amount tabular-nums">
                  {formatEuros(r.amount)}
                  {r.fee > 0 && <small>fee {formatEuros(r.fee)}</small>}
                </span>
              ) : r.fee > 0 ? (
                <span className="dash-row-amount tabular-nums">
                  {formatEuros(r.fee)}
                  <small>{r.billed ? `${formatEuros(r.billed)} paid` : 'fee'}</small>
                </span>
              ) : null}
            </div>
          </li>
        ))}
      </ul>
    )}
  </section>
)

/** Anillo con la proporción de propuestas por estado (SVG, sin librerías). */
const Donut = ({ segments, total }: { segments: Array<{ key: string; label: string; value: number; color: string }>; total: number }) => {
  const r = 54
  const c = 2 * Math.PI * r
  let offset = 0
  return (
    <svg className="dash-donut" viewBox="0 0 140 140" role="img" aria-label={segments.map((s) => `${s.label}: ${s.value}`).join(', ')}>
      <circle cx="70" cy="70" r={r} fill="none" stroke="var(--color-bg-muted)" strokeWidth="22" />
      {segments.map((s) => {
        if (!s.value || !total) return null
        const len = (s.value / total) * c
        const el = (
          <circle
            key={s.key}
            cx="70"
            cy="70"
            r={r}
            fill="none"
            stroke={s.color}
            strokeWidth="22"
            strokeDasharray={`${Math.max(0, len - 1.5)} ${c}`}
            strokeDashoffset={-offset}
            transform="rotate(-90 70 70)"
          />
        )
        offset += len
        return el
      })}
      <text x="70" y="66" textAnchor="middle" className="dash-donut-total">{total}</text>
      <text x="70" y="84" textAnchor="middle" className="dash-donut-caption">proposals</text>
    </svg>
  )
}

const KpiCard = ({
  icon,
  label,
  value,
  hint,
  highlight,
  onClick,
}: {
  icon: React.ReactNode
  label: string
  value: string
  hint: string
  highlight?: boolean
  onClick?: () => void
}) => (
  <div
    className={`kpi-card ${highlight ? 'kpi-card--highlight' : ''} ${onClick ? 'kpi-card--clickable' : ''}`}
    onClick={onClick}
    role={onClick ? 'button' : undefined}
    tabIndex={onClick ? 0 : undefined}
    onKeyDown={(e) => {
      if (onClick && (e.key === 'Enter' || e.key === ' ')) {
        e.preventDefault()
        onClick()
      }
    }}
  >
    <div className="kpi-card-icon">{icon}</div>
    <div className="kpi-card-body">
      <span className="kpi-card-label">{label}</span>
      <span className="kpi-card-value tabular-nums">{value}</span>
      <span className="kpi-card-hint">{hint}</span>
    </div>
  </div>
)

const QuickAction = ({
  label,
  icon,
  onClick,
}: {
  label: string
  icon: React.ReactNode
  onClick: () => void
}) => (
  <button className="quick-action" onClick={onClick}>
    <span className="quick-action-icon">{icon}</span>
    <span className="quick-action-label">{label}</span>
    <Plus size={14} className="quick-action-plus" />
  </button>
)

const EmptyState = ({
  text,
  cta,
}: {
  text: string
  cta?: { label: string; onClick: () => void }
}) => (
  <div className="empty-state">
    <p className="empty-state-text">{text}</p>
    {cta && (
      <button className="btn btn-primary btn-sm" onClick={cta.onClick}>
        {cta.label}
      </button>
    )}
  </div>
)

const getDeadlineUrgency = (days: number): 'past' | 'urgent' | 'soon' | 'far' => {
  if (days < 0) return 'past'
  if (days <= 7) return 'urgent'
  if (days <= 21) return 'soon'
  return 'far'
}

export default Dashboard
