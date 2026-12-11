import { Link, useLocation, useNavigate } from 'react-router-dom'
import { ReactNode, useState, useEffect, Fragment } from 'react'
import {
  LayoutDashboard,
  Users,
  Megaphone,
  FileEdit,
  Brain,
  Briefcase,
  CheckSquare,
  CreditCard,
  BarChart3,
  TrendingUp,
  LogIn,
  LogOut,
  User,
  Shield,
  ChevronDown,
  ChevronRight,
  Compass,
  BookOpen,
  Target,
  HeartHandshake,
  Menu,
  X,
  type LucideIcon,
} from 'lucide-react'
import { useAuth } from '../contexts/AuthContext'
import LoginModal from './LoginModal'
import {
  APP_DATA_CHANGED_EVENT,
  APP_DATA_SYNC_APPLIED_EVENT,
  APP_DATA_VIEWS_REFRESHED_EVENT,
  APP_DATA_STORAGE_FULL_EVENT,
} from '../utils/appData'
import { isOpenProposal } from '../utils/projectStatus'
import './Layout.css'
import './LoginModal.css'

interface LayoutProps {
  children: ReactNode
  /** Hay cambios de otro navegador que esta pantalla aún no muestra */
  syncPending?: boolean
  onSyncRefresh?: () => void
}

/* ============================================================
   Menú agrupado como en la maqueta (web + Colabora)
   ============================================================ */

type NavItem = {
  path: string
  label: string
  icon: LucideIcon
  /** Contador rosa junto al enlace */
  badge?: 'openProposals'
  adminOnly?: boolean
}

type NavGroup = { label: string | null; items: NavItem[] }

const NAV_GROUPS: NavGroup[] = [
  { label: null, items: [{ path: '/', label: 'Dashboard', icon: LayoutDashboard }] },
  {
    label: 'Clients & calls',
    items: [
      { path: '/customers', label: 'Customers', icon: Users },
      { path: '/discovery', label: 'Discovery', icon: Compass },
      { path: '/calls', label: 'Calls', icon: Megaphone },
      { path: '/knowledge-base', label: 'Knowledge Base', icon: BookOpen },
    ],
  },
  {
    label: 'Sales',
    items: [
      { path: '/proposals', label: 'Proposals', icon: FileEdit, badge: 'openProposals' },
      { path: '/other-services', label: 'Other Services', icon: Brain },
    ],
  },
  {
    label: 'Execution',
    items: [
      { path: '/projects', label: 'Projects', icon: Briefcase },
      { path: '/tasks', label: 'Tasks', icon: CheckSquare },
      { path: '/billing', label: 'Billing', icon: CreditCard },
    ],
  },
  {
    label: 'Analytics',
    items: [
      { path: '/call-analytics', label: 'Call Analytics', icon: BarChart3 },
      { path: '/other-analytics', label: 'Other Analytics', icon: TrendingUp },
      { path: '/agent-metrics', label: 'Agent Metrics', icon: Target },
    ],
  },
  {
    label: 'Web',
    items: [{ path: '/colabora-admin', label: 'Colabora', icon: HeartHandshake, adminOnly: true }],
  },
]

/** Grupos visibles según el rol: el cliente solo ve Projects; Colabora solo Admin. */
const groupsForRole = (role?: string): NavGroup[] =>
  NAV_GROUPS.map((group) => ({
    ...group,
    items: group.items.filter((item) => {
      if (role === 'Customer') return item.path === '/projects'
      if (item.adminOnly) return role === 'Admin'
      return true
    }),
  })).filter((group) => group.items.length > 0)

/* Rutas que pertenecen a una sección del menú aunque no empiecen por su ruta */
const SECTION_ALIASES: Array<[RegExp, string]> = [
  [/^\/roadmap(\/|$)/, '/customers'],
  [/^\/invoice(\/|$)/, '/billing'],
]

const findSection = (pathname: string, groups: NavGroup[]) => {
  let base = pathname
  for (const [re, target] of SECTION_ALIASES) if (re.test(pathname)) base = target
  for (const group of groups) {
    for (const item of group.items) {
      const match = item.path === '/' ? base === '/' : base === item.path || base.startsWith(`${item.path}/`)
      if (match) return { group, item }
    }
  }
  return null
}

