import { useCallback, useEffect, useState } from 'react'
import { useDashboard } from '../context/DashboardContext'
import { Icon, type IconName } from './Icon'
import { useSession, getSession, handleAuthFailure } from '../auth'
import { AccountPanel } from './AccountPanel'

const API_BASE_URL = import.meta.env.VITE_API_URL || ''

interface UserRow {
  username: string
  role: 'admin' | 'viewer'
  builtin: boolean
}

interface RoleInfo {
  label: string
  tag: string
  icon: IconName
  color: string
  can: string[]
}

// What each role is allowed to do. Mirrors the backend rules:
// viewers are read only and cannot reach the Tools tab.
const ROLE_INFO: Record<'admin' | 'viewer', RoleInfo> = {
  admin: {
    label: 'Admin',
    tag: 'Full access',
    icon: 'shield',
    color: 'var(--success)',
    can: [
      'See every tab, including Tools',
      'Run diagnostics',
      'Change cluster resources (namespaces, pools, peers, workloads)',
      'Create and remove user accounts',
    ],
  },
  viewer: {
    label: 'Viewer',
    tag: 'Read only',
    icon: 'eye',
    color: 'var(--info)',
    can: [
      'See Overview, Network and Security',
      'Read data on every dashboard',
      'Cannot change cluster resources',
      'Cannot see the Tools tab',
    ],
  },
}

function getAuthHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  const session = getSession()
  if (session?.token) h['X-Super-User-Token'] = session.token
  return h
}

/** Extract a human-readable message from a FastAPI error response. */
async function extractError(res: Response): Promise<string> {
  const txt = await res.text().catch(() => '')
  try {
    const data = JSON.parse(txt)
    if (data?.detail && Array.isArray(data.detail)) {
      return (data.detail as Array<{ loc?: unknown[]; msg?: string }>)
        .map(d => {
          const field = Array.isArray(d.loc) ? d.loc.slice(1).join('.') : 'field'
          return `${field}: ${d.msg}`
        })
        .filter(Boolean)
        .join('; ') || `Validation error (HTTP ${res.status})`
    }
    if (typeof data?.detail === 'string') return data.detail
    if (typeof data?.message === 'string') return data.message
    return txt || `HTTP ${res.status}`
  } catch {
    return txt || `HTTP ${res.status}`
  }
}

