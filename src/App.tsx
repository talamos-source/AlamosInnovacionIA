import { useCallback, useEffect, useState } from 'react'
import { BrowserRouter as Router, Routes, Route, Navigate, useLocation } from 'react-router-dom'
import { GoogleOAuthProvider } from '@react-oauth/google'
import {
  APP_DATA_SYNC_APPLIED_EVENT,
  APP_DATA_BEFORE_VIEWS_REFRESH_EVENT,
  APP_DATA_VIEWS_REFRESHED_EVENT,
} from './utils/appData'
import { AuthProvider } from './contexts/AuthContext'
import Layout from './components/Layout'
import AppDataSync from './components/AppDataSync'
import Dashboard from './pages/Dashboard'
import Customers from './pages/Customers'
import CustomerDetail from './pages/CustomerDetail'
import CustomerContext from './pages/CustomerContext'
import FundingProfile from './pages/FundingProfile'
import Roadmap from './pages/Roadmap'
import Discovery from './pages/Discovery'
import DiscoveryImport from './pages/DiscoveryImport'
import KnowledgeBase from './pages/KnowledgeBase'
import AgentMetrics from './pages/AgentMetrics'
import Calls from './pages/Calls'
import Proposals from './pages/Proposals'
import OtherServices from './pages/OtherServices'
import Projects from './pages/Projects'
import ProjectDetail from './pages/ProjectDetail'
import ProposalIdeasList from './pages/ProposalIdeasList'
import Tasks from './pages/Tasks'
import Billing from './pages/Billing'
import CallAnalytics from './pages/CallAnalytics'
import OtherAnalytics from './pages/OtherAnalytics'
import ProfileSettings from './pages/ProfileSettings'
import Admin from './pages/Admin'
import ColaboraAdmin from './pages/ColaboraAdmin'
import CompanySettings from './pages/CompanySettings'
import InvoicePage from './pages/InvoicePage'
import LoginPage from './pages/LoginPage'
import ResetPassword from './pages/ResetPassword'
import { useAuth } from './contexts/AuthContext'

// Google OAuth Client ID - Replace with your actual Client ID
// You can get one from: https://console.cloud.google.com/apis/credentials
// Create a .env file in the root directory with: VITE_GOOGLE_CLIENT_ID=your-client-id
const GOOGLE_CLIENT_ID = import.meta.env.VITE_GOOGLE_CLIENT_ID || ''

/** ¿Está la persona editando algo? (una ventana abierta o un campo con el foco) */
const isEditing = () => {
  if (document.querySelector('[class*="overlay"]:not(.sidebar-overlay), .modal-content')) return true
  const el = document.activeElement as HTMLElement | null
  if (!el || el === document.body) return false
  return el.tagName === 'INPUT' || el.tagName === 'TEXTAREA' || el.tagName === 'SELECT' || el.isContentEditable
}

/**
 * Cada pantalla guarda su propia copia de los datos en memoria. Cuando se fusionan cambios hechos
 * en otro navegador (u otra pestaña):
 * · al abrir el CRM, si no se está editando nada, la pantalla se recarga sola;
 * · después, se avisa con un botón «Refresh view» (nunca se recarga sola: se podría perder lo que
 *   se está escribiendo o el resultado de una IA en curso). Mientras tanto, lo que guarde la
 *   pantalla se fusiona con lo nuevo sin perder nada (guards en utils/syncEngine).
 * · al cambiar de pantalla, la nueva ya lee los datos actuales.
 */
const useRemoteChangesRefresh = () => {
  const location = useLocation()
  const [generation, setGeneration] = useState(0)
  const [pending, setPending] = useState(false)

  const refresh = useCallback(() => {
    window.dispatchEvent(new Event(APP_DATA_BEFORE_VIEWS_REFRESH_EVENT))
    setPending(false)
    setGeneration((g) => g + 1)
  }, [])

  useEffect(() => {
    const onApplied = (e: Event) => {
      const source = (e as CustomEvent<{ source?: string }>).detail?.source
      if (source === 'init' && !isEditing()) refresh()
      else setPending(true)
    }
    window.addEventListener(APP_DATA_SYNC_APPLIED_EVENT, onApplied)
    return () => window.removeEventListener(APP_DATA_SYNC_APPLIED_EVENT, onApplied)
  }, [refresh])

  useEffect(() => {
    setPending(false)
    window.dispatchEvent(new CustomEvent(APP_DATA_VIEWS_REFRESHED_EVENT, { detail: { reason: 'route' } }))
  }, [location.pathname])

  useEffect(() => {
    if (generation > 0) {
      window.dispatchEvent(new CustomEvent(APP_DATA_VIEWS_REFRESHED_EVENT, { detail: { reason: 'remote' } }))
    }
  }, [generation])

  return { generation, pending, refresh }
}