/* ============================================================
   Migas de la barra superior: grupo › sección › subpágina
   ============================================================ */

type Crumb = { label: string; to?: string }

const STANDALONE_PAGES: Record<string, string> = {
  '/profile': 'Profile',
  '/admin': 'Admin',
  '/company-settings': 'Company settings',
}

const CUSTOMER_SUBPAGES: Record<string, string> = {
  context: 'Context',
  'funding-profile': 'Funding profile',
  'proposal-ideas': 'Proposal ideas',
}

const subCrumbs = (pathname: string): Crumb[] => {
  const customer = pathname.match(/^\/customers\/([^/]+)(?:\/([^/]+))?\/?$/)
  if (customer) {
    const [, id, sub] = customer
    if (!sub) return [{ label: 'Details' }]
    return [{ label: 'Details', to: `/customers/${id}` }, { label: CUSTOMER_SUBPAGES[sub] || sub }]
  }
  const roadmap = pathname.match(/^\/roadmap\/([^/]+)\/?$/)
  if (roadmap) return [{ label: 'Details', to: `/customers/${roadmap[1]}` }, { label: 'Roadmap' }]
  if (/^\/discovery\/[^/]+\/import\/?$/.test(pathname)) return [{ label: 'Import' }]
  if (/^\/projects\/[^/]+\/?$/.test(pathname)) return [{ label: 'Details' }]
  if (/^\/invoice\/[^/]+\/?$/.test(pathname)) return [{ label: 'Invoice' }]
  return []
}

const crumbsFor = (pathname: string, groups: NavGroup[]): Crumb[] => {
  const standalone = STANDALONE_PAGES[pathname.replace(/\/$/, '')]
  if (standalone) return [{ label: standalone }]
  const hit = findSection(pathname, groups)
  if (!hit) return []
  const trail: Crumb[] = hit.group.label ? [{ label: hit.group.label }] : []
  const sub = subCrumbs(pathname)
  if (sub.length === 0) return [...trail, { label: hit.item.label }]
  return [...trail, { label: hit.item.label, to: hit.item.path }, ...sub]
}

/* ============================================================
   Contador de propuestas abiertas (In Progress + Pending)
   ============================================================ */

const countOpenProposals = (): number => {
  try {
    const raw = localStorage.getItem('proposals')
    if (!raw) return 0
    const list = JSON.parse(raw)
    if (!Array.isArray(list)) return 0
    return list.filter((p) => p && typeof p === 'object' && isOpenProposal(p.status)).length
  } catch {
    return 0
  }
}

const initialsOf = (name?: string | null, email?: string | null) => {
  // Sin tildes: «Teresa Álamos» → «TA»
  const plain = (name || '').normalize('NFD').replace(/[̀-ͯ]/g, '')
  const words = plain.trim().split(/\s+/).filter(Boolean)
  if (words.length >= 2) return (words[0].charAt(0) + words[words.length - 1].charAt(0)).toUpperCase()
  if (words.length === 1) return words[0].slice(0, 2).toUpperCase()
  return (email || '·').charAt(0).toUpperCase()
}

