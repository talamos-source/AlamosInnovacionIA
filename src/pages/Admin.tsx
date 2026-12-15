import { useEffect, useMemo, useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { Search, Plus, Eye, Pencil, Settings, Upload, Download, Mail, RefreshCw, Loader2 } from 'lucide-react'
import Modal from '../components/Modal'
import { useAuth } from '../contexts/AuthContext'
import {
  APP_DATA_CHANGED_EVENT,
  APP_DATA_KEYS,
  getLocalSnapshot,
  isQuotaExceededError,
  persistAppData,
} from '../utils/appData'
import './Page.css'

/** Último envío de correo que guarda el servidor (Admin → Email). */
interface MailStatus {
  ok: boolean
  context: 'reset' | 'test' | 'colabora'
  provider?: string
  error?: string
  hint?: string
  at?: string
}

const formatWhen = (iso?: string) => {
  if (!iso) return ''
  const d = new Date(iso)
  return Number.isNaN(d.getTime()) ? '' : d.toLocaleString('en-GB', { day: 'numeric', month: 'short', hour: '2-digit', minute: '2-digit' })
}

const providerName = (p?: string) => (p === 'brevo' ? 'Brevo' : p === 'gmail' ? 'Gmail' : p || '')

interface UserRow {
  name?: string
  email: string
  role?: 'Admin' | 'Worker' | 'Customer'
  projectIds?: string[]
}

interface ProjectOption {
  id: string
  title: string
}

const Admin = () => {
  const navigate = useNavigate()
  const { user } = useAuth()
  const isAdmin = user?.role === 'Admin'
  const API_BASE = import.meta.env.VITE_API_URL || 'https://alamosinnovacionia.onrender.com'
  const [users, setUsers] = useState<UserRow[]>([])
  const [searchTerm, setSearchTerm] = useState('')
  const [roleFilter, setRoleFilter] = useState('All')
  const [isAddModalOpen, setIsAddModalOpen] = useState(false)
  const [isEditModalOpen, setIsEditModalOpen] = useState(false)
  const [selectedUser, setSelectedUser] = useState<UserRow | null>(null)
  const [mailStatus, setMailStatus] = useState<MailStatus | null>(null)
  const [mailTest, setMailTest] = useState<{ sending: boolean; result?: MailStatus & { to?: string } }>({ sending: false })
  const [projects, setProjects] = useState<ProjectOption[]>([])
  const [formData, setFormData] = useState({
    name: '',
    email: '',
    password: '',
    role: 'Worker',
    projectIds: [] as string[],
    projectToAdd: ''
  })
  const [errors, setErrors] = useState<Record<string, string>>({})
  const [submitError, setSubmitError] = useState('')
  const [dataSyncMessage, setDataSyncMessage] = useState('')
  const [dataSyncError, setDataSyncError] = useState('')

  useEffect(() => {
    const storedUsers = localStorage.getItem('users')
    const storedUser = localStorage.getItem('user')
    let nextUsers: UserRow[] = []

    if (storedUsers) {
      try {
        nextUsers = JSON.parse(storedUsers)
      } catch {
        nextUsers = []
      }
    }

    if (storedUser) {
      try {
        const currentUser = JSON.parse(storedUser) as UserRow
        if (currentUser?.email) {
          const index = nextUsers.findIndex((u) => u.email === currentUser.email)
          if (index >= 0) {
            nextUsers[index] = { ...nextUsers[index], ...currentUser }
          } else {
            nextUsers.push(currentUser)
          }
        }
      } catch {
        // ignore invalid user
      }
    }

    setUsers(nextUsers)
    localStorage.setItem('users', JSON.stringify(nextUsers))
  }, [])

  useEffect(() => {
    const stored = localStorage.getItem('projects')
    if (!stored) return
    try {
      const parsed = JSON.parse(stored) as Array<{ id: string; title: string }>
      const unique = parsed.filter((p) => p?.id && p?.title)
      setProjects(unique)
    } catch {
      setProjects([])
    }
  }, [])

  const filteredUsers = useMemo(() => {
    const term = searchTerm.trim().toLowerCase()
    return users.filter((user) => {
      const projectNames = (user.projectIds || [])
        .map((id) => projects.find((p) => p.id === id)?.title)
        .filter(Boolean)
        .join(' ')
        .toLowerCase()
      const matchesSearch =
        !term ||
        user.name?.toLowerCase().includes(term) ||
        user.email.toLowerCase().includes(term) ||
        user.role?.toLowerCase().includes(term) ||
        projectNames.includes(term)
      const matchesRole = roleFilter === 'All' || user.role === roleFilter
      return matchesSearch && matchesRole
    })
  }, [users, searchTerm, roleFilter, projects])

  const validate = (mode: 'add' | 'edit') => {
    const nextErrors: Record<string, string> = {}
    if (!formData.name.trim()) nextErrors.name = 'Name is required'
    if (!formData.email.trim()) nextErrors.email = 'Email is required'
    const emailRegex = /^[^\s@]+@[^\s@]+\.[^\s@]+$/
    if (formData.email && !emailRegex.test(formData.email)) {
      nextErrors.email = 'Invalid email'
    }
    if (mode === 'add' && !formData.password.trim()) {
      nextErrors.password = 'Password is required'
    }
    if (formData.role === 'Customer' && formData.projectIds.length === 0) {
      nextErrors.projectIds = 'At least one project is required'
    }
    setErrors(nextErrors)
    return Object.keys(nextErrors).length === 0
  }

  const handleAddUser = async (e: React.FormEvent) => {
    e.preventDefault()
    setSubmitError('')
    if (!validate('add')) return
    const normalizedEmail = formData.email.trim().toLowerCase()
    const newUser: UserRow = {
      name: formData.name.trim(),
      email: normalizedEmail,
      role: formData.role as 'Admin' | 'Worker' | 'Customer',
      projectIds: formData.projectIds
    }
    try {
      const token = localStorage.getItem('authToken')
      const response = await fetch(`${API_BASE}/auth/register`, {
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          ...(token ? { Authorization: `Bearer ${token}` } : {})
        },
        body: JSON.stringify({
          email: normalizedEmail,
          password: formData.password.trim(),
          name: formData.name.trim(),
          role: formData.role
        })
      })
      if (!response.ok) {
        const data = await response.json().catch(() => ({}))
        setSubmitError(data?.error || 'Failed to create user in backend.')
        return
      }
    } catch (error) {
      console.error('Create user error:', error)
      setSubmitError('Failed to create user in backend.')
      return
    }
    const nextUsers = [...users]
    const existingIndex = nextUsers.findIndex((u) => u.email === newUser.email)
    if (existingIndex >= 0) {
      nextUsers[existingIndex] = { ...nextUsers[existingIndex], ...newUser }
    } else {
      nextUsers.push(newUser)
    }
    setUsers(nextUsers)
    localStorage.setItem('users', JSON.stringify(nextUsers))
    setIsAddModalOpen(false)
    setFormData({ name: '', email: '', password: '', role: 'Worker', projectIds: [], projectToAdd: '' })
    setErrors({})
  }

  const handleViewUser = (user: UserRow) => {
    navigate(`/profile?email=${encodeURIComponent(user.email)}`)
  }

  const handleEditUser = (user: UserRow) => {
    setSelectedUser(user)
    setFormData({
      name: user.name || '',
      email: user.email,
      password: '',
      role: user.role || 'Worker',
      projectIds: user.projectIds || [],
      projectToAdd: ''
    })
    setErrors({})
    setSubmitError('')
    setIsEditModalOpen(true)
  }

  const handleCompanySettings = () => {
    navigate('/company-settings')
  }

  /* Correo: último resultado guardado en el servidor y botón de prueba */
  useEffect(() => {
    if (!isAdmin) return
    const token = localStorage.getItem('authToken')
    if (!token) return
    let cancelled = false
    fetch(`${API_BASE}/admin/mail-status`, { headers: { Authorization: `Bearer ${token}` } })
      .then((r) => (r.ok ? r.json() : null))
      .then((body: { status?: MailStatus | null } | null) => {
        if (!cancelled && body?.status) setMailStatus(body.status)
      })
      .catch(() => { /* sin estado: no pasa nada */ })
    return () => { cancelled = true }
  }, [isAdmin, API_BASE])

  const handleTestEmail = async () => {
    const token = localStorage.getItem('authToken')
    if (!token) {
      setMailTest({ sending: false, result: { ok: false, context: 'test', error: 'Your session has expired. Sign in again.' } })
      return
    }
    setMailTest({ sending: true })
    try {
      const response = await fetch(`${API_BASE}/admin/test-email`, {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
      })
      const body = await response.json().catch(() => ({})) as { ok?: boolean; provider?: string; to?: string; error?: string; hint?: string }
      const result: MailStatus & { to?: string } = response.ok && body.ok
        ? { ok: true, context: 'test', provider: body.provider, to: body.to, at: new Date().toISOString() }
        : {
            ok: false,
            context: 'test',
            error: body.error || (response.status === 404 ? 'The server does not have this test yet (deploy pending).' : `HTTP ${response.status}`),
            hint: body.hint,
            at: new Date().toISOString(),
          }
      setMailTest({ sending: false, result })
      setMailStatus(result)
    } catch {
      setMailTest({ sending: false, result: { ok: false, context: 'test', error: 'Could not reach the server. Try again in a minute.' } })
    }
  }

  /** Los datos se guardan en el servidor solos; esto solo adelanta la sincronización. */
  const requestSync = () => window.dispatchEvent(new Event(APP_DATA_CHANGED_EVENT))

  const handleExportData = () => {
    setDataSyncMessage('')
    setDataSyncError('')
    const snapshot = getLocalSnapshot()
    const blob = new Blob([JSON.stringify(snapshot, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const link = document.createElement('a')
    link.href = url
    link.download = `alamos-data-${new Date().toISOString().slice(0, 10)}.json`
    link.click()
    URL.revokeObjectURL(url)
    setDataSyncMessage('Exported local data.')
  }

  /**
   * Importa una copia exportada: los apartados del archivo sustituyen a los actuales y la
   * sincronización los guarda en el servidor. Los que no vienen en el archivo no se tocan
   * (antes se borraban de este navegador).
   */
  const handleImportData = async (file: File) => {
    setDataSyncMessage('')
    setDataSyncError('')
    let parsed: Record<string, unknown>
    try {
      parsed = JSON.parse(await file.text())
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) throw new Error('not an object')
    } catch {
      setDataSyncError('Invalid file format. Please upload a JSON export.')
      return
    }
    const keys = APP_DATA_KEYS.filter((key) => typeof parsed[key] === 'string')
    if (keys.length === 0) {
      setDataSyncError('This file has no CRM data to import.')
      return
    }
    try {
      for (const key of keys) persistAppData(key, parsed[key] as string)
      setDataSyncMessage(`Imported ${keys.length} sections. They will be saved to the server in a few seconds. Reload the page to see them.`)
    } catch (error) {
      console.error('Import data error:', error)
      setDataSyncError(isQuotaExceededError(error)
        ? 'This browser has no space left for that data. Try importing it in another browser.'
        : 'The data could not be imported.')
    }
  }

  const handleSyncNow = () => {
    setDataSyncError('')
    requestSync()
    setDataSyncMessage('Syncing with the server… (it also happens automatically every few seconds).')
  }

  const handleUpdateUser = (e: React.FormEvent) => {
    e.preventDefault()
    if (!validate('edit')) return
    if (!selectedUser) return
    const normalizedEmail = formData.email.trim().toLowerCase()
    const updatedUser: UserRow = {
      name: formData.name.trim(),
      email: normalizedEmail,
      role: formData.role as 'Admin' | 'Worker' | 'Customer',
      projectIds: formData.projectIds
    }
    const nextUsers = users
      .filter((u) => u.email !== selectedUser.email)
      .map((u) => u)
    nextUsers.push({ ...selectedUser, ...updatedUser })
    setUsers(nextUsers)
    localStorage.setItem('users', JSON.stringify(nextUsers))
    setIsEditModalOpen(false)
    setSelectedUser(null)
    setErrors({})
    setSubmitError('')
  }

  const handleAddProject = () => {
    if (!formData.projectToAdd) return
    if (formData.projectIds.includes(formData.projectToAdd)) {
      setFormData({ ...formData, projectToAdd: '' })
      return
    }
    setFormData({
      ...formData,
      projectIds: [...formData.projectIds, formData.projectToAdd],
      projectToAdd: ''
    })
    setErrors({ ...errors, projectIds: '' })
  }

  const handleRemoveProject = (projectId: string) => {
    setFormData({
      ...formData,
      projectIds: formData.projectIds.filter((id) => id !== projectId)
    })
  }

  return (
    <div className="page">
      <div className="page-header">
        <div>
          <h1>Admin</h1>
          <p className="page-subtitle">Manage platform users.</p>
        </div>
        {isAdmin && (
          <button className="btn-secondary" onClick={handleCompanySettings}>
            <Settings size={16} />
            Company Settings
          </button>
        )}
      </div>

      {!isAdmin ? (
        <div className="empty-state">You do not have access to this panel.</div>
      ) : (
        <>
      <div className="customers-toolbar">
        <div className="search-bar-inline">
          <Search className="search-icon-inline" size={18} />
          <input
            type="text"
            placeholder="Search users..."
            className="search-input-inline"
            value={searchTerm}
            onChange={(e) => setSearchTerm(e.target.value)}
          />
        </div>
        <div className="filter-group" style={{ minWidth: '200px' }}>
          <label>Role</label>
          <select
            className="filter-select"
            value={roleFilter}
            onChange={(e) => setRoleFilter(e.target.value)}
          >
            <option value="All">All Roles</option>
            <option value="Admin">Admin</option>
            <option value="Worker">Worker</option>
            <option value="Customer">Customer</option>
          </select>
        </div>
        <button className="btn-primary" onClick={() => setIsAddModalOpen(true)}>
          <Plus size={16} />
          Add User
        </button>
      </div>

      <div className="table-container">
        <table className="data-table">
          <thead>
            <tr>
              <th>Name</th>
              <th>Email</th>
              <th>Role</th>
              <th>Projects</th>
              <th>Actions</th>
            </tr>
          </thead>
          <tbody>
            {filteredUsers.length === 0 ? (
              <tr>
                <td colSpan={5} className="empty-state">
                  No users found.
                </td>
              </tr>
            ) : (
              filteredUsers.map((user) => {
                const projectNames = (user.projectIds || [])
                  .map((id) => projects.find((p) => p.id === id)?.title)
                  .filter(Boolean)
                return (
                  <tr key={user.email}>
                    <td>{user.name || '-'}</td>
                    <td>{user.email}</td>
                    <td>{user.role || '-'}</td>
                    <td>{projectNames.length > 0 ? projectNames.join(', ') : '-'}</td>
                    <td>
                      {/* Icono + texto: antes eran solo iconos y, con dos estilos .action-btn
                          chocando, el botón se quedaba sin hueco y salían vacíos (Safari). */}
                      <div className="admin-row-actions">
                        <button
                          type="button"
                          className="admin-row-action"
                          onClick={() => handleViewUser(user)}
                          title="Open this user's profile"
                        >
                          <Eye size={14} />
                          Profile
                        </button>
                        <button
                          type="button"
                          className="admin-row-action"
                          onClick={() => handleEditUser(user)}
                          title="Edit name, email, password, role and projects"
                        >
                          <Pencil size={14} />
                          Edit
                        </button>
                        {/* Sin «Delete»: borrar usuarios está desactivado (se conserva el histórico) */}
                      </div>
                    </td>
                  </tr>
                )
              })
            )}
          </tbody>
        </table>
      </div>

      <div className="content-section" style={{ marginTop: '2rem' }}>
        <h2>Email</h2>
        <p className="page-subtitle">
          Password reset emails are sent with Brevo (Gmail as a backup). Send yourself a test to check that it works.
        </p>
        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap', alignItems: 'center' }}>
          <button className="btn-secondary" onClick={handleTestEmail} disabled={mailTest.sending}>
            {mailTest.sending ? <Loader2 size={16} className="dt-spin" /> : <Mail size={16} />}
            {mailTest.sending ? 'Sending…' : 'Send test email'}
          </button>
          {mailStatus && !mailTest.result && (
            <span style={{ fontSize: '0.875rem', color: mailStatus.ok ? '#16a34a' : '#dc2626' }}>
              Last email{mailStatus.context === 'reset' ? ' (password reset)' : mailStatus.context === 'colabora' ? ' (Colabora)' : ' (test)'}
              {mailStatus.at ? ` · ${formatWhen(mailStatus.at)}` : ''}: {mailStatus.ok ? `sent via ${providerName(mailStatus.provider)}` : 'failed'}
            </span>
          )}
        </div>
        {mailTest.result?.ok && (
          <div style={{ marginTop: '0.75rem', color: '#16a34a' }}>
            Sent via {providerName(mailTest.result.provider)} to {mailTest.result.to}. Check your inbox (and spam).
          </div>
        )}
        {(() => {
          const failed = mailTest.result && !mailTest.result.ok ? mailTest.result : (!mailTest.result && mailStatus && !mailStatus.ok ? mailStatus : null)
          if (!failed) return null
          return (
            <div style={{ marginTop: '0.75rem', color: '#dc2626' }}>
              <div><strong>{failed.hint || 'The email could not be sent.'}</strong></div>
              {failed.error && (
                <div style={{ marginTop: '0.25rem', fontSize: '0.8125rem', color: 'var(--color-text-muted)', wordBreak: 'break-word' }}>
                  Details: {failed.error}
                </div>
              )}
            </div>
          )
        })()}
      </div>

      <div className="content-section" style={{ marginTop: '2rem' }}>
        <h2>Data Sync</h2>
        <p className="page-subtitle">
          Your data syncs with the server automatically in every browser. Here you can download a copy, or import one:
          the sections in the file replace the current ones and are saved to the server.
        </p>
        <div style={{ display: 'flex', gap: '0.75rem', flexWrap: 'wrap' }}>
          <button className="btn-secondary" onClick={handleExportData}>
            <Download size={16} />
            Export Local Data
          </button>
          <label className="btn-secondary" style={{ display: 'inline-flex', alignItems: 'center', gap: '0.5rem' }}>
            <Upload size={16} />
            Import JSON
            <input
              type="file"
              accept="application/json"
              style={{ display: 'none' }}
              onChange={(event) => {
                const file = event.target.files?.[0]
                if (file) {
                  handleImportData(file)
                  event.currentTarget.value = ''
                }
              }}
            />
          </label>
          <button className="btn-secondary" onClick={handleSyncNow}>
            <RefreshCw size={16} />
            Sync now
          </button>
        </div>
        {dataSyncMessage && <div style={{ marginTop: '0.75rem', color: '#16a34a' }}>{dataSyncMessage}</div>}
        {dataSyncError && <div style={{ marginTop: '0.75rem', color: '#dc2626' }}>{dataSyncError}</div>}
      </div>

      <Modal
        isOpen={isAddModalOpen}
        onClose={() => setIsAddModalOpen(false)}
        title="Add User"
      >
        <form onSubmit={handleAddUser} className="form-section">
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="admin-name">Name</label>
              <input
                id="admin-name"
                type="text"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                className={errors.name ? 'error' : ''}
                placeholder="Name"
                required
              />
              {errors.name && <span className="error-message">{errors.name}</span>}
            </div>
          </div>
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="admin-email">Email</label>
              <input
                id="admin-email"
                type="email"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                className={errors.email ? 'error' : ''}
                placeholder="Email"
                required
              />
              {errors.email && <span className="error-message">{errors.email}</span>}
            </div>
          </div>
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="admin-password">Password</label>
              <input
                id="admin-password"
                type="password"
                value={formData.password}
                onChange={(e) => setFormData({ ...formData, password: e.target.value })}
                className={errors.password ? 'error' : ''}
                placeholder="Password"
                required
              />
              {errors.password && <span className="error-message">{errors.password}</span>}
            </div>
          </div>
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="admin-role">Role</label>
              <select
                id="admin-role"
                value={formData.role}
                onChange={(e) =>
                  setFormData({
                    ...formData,
                    role: e.target.value,
                    projectIds: e.target.value === 'Customer' ? formData.projectIds : []
                  })
                }
              >
                <option value="Admin">Admin</option>
                <option value="Worker">Worker</option>
                <option value="Customer">Customer</option>
              </select>
            </div>
          </div>
          {formData.role === 'Customer' && (
            <div className="form-row">
              <div className="form-group">
                <label htmlFor="admin-project">Project*</label>
                <div className="client-select">
                  <select
                    id="admin-project"
                    value={formData.projectToAdd}
                    onChange={(e) => setFormData({ ...formData, projectToAdd: e.target.value })}
                    className={errors.projectIds ? 'error' : ''}
                  >
                    <option value="">Select a project to add</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.title}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="btn-secondary" onClick={handleAddProject}>
                    Add
                  </button>
                </div>
                <div className="client-tags">
                  {formData.projectIds.length === 0 ? (
                    <div className="empty-state">No projects added yet.</div>
                  ) : (
                    formData.projectIds.map((id) => (
                      <span key={id} className="client-tag">
                        {projects.find((p) => p.id === id)?.title || id}
                        <button type="button" onClick={() => handleRemoveProject(id)}>×</button>
                      </span>
                    ))
                  )}
                </div>
                {errors.projectIds && <span className="error-message">{errors.projectIds}</span>}
              </div>
            </div>
          )}
          <div className="form-actions">
            <button type="button" className="btn-secondary" onClick={() => setIsAddModalOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary">
              Add User
            </button>
          </div>
          {submitError && <div className="error-message" style={{ marginTop: '0.75rem' }}>{submitError}</div>}
        </form>
      </Modal>

      <Modal
        isOpen={isEditModalOpen}
        onClose={() => setIsEditModalOpen(false)}
        title="Edit User"
      >
        <form onSubmit={handleUpdateUser} className="form-section">
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="admin-edit-name">Name</label>
              <input
                id="admin-edit-name"
                type="text"
                value={formData.name}
                onChange={(e) => setFormData({ ...formData, name: e.target.value })}
                className={errors.name ? 'error' : ''}
                placeholder="Name"
                required
              />
              {errors.name && <span className="error-message">{errors.name}</span>}
            </div>
          </div>
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="admin-edit-email">Email</label>
              <input
                id="admin-edit-email"
                type="email"
                value={formData.email}
                onChange={(e) => setFormData({ ...formData, email: e.target.value })}
                className={errors.email ? 'error' : ''}
                placeholder="Email"
                required
              />
              {errors.email && <span className="error-message">{errors.email}</span>}
            </div>
          </div>
          <div className="form-row">
            <div className="form-group">
              <label htmlFor="admin-edit-role">Role</label>
              <select
                id="admin-edit-role"
                value={formData.role}
                onChange={(e) =>
                  setFormData({
                    ...formData,
                    role: e.target.value,
                    projectIds: e.target.value === 'Customer' ? formData.projectIds : []
                  })
                }
              >
                <option value="Admin">Admin</option>
                <option value="Worker">Worker</option>
                <option value="Customer">Customer</option>
              </select>
            </div>
          </div>
          {formData.role === 'Customer' && (
            <div className="form-row">
              <div className="form-group">
                <label htmlFor="admin-edit-project">Project*</label>
                <div className="client-select">
                  <select
                    id="admin-edit-project"
                    value={formData.projectToAdd}
                    onChange={(e) => setFormData({ ...formData, projectToAdd: e.target.value })}
                    className={errors.projectIds ? 'error' : ''}
                  >
                    <option value="">Select a project to add</option>
                    {projects.map((project) => (
                      <option key={project.id} value={project.id}>
                        {project.title}
                      </option>
                    ))}
                  </select>
                  <button type="button" className="btn-secondary" onClick={handleAddProject}>
                    Add
                  </button>
                </div>
                <div className="client-tags">
                  {formData.projectIds.length === 0 ? (
                    <div className="empty-state">No projects added yet.</div>
                  ) : (
                    formData.projectIds.map((id) => (
                      <span key={id} className="client-tag">
                        {projects.find((p) => p.id === id)?.title || id}
                        <button type="button" onClick={() => handleRemoveProject(id)}>×</button>
                      </span>
                    ))
                  )}
                </div>
                {errors.projectIds && <span className="error-message">{errors.projectIds}</span>}
              </div>
            </div>
          )}
          <div className="form-actions">
            <button type="button" className="btn-secondary" onClick={() => setIsEditModalOpen(false)}>
              Cancel
            </button>
            <button type="submit" className="btn-primary">
              Save Changes
            </button>
          </div>
          {submitError && <div className="error-message" style={{ marginTop: '0.75rem' }}>{submitError}</div>}
        </form>
      </Modal>

        </>
      )}
    </div>
  )
}

export default Admin