const AppRoutes = () => {
  const { isAuthenticated, user } = useAuth()
  const { generation, pending: syncPending, refresh: refreshViews } = useRemoteChangesRefresh()

  if (!isAuthenticated) {
    return (
      <Routes>
        <Route path="/reset-password" element={<ResetPassword />} />
        <Route path="*" element={<LoginPage />} />
      </Routes>
    )
  }

  const isCustomer = user?.role === 'Customer'
  const homeRoute = isCustomer ? '/projects' : '/'

  return (
    <Layout syncPending={syncPending} onSyncRefresh={refreshViews}>
      <Routes key={generation}>
        <Route path="/" element={isCustomer ? <Navigate to="/projects" replace /> : <Dashboard />} />
        <Route path="/customers" element={isCustomer ? <Navigate to="/projects" replace /> : <Customers />} />
        <Route path="/customers/:id" element={isCustomer ? <Navigate to="/projects" replace /> : <CustomerDetail />} />
        <Route path="/customers/:id/context" element={isCustomer ? <Navigate to="/projects" replace /> : <CustomerContext />} />
        <Route path="/customers/:id/funding-profile" element={isCustomer ? <Navigate to="/projects" replace /> : <FundingProfile />} />
        <Route path="/customers/:id/proposal-ideas" element={isCustomer ? <Navigate to="/projects" replace /> : <ProposalIdeasList />} />
        <Route path="/roadmap/:customerId" element={isCustomer ? <Navigate to="/projects" replace /> : <Roadmap />} />
        <Route path="/discovery" element={isCustomer ? <Navigate to="/projects" replace /> : <Discovery />} />
        <Route path="/discovery/:id/import" element={isCustomer ? <Navigate to="/projects" replace /> : <DiscoveryImport />} />
        <Route path="/knowledge-base" element={isCustomer ? <Navigate to="/projects" replace /> : <KnowledgeBase />} />
        <Route path="/agent-metrics" element={isCustomer ? <Navigate to="/projects" replace /> : <AgentMetrics />} />
        <Route path="/calls" element={isCustomer ? <Navigate to="/projects" replace /> : <Calls />} />
        <Route path="/proposals" element={isCustomer ? <Navigate to="/projects" replace /> : <Proposals />} />
        <Route path="/other-services" element={isCustomer ? <Navigate to="/projects" replace /> : <OtherServices />} />
        <Route path="/projects" element={<Projects />} />
        <Route path="/projects/:id" element={<ProjectDetail />} />
        <Route path="/tasks" element={isCustomer ? <Navigate to="/projects" replace /> : <Tasks />} />
        <Route path="/billing" element={isCustomer ? <Navigate to="/projects" replace /> : <Billing />} />
        <Route path="/call-analytics" element={isCustomer ? <Navigate to="/projects" replace /> : <CallAnalytics />} />
        <Route path="/other-analytics" element={isCustomer ? <Navigate to="/projects" replace /> : <OtherAnalytics />} />
        <Route path="/profile" element={<ProfileSettings />} />
        <Route path="/admin" element={isCustomer ? <Navigate to="/projects" replace /> : <Admin />} />
        <Route path="/colabora-admin" element={isCustomer ? <Navigate to="/projects" replace /> : <ColaboraAdmin />} />
        <Route path="/company-settings" element={isCustomer ? <Navigate to="/projects" replace /> : <CompanySettings />} />
        <Route path="/invoice/:id" element={isCustomer ? <Navigate to="/projects" replace /> : <InvoicePage />} />
        <Route path="*" element={<Navigate to={homeRoute} replace />} />
      </Routes>
    </Layout>
  )
}

function App() {
  const basePath = window.location.pathname.startsWith('/private') ? '/private' : ''

  const AppContent = () => (
    <AuthProvider>
      <AppDataSync />
      <Router basename={basePath || undefined}>
        <AppRoutes />
      </Router>
    </AuthProvider>
  )

  // Always wrap with GoogleOAuthProvider to enable Google login hook
  // If no client ID is provided, the hook will still work but login will fail gracefully
  // This ensures useGoogleLogin can be called in LoginModal
  return (
    <GoogleOAuthProvider clientId={GOOGLE_CLIENT_ID || 'placeholder-client-id'}>
      <AppContent />
    </GoogleOAuthProvider>
  )
}

export default App