const Layout = ({ children, syncPending = false, onSyncRefresh }: LayoutProps) => {
  const location = useLocation()
  const navigate = useNavigate()
  const { user, logout, isAuthenticated } = useAuth()
  const [isLoginModalOpen, setIsLoginModalOpen] = useState(false)
  const [isUserMenuOpen, setIsUserMenuOpen] = useState(false)
  const [isNavOpen, setIsNavOpen] = useState(false)
  const [openProposals, setOpenProposals] = useState(countOpenProposals)
  const [syncNotice, setSyncNotice] = useState(false)
  const [storageFull, setStorageFull] = useState(false)

  // Aviso breve cuando la pantalla se ha recargado con cambios hechos en otro navegador
  useEffect(() => {
    let timer: number | undefined
    const onRefreshed = (e: Event) => {
      if ((e as CustomEvent<{ reason?: string }>).detail?.reason !== 'remote') return
      setSyncNotice(true)
      window.clearTimeout(timer)
      timer = window.setTimeout(() => setSyncNotice(false), 4500)
    }
    const onFull = () => setStorageFull(true)
    window.addEventListener(APP_DATA_VIEWS_REFRESHED_EVENT, onRefreshed)
    window.addEventListener(APP_DATA_STORAGE_FULL_EVENT, onFull)
    return () => {
      window.removeEventListener(APP_DATA_VIEWS_REFRESHED_EVENT, onRefreshed)
      window.removeEventListener(APP_DATA_STORAGE_FULL_EVENT, onFull)
      window.clearTimeout(timer)
    }
  }, [])

  const groups = groupsForRole(user?.role)
  const active = findSection(location.pathname, groups)
  const crumbs = crumbsFor(location.pathname, groups)
  const showProposalBadge = groups.some((g) => g.items.some((i) => i.badge === 'openProposals'))

  useEffect(() => {
    const handleClickOutside = (event: MouseEvent) => {
      if (isUserMenuOpen) {
        const menuElement = document.querySelector('.topbar-user-wrapper')
        if (menuElement && !menuElement.contains(event.target as Node)) {
          setIsUserMenuOpen(false)
        }
      }
    }
    if (isUserMenuOpen) {
      document.addEventListener('mousedown', handleClickOutside)
    }
    return () => {
      document.removeEventListener('mousedown', handleClickOutside)
    }
  }, [isUserMenuOpen])

  // En pantallas estrechas el menú se cierra al cambiar de página
  useEffect(() => {
    setIsNavOpen(false)
  }, [location.pathname])

  // Contador de propuestas abiertas: al entrar, al cambiar de página y cuando cambian los datos
  useEffect(() => {
    if (!showProposalBadge) return
    let timer: number | undefined
    const update = () => setOpenProposals(countOpenProposals())
    const schedule = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(update, 300)
    }
    update()
    window.addEventListener(APP_DATA_CHANGED_EVENT, schedule)
    window.addEventListener(APP_DATA_SYNC_APPLIED_EVENT, schedule)
    window.addEventListener('storage', schedule)
    return () => {
      window.clearTimeout(timer)
      window.removeEventListener(APP_DATA_CHANGED_EVENT, schedule)
      window.removeEventListener(APP_DATA_SYNC_APPLIED_EVENT, schedule)
      window.removeEventListener('storage', schedule)
    }
  }, [location.pathname, showProposalBadge])

  const handleLogout = () => {
    logout()
    setIsUserMenuOpen(false)
  }

  const handleProfile = () => {
    setIsUserMenuOpen(false)
    navigate('/profile')
  }

  const handleAdmin = () => {
    setIsUserMenuOpen(false)
    navigate('/admin')
  }

  const userInitials = initialsOf(user?.name, user?.email)

  return (
    <div className="layout">
      <aside className={`sidebar ${isNavOpen ? 'open' : ''}`} id="crm-sidebar">
        <Link to={user?.role === 'Customer' ? '/projects' : '/'} className="logo" aria-label="Álamos Innovación CRM — home">
          <img src="/brand/logo.png" alt="Álamos Innovación" className="logo-image" />
          <span className="logo-subtitle">CRM</span>
        </Link>
        <nav className="nav" aria-label="Main">
          {groups.map((group) => (
            <Fragment key={group.label || 'main'}>
              {group.label && <div className="nav-section-label">{group.label}</div>}
              {group.items.map((item) => {
                const Icon = item.icon
                const isActive = active?.item.path === item.path
                const count = item.badge === 'openProposals' ? openProposals : 0
                return (
                  <Link
                    key={item.path}
                    to={item.path}
                    className={`nav-item ${isActive ? 'active' : ''}`}
                    aria-current={isActive ? 'page' : undefined}
                  >
                    <Icon className="nav-icon" size={18} />
                    <span className="nav-label">{item.label}</span>
                    {count > 0 && (
                      <span className="nav-count nav-count--pink" aria-label={`${count} open`}>
                        {count.toLocaleString('de-DE')}
                      </span>
                    )}
                  </Link>
                )
              })}
            </Fragment>
          ))}
        </nav>
      </aside>
      <div
        className={`sidebar-overlay ${isNavOpen ? 'open' : ''}`}
        onClick={() => setIsNavOpen(false)}
        aria-hidden="true"
      />

      <main className="main-content">
        <header className="topbar">
          <button
            type="button"
            className="topbar-menu-btn"
            onClick={() => setIsNavOpen((open) => !open)}
            aria-label={isNavOpen ? 'Close menu' : 'Open menu'}
            aria-expanded={isNavOpen}
            aria-controls="crm-sidebar"
          >
            {isNavOpen ? <X size={18} /> : <Menu size={18} />}
          </button>

          <nav className="topbar-crumbs" aria-label="Breadcrumb">
            {crumbs.map((crumb, index) => {
              const isLast = index === crumbs.length - 1
              return (
                <Fragment key={`${crumb.label}-${index}`}>
                  {index > 0 && <ChevronRight size={14} className="topbar-crumb-sep" aria-hidden="true" />}
                  {isLast ? (
                    <span className="topbar-crumb topbar-crumb--current" aria-current="page">
                      {crumb.label}
                    </span>
                  ) : crumb.to ? (
                    <Link to={crumb.to} className="topbar-crumb topbar-crumb--link">
                      {crumb.label}
                    </Link>
                  ) : (
                    <span className="topbar-crumb">{crumb.label}</span>
                  )}
                </Fragment>
              )
            })}
          </nav>

          <div className="topbar-user-wrapper">
            {isAuthenticated ? (
              <>
                <button
                  className="topbar-user-btn"
                  onClick={() => setIsUserMenuOpen(!isUserMenuOpen)}
                  aria-label="User menu"
                  aria-expanded={isUserMenuOpen}
                >
                  {user?.picture ? (
                    <img
                      src={user.picture}
                      alt={user.name || ''}
                      className="topbar-user-avatar"
                    />
                  ) : (
                    <div className="topbar-user-avatar topbar-user-avatar--initials">
                      {userInitials}
                    </div>
                  )}
                  <ChevronDown size={14} className="topbar-user-chevron" />
                </button>

                {isUserMenuOpen && (
                  <div className="user-menu-dropdown">
                    <div className="user-menu-header">
                      <span className="user-menu-name">{user?.name || user?.email}</span>
                      <span className="user-menu-email">{user?.email}</span>
                      {user?.role && (
                        <span className="user-menu-role">{user.role}</span>
                      )}
                    </div>
                    <button className="user-menu-item" onClick={handleProfile}>
                      <User size={16} />
                      <span>Profile</span>
                    </button>
                    {user?.role === 'Admin' && (
                      <button className="user-menu-item" onClick={handleAdmin}>
                        <Shield size={16} />
                        <span>Admin</span>
                      </button>
                    )}
                    <button className="user-menu-item logout" onClick={handleLogout}>
                      <LogOut size={16} />
                      <span>Logout</span>
                    </button>
                  </div>
                )}
              </>
            ) : (
              <button
                className="topbar-login-btn"
                onClick={() => setIsLoginModalOpen(true)}
              >
                <LogIn size={16} />
                <span>Sign in</span>
              </button>
            )}
          </div>
        </header>

        <div className="main-content-inner">{children}</div>
      </main>

      {syncPending ? (
        <div className="sync-toast sync-toast--action" role="status">
          <span>New changes from another browser.</span>
          <button type="button" className="sync-toast-btn" onClick={onSyncRefresh}>
            Refresh view
          </button>
        </div>
      ) : syncNotice ? (
        <div className="sync-toast" role="status">
          Updated with changes made in another browser
        </div>
      ) : null}
      {storageFull && (
        <div className="sync-toast sync-toast--warn" role="alert">
          <span>This browser is out of space for all the CRM data. Your changes are still saved on the server.</span>
          <button type="button" className="sync-toast-btn" onClick={() => setStorageFull(false)}>
            OK
          </button>
        </div>
      )}

      <LoginModal isOpen={isLoginModalOpen} onClose={() => setIsLoginModalOpen(false)} />
    </div>
  )
}

export default Layout