export function UsersPanel() {
  const { refreshSignal } = useDashboard()
  const session = useSession()
  const isAdmin = session?.role === 'admin'

  const [users, setUsers] = useState<UserRow[]>([])
  const [loaded, setLoaded] = useState(false)
  const [accountRefresh, setAccountRefresh] = useState(0)
  const [newUsername, setNewUsername] = useState('')
  const [newUserPassword, setNewUserPassword] = useState('')
  const [newUserRole, setNewUserRole] = useState<'admin' | 'viewer'>('viewer')
  const [userError, setUserError] = useState<string | null>(null)
  const [userNotice, setUserNotice] = useState<string | null>(null)
  const [userBusy, setUserBusy] = useState(false)

  const loadUsers = useCallback(async () => {
    if (getSession()?.role !== 'admin') { setUsers([]); return }
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/users`, { headers: getAuthHeaders() })
      handleAuthFailure(res)
      if (!res.ok) return
      const d = await res.json()
      setUsers(Array.isArray(d.data) ? d.data : [])
    } catch { /* keep the current list */ }
    finally { setLoaded(true) }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadUsers() }, 0)
    return () => window.clearTimeout(timer)
  }, [loadUsers, refreshSignal, isAdmin])

  const handleCreateUser = useCallback(async () => {
    setUserError(null)
    setUserNotice(null)
    const username = newUsername.trim().toLowerCase()
    if (!/^[a-z][a-z0-9_-]{1,31}$/.test(username)) {
      setUserError('Username: 2-32 characters, lowercase letters, digits, - or _, starting with a letter')
      return
    }
    if (newUserPassword.length < 6) {
      setUserError('Password must have at least 6 characters')
      return
    }
    setUserBusy(true)
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/users`, {
        method: 'POST', headers: getAuthHeaders(),
        body: JSON.stringify({ username, password: newUserPassword, role: newUserRole }),
      })
      handleAuthFailure(res)
      if (!res.ok) { setUserError(await extractError(res)); return }
      setNewUsername(''); setNewUserPassword(''); setNewUserRole('viewer')
      setUserNotice(`Account "${username}" created with the ${ROLE_INFO[newUserRole].label} role.`)
      setAccountRefresh(n => n + 1)
      await loadUsers()
    } catch (e) {
      setUserError(e instanceof Error ? e.message : 'Network error')
    } finally { setUserBusy(false) }
  }, [newUsername, newUserPassword, newUserRole, loadUsers])

  const handleDeleteUser = useCallback(async (username: string) => {
    setUserError(null)
    setUserNotice(null)
    setUserBusy(true)
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/users/${encodeURIComponent(username)}`, {
        method: 'DELETE', headers: getAuthHeaders(),
      })
      handleAuthFailure(res)
      if (!res.ok) { setUserError(await extractError(res)); return }
      setUserNotice(`Account "${username}" removed.`)
      setAccountRefresh(n => n + 1)
      await loadUsers()
    } catch (e) {
      setUserError(e instanceof Error ? e.message : 'Network error')
    } finally { setUserBusy(false) }
  }, [loadUsers])

  const handleRoleChange = useCallback(async (username: string, role: 'admin' | 'viewer') => {
    setUserError(null)
    setUserNotice(null)
    setUserBusy(true)
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/auth/users/${encodeURIComponent(username)}/role`,
        { method: 'PATCH', headers: getAuthHeaders(), body: JSON.stringify({ role }) },
      )
      handleAuthFailure(res)
      if (!res.ok) { setUserError(await extractError(res)); return }
      setUserNotice(`Account "${username}" role changed to ${ROLE_INFO[role].label}.`)
      setAccountRefresh(n => n + 1)
      await loadUsers()
    } catch (e) {
      setUserError(e instanceof Error ? e.message : 'Network error')
    } finally { setUserBusy(false) }
  }, [loadUsers])

  if (!isAdmin) {
    return (
      <div className="section users-panel">
        <h2>User Accounts</h2>
        <div className="users-note">
          <Icon name="lock" size={13} />
          <span>Only an admin account can view and manage user accounts. You can still manage your own sessions and password below.</span>
        </div>
        <AccountPanel refreshSignal={(refreshSignal ?? 0) + accountRefresh} />
      </div>
    )
  }

  return (
    <div className="section users-panel">
      <div className="users-head">
        <div>
          <h2>User Accounts</h2>
          <p className="users-subtitle">Create accounts for your team and choose what each account can do.</p>
        </div>
        <span className="users-count">{users.length} {users.length === 1 ? 'account' : 'accounts'}</span>
      </div>

      {/* ── What each role can do ── */}
      <div className="users-roles">
        {(['admin', 'viewer'] as const).map(role => {
          const info = ROLE_INFO[role]
          return (
            <div key={role} className={`users-role-card ${role}`}>
              <div className="users-role-head">
                <span className="users-role-icon" style={{ color: info.color }}>
                  <Icon name={info.icon} size={16} />
                </span>
                <span className="users-role-name">{info.label}</span>
                <span className={`users-role-tag ${role}`}>{info.tag}</span>
              </div>
              <ul className="users-role-list">
                {info.can.map(line => (
                  <li key={line}>
                    <Icon name={role === 'admin' ? 'check' : 'circle'} size={11} />
                    <span>{line}</span>
                  </li>
                ))}
              </ul>
            </div>
          )
        })}
      </div>

      {/* ── Accounts table ── */}
      <div className="users-block">
        <div className="users-block-head">
          <h3>Accounts</h3>
        </div>
        <div className="storage-table-wrapper">
          <table className="storage-table">
            <thead>
              <tr><th>User</th><th>Role</th><th>Privileges</th><th>Type</th><th>Actions</th></tr>
            </thead>
            <tbody>
              {users.length === 0 ? (
                <tr>
                  <td colSpan={5} style={{ textAlign: 'center', color: 'var(--text-tertiary)' }}>
                    {loaded ? 'No accounts found.' : 'Loading accounts...'}
                  </td>
                </tr>
              ) : users.map(u => (
                <tr key={u.username}>
                  <td className="cell-mono">{u.username}</td>
                  <td>
                    {u.builtin || u.username === session?.username ? (
                      u.role === 'admin'
                        ? <span className="badge badge-success">Admin</span>
                        : <span className="badge badge-muted">Viewer</span>
                    ) : (
                      <select
                        className="users-input users-role-select"
                        value={u.role}
                        disabled={userBusy}
                        onChange={e => handleRoleChange(u.username, e.target.value === 'admin' ? 'admin' : 'viewer')}
                        aria-label={`Role for ${u.username}`}
                        title={`Change role for ${u.username}`}
                      >
                        <option value="viewer">Viewer</option>
                        <option value="admin">Admin</option>
                      </select>
                    )}
                  </td>
                  <td className="users-priv">{u.role === 'admin' ? 'Read, write, manage users' : 'Read only, no Tools access'}</td>
                  <td>{u.builtin ? <span className="badge badge-muted">Built-in</span> : 'Custom'}</td>
                  <td>
                    {u.builtin ? (
                      <span className="users-muted">Cannot remove</span>
                    ) : u.username === session?.username ? (
                      <span className="users-muted">Signed in</span>
                    ) : (
                      <button
                        className="refresh-btn users-remove-btn"
                        disabled={userBusy}
                        onClick={() => handleDeleteUser(u.username)}
                        title={`Remove user ${u.username}`}
                      >
                        <Icon name="trash-2" size={13} />
                        <span>Remove</span>
                      </button>
                    )}
                  </td>
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      </div>

      {/* ── Sessions & own password ── */}
      <AccountPanel refreshSignal={(refreshSignal ?? 0) + accountRefresh} />

      {/* ── Create account ── */}
      <div className="users-block">
        <div className="users-block-head">
          <h3>Create Account</h3>
          <p className="users-block-sub">The new account can sign in at once with this username and password.</p>
        </div>
        <div className="users-form-row">
          <div className="users-form-group users-form-grow">
            <label className="users-form-label" htmlFor="user-new-name">Username</label>
            <input id="user-new-name" className="users-input" value={newUsername} onChange={e => setNewUsername(e.target.value)} placeholder="e.g. alice" autoComplete="off" />
          </div>
          <div className="users-form-group users-form-grow">
            <label className="users-form-label" htmlFor="user-new-password">Password</label>
            <input id="user-new-password" className="users-input" type="password" value={newUserPassword} onChange={e => setNewUserPassword(e.target.value)} placeholder="At least 6 characters" autoComplete="new-password" />
          </div>
          <div className="users-form-group users-form-role">
            <label className="users-form-label" htmlFor="user-new-role">Role</label>
            <select id="user-new-role" className="users-input" value={newUserRole} onChange={e => setNewUserRole(e.target.value === 'admin' ? 'admin' : 'viewer')}>
              <option value="viewer">Viewer (read only)</option>
              <option value="admin">Admin (read + write)</option>
            </select>
          </div>
        </div>
        <div className="users-form-foot">
          <div className="users-form-msg">
            {userError && <div className="users-error" role="alert">{userError}</div>}
            {userNotice && <div className="users-notice" role="status"><Icon name="check" size={13} /><span>{userNotice}</span></div>}
          </div>
          <button
            className="refresh-btn users-create-btn"
            onClick={handleCreateUser}
            disabled={userBusy || !newUsername.trim() || !newUserPassword}
          >
            <Icon name="plus" size={14} />
            <span>{userBusy ? 'Working...' : 'Create Account'}</span>
          </button>
        </div>
      </div>

      <style>{`
        .users-panel h2 { margin: 0; }
        .users-head { display: flex; justify-content: space-between; align-items: flex-start; gap: 16px; margin-bottom: 18px; }
        .users-subtitle { margin: 6px 0 0; font-size: 13px; color: var(--text-secondary); }
        .users-count { flex-shrink: 0; font-size: 12px; color: var(--text-secondary); background: var(--surface); border: 1px solid var(--border); border-radius: 999px; padding: 4px 12px; }
        .users-note { display: flex; align-items: center; gap: 8px; margin-top: 14px; padding: 10px 14px; font-size: 13px; color: var(--text-secondary); background: rgba(var(--info-rgb), 0.06); border: 1px solid rgba(var(--info-rgb), 0.15); border-radius: var(--radius); }
        .users-roles { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 12px; margin-bottom: 20px; }
        .users-role-card { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 14px 16px; }
        .users-role-card.admin { border-color: rgba(var(--success-rgb), 0.3); }
        .users-role-card.viewer { border-color: rgba(var(--info-rgb), 0.25); }
        .users-role-head { display: flex; align-items: center; gap: 8px; margin-bottom: 10px; }
        .users-role-icon { display: inline-flex; }
        .users-role-name { font-size: 14px; font-weight: 600; color: var(--text); }
        .users-role-tag { margin-left: auto; font-size: 11px; font-weight: 600; padding: 2px 8px; border-radius: 4px; }
        .users-role-tag.admin { color: var(--success); background: rgba(var(--success-rgb), 0.12); }
        .users-role-tag.viewer { color: var(--info); background: rgba(var(--info-rgb), 0.12); }
        .users-role-list { list-style: none; margin: 0; padding: 0; display: flex; flex-direction: column; gap: 6px; }
        .users-role-list li { display: flex; align-items: flex-start; gap: 8px; font-size: 12.5px; color: var(--text-secondary); line-height: 1.4; }
        .users-role-list li svg { flex-shrink: 0; margin-top: 3px; color: var(--text-tertiary); }
        .users-role-card.admin .users-role-list li svg { color: var(--success); }
        .users-block { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 16px; margin-bottom: 16px; }
        .users-block-head { margin-bottom: 12px; }
        .users-block-head h3 { margin: 0; font-size: 15px; font-weight: 600; color: var(--text); }
        .users-block-sub { margin: 4px 0 0; font-size: 12.5px; color: var(--text-secondary); }
        .users-priv { font-size: 12.5px; color: var(--text-secondary); }
        .users-panel .badge, .users-muted { white-space: nowrap; }
        .users-muted { color: var(--text-tertiary); font-size: 12px; }
        .users-remove-btn { padding: 4px 10px; color: var(--danger); border-color: rgba(var(--danger-rgb), 0.4); }
        .users-form-row { display: flex; gap: 12px; }
        .users-form-grow { flex: 1; }
        .users-form-role { width: 190px; }
        .users-form-group { margin-bottom: 12px; }
        .users-form-label { display: block; font-size: 11px; font-weight: 600; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 0.4px; margin-bottom: 6px; }
        .users-input { width: 100%; padding: 9px 12px; background-color: var(--bg); border: 1px solid var(--border); border-radius: var(--radius); color: var(--text); font-size: 13px; font-family: inherit; transition: border-color 0.2s ease, box-shadow 0.2s ease; }
        .users-input:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 1px rgba(var(--info-rgb), 0.3); }
        .users-role-select { width: auto; min-width: 108px; padding: 5px 8px; font-size: 12px; cursor: pointer; }
        .users-panel .account-panel { margin-bottom: 16px; }
        .users-form-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        .users-form-msg { flex: 1; min-width: 0; }
        .users-error { background: rgba(var(--danger-rgb), 0.1); border: 1px solid rgba(var(--danger-rgb), 0.3); border-radius: var(--radius); padding: 9px 12px; font-size: 13px; color: var(--danger); }
        .users-notice { display: flex; align-items: center; gap: 8px; background: rgba(var(--success-rgb), 0.08); border: 1px solid rgba(var(--success-rgb), 0.25); border-radius: var(--radius); padding: 9px 12px; font-size: 13px; color: var(--success); }
        .users-create-btn { flex-shrink: 0; background-color: var(--primary); color: var(--on-primary); border-color: var(--primary); }
        .users-create-btn:disabled { opacity: 0.55; cursor: not-allowed; }
        @media (max-width: 760px) {
          .users-roles { grid-template-columns: 1fr; }
          .users-form-row { flex-direction: column; gap: 0; }
          .users-form-role { width: 100%; }
          .users-form-foot { flex-direction: column; align-items: stretch; }
        }
      `}</style>
    </div>
  )
}
