import { useCallback, useEffect, useState } from 'react'
import {
  clearSession,
  getSession,
  handleAuthFailure,
  saveSession,
  useSession,
} from '../auth'
import type { ActiveSession } from '../types'
import { Icon } from './Icon'

const API_BASE_URL = import.meta.env.VITE_API_URL || ''
const BUILTIN_USER = 'super-user'

interface AccountPanelProps {
  /** Optional bump so parent actions (role change, deletion) refresh sessions. */
  refreshSignal?: number
}

function getAuthHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  const session = getSession()
  if (session?.token) h['X-Super-User-Token'] = session.token
  return h
}

async function extractError(res: Response): Promise<string> {
  const txt = await res.text().catch(() => '')
  try {
    const data = JSON.parse(txt)
    if (typeof data?.detail === 'string') return data.detail
    if (data?.detail && Array.isArray(data.detail)) {
      return (data.detail as Array<{ loc?: unknown[]; msg?: string }>)
        .map(d => d.msg || 'Invalid value')
        .filter(Boolean)
        .join('; ') || `Validation error (HTTP ${res.status})`
    }
    if (typeof data?.message === 'string') return data.message
    return txt || `HTTP ${res.status}`
  } catch {
    return txt || `HTTP ${res.status}`
  }
}

function formatClock(epochSeconds: number): string {
  if (!Number.isFinite(epochSeconds)) return '-'
  return new Date(epochSeconds * 1000).toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function formatRemaining(expiresAt: number, nowMs: number): string {
  const left = Math.max(0, Math.ceil(expiresAt - nowMs / 1000))
  const m = Math.floor(left / 60)
  const s = left % 60
  return `${m}:${String(s).padStart(2, '0')}`
}

export function AccountPanel({ refreshSignal = 0 }: AccountPanelProps) {
  const session = useSession()
  const isBuiltinSuperUser = session?.username === BUILTIN_USER

  // ── Active sessions ──────────────────────────────────────────
  const [sessions, setSessions] = useState<ActiveSession[]>([])
  const [sessionsLoaded, setSessionsLoaded] = useState(false)
  const [sessionsError, setSessionsError] = useState<string | null>(null)
  const [sessionsNotice, setSessionsNotice] = useState<string | null>(null)
  const [revokingId, setRevokingId] = useState<string | null>(null)
  const [nowMs, setNowMs] = useState(() => Date.now())

  useEffect(() => {
    const timer = setInterval(() => setNowMs(Date.now()), 1000)
    return () => clearInterval(timer)
  }, [])

  const loadSessions = useCallback(async () => {
    const currentSession = getSession()
    if (!currentSession?.token) {
      setSessions([])
      setSessionsLoaded(true)
      return
    }
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/sessions`, {
        headers: getAuthHeaders(),
      })
      handleAuthFailure(res)
      if (!res.ok) {
        setSessionsError(await extractError(res))
        return
      }
      const d = await res.json().catch(() => ({}))
      setSessionsError(null)
      setSessions(Array.isArray(d.data) ? (d.data as ActiveSession[]) : [])
    } catch {
      setSessionsError('Cannot reach the backend to load active sessions.')
    } finally {
      setSessionsLoaded(true)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => { void loadSessions() }, 0)
    return () => window.clearTimeout(timer)
  }, [loadSessions, refreshSignal])

  const handleRevoke = useCallback(async (target: ActiveSession) => {
    setSessionsError(null)
    setSessionsNotice(null)
    setRevokingId(target.id)
    try {
      const res = await fetch(
        `${API_BASE_URL}/api/auth/sessions/${encodeURIComponent(target.id)}`,
        { method: 'DELETE', headers: getAuthHeaders() },
      )
      handleAuthFailure(res)
      if (!res.ok) {
        setSessionsError(await extractError(res))
        return
      }
      if (target.current) {
        // Revoking the session this tab is using signs it out immediately.
        clearSession()
        return
      }
      setSessionsNotice(`Session for "${target.username}" revoked.`)
      await loadSessions()
    } catch {
      setSessionsError('Cannot reach the backend to revoke the session.')
    } finally {
      setRevokingId(null)
    }
  }, [loadSessions])

  // ── Change own password ──────────────────────────────────────
  const [currentPassword, setCurrentPassword] = useState('')
  const [newPassword, setNewPassword] = useState('')
  const [confirmPassword, setConfirmPassword] = useState('')
  const [passwordBusy, setPasswordBusy] = useState(false)
  const [passwordError, setPasswordError] = useState<string | null>(null)
  const [passwordNotice, setPasswordNotice] = useState<string | null>(null)

  const handleChangePassword = useCallback(async (e: React.FormEvent) => {
    e.preventDefault()
    setPasswordError(null)
    setPasswordNotice(null)
    if (!currentPassword) {
      setPasswordError('Enter your current password.')
      return
    }
    if (newPassword.length < 6) {
      setPasswordError('New password must have at least 6 characters.')
      return
    }
    if (newPassword === currentPassword) {
      setPasswordError('New password must be different from the current password.')
      return
    }
    if (newPassword !== confirmPassword) {
      setPasswordError('New password and confirmation do not match.')
      return
    }
    setPasswordBusy(true)
    try {
      const res = await fetch(`${API_BASE_URL}/api/auth/change-password`, {
        method: 'POST',
        headers: getAuthHeaders(),
        body: JSON.stringify({
          current_password: currentPassword,
          new_password: newPassword,
        }),
      })
      handleAuthFailure(res)
      const body = await res.json().catch(() => ({}))
      if (!res.ok) {
        setPasswordError(
          typeof body.detail === 'string'
            ? body.detail
            : await extractError(new Response(JSON.stringify(body), { status: res.status })),
        )
        return
      }
      const data = body.data || {}
      const existing = getSession()
      if (typeof data.token === 'string' && data.token) {
        const nextRole = data.role === 'admin' || data.role === 'viewer'
          ? data.role
          : (existing?.role || 'viewer')
        saveSession({
          token: data.token,
          username: typeof data.username === 'string' && data.username
            ? data.username
            : (existing?.username || session?.username || ''),
          role: nextRole,
          ...(typeof data.expires_at === 'number' ? { expiresAt: data.expires_at } : {}),
        })
      }
      setCurrentPassword('')
      setNewPassword('')
      setConfirmPassword('')
      setPasswordNotice('Password changed. Other sessions were signed out and a fresh 15-minute session was issued.')
      await loadSessions()
    } catch {
      setPasswordError('Cannot reach the backend to change the password.')
    } finally {
      setPasswordBusy(false)
    }
  }, [currentPassword, newPassword, confirmPassword, loadSessions, session])

  return (
    <div className="account-panel">
      {/* ── Active sessions ── */}
      <div className="users-block account-block">
        <div className="users-block-head">
          <h3>Active Sessions</h3>
          <p className="users-block-sub">
            Signed-in sessions expire automatically after 15 minutes. Revoking a session signs that device out immediately.
          </p>
        </div>

        {sessionsError && <div className="users-error account-msg" role="alert">{sessionsError}</div>}
        {sessionsNotice && (
          <div className="users-notice account-msg" role="status">
            <Icon name="check" size={13} />
            <span>{sessionsNotice}</span>
          </div>
        )}

        {!sessionsLoaded && sessions.length === 0 ? (
          <div className="account-muted">Loading sessions...</div>
        ) : sessions.length === 0 ? (
          <div className="account-muted">No active sessions.</div>
        ) : (
          <div className="storage-table-wrapper">
            <table className="storage-table account-sessions-table">
              <thead>
                <tr>
                  <th>User</th>
                  <th>Role</th>
                  <th>IP</th>
                  <th>Signed in</th>
                  <th>Expires</th>
                  <th>Actions</th>
                </tr>
              </thead>
              <tbody>
                {sessions.map(s => (
                  <tr key={s.id}>
                    <td className="cell-mono">
                      {s.username}
                      {s.current && <span className="badge badge-success account-current-badge">This device</span>}
                    </td>
                    <td>
                      {s.role === 'admin'
                        ? <span className="badge badge-success">Admin</span>
                        : <span className="badge badge-muted">Viewer</span>}
                    </td>
                    <td className="cell-mono">{s.ip || '-'}</td>
                    <td>{formatClock(s.created_at)}</td>
                    <td className="cell-mono" title={new Date(s.expires_at * 1000).toLocaleString()}>
                      {formatRemaining(s.expires_at, nowMs)} left
                    </td>
                    <td>
                      <button
                        type="button"
                        className="refresh-btn account-revoke-btn"
                        disabled={revokingId === s.id}
                        onClick={() => handleRevoke(s)}
                        aria-label={`Revoke session for ${s.username}${s.current ? ' (this device)' : ''}`}
                      >
                        <Icon name="x" size={12} />
                        <span>{revokingId === s.id ? 'Revoking...' : 'Revoke'}</span>
                      </button>
                    </td>
                  </tr>
                ))}
              </tbody>
            </table>
          </div>
        )}
      </div>

      {/* ── Change own password ── */}
      <div className="users-block account-block">
        <div className="users-block-head">
          <h3>Change Password</h3>
          <p className="users-block-sub">
            Changing your password signs out your other sessions and issues a fresh 15-minute session for this device.
          </p>
        </div>

        {isBuiltinSuperUser ? (
          <div className="account-note">
            <Icon name="lock" size={13} />
            <span>The built-in super-user password is configured via SUPER_USER_PASSWORD and cannot be changed here.</span>
          </div>
        ) : (
          <form className="account-password-form" onSubmit={handleChangePassword}>
            <div className="account-form-row">
              <div className="account-form-group">
                <label className="users-form-label" htmlFor="account-current-password">Current password</label>
                <input
                  id="account-current-password"
                  className="users-input"
                  type="password"
                  value={currentPassword}
                  onChange={e => setCurrentPassword(e.target.value)}
                  autoComplete="current-password"
                  placeholder="Current password"
                  disabled={passwordBusy}
                />
              </div>
              <div className="account-form-group">
                <label className="users-form-label" htmlFor="account-new-password">New password</label>
                <input
                  id="account-new-password"
                  className="users-input"
                  type="password"
                  value={newPassword}
                  onChange={e => setNewPassword(e.target.value)}
                  autoComplete="new-password"
                  placeholder="At least 6 characters"
                  disabled={passwordBusy}
                />
              </div>
              <div className="account-form-group">
                <label className="users-form-label" htmlFor="account-confirm-password">Confirm new password</label>
                <input
                  id="account-confirm-password"
                  className="users-input"
                  type="password"
                  value={confirmPassword}
                  onChange={e => setConfirmPassword(e.target.value)}
                  autoComplete="new-password"
                  placeholder="Repeat new password"
                  disabled={passwordBusy}
                />
              </div>
            </div>
            <div className="account-form-foot">
              <div className="account-form-msg">
                {passwordError && <div className="users-error" role="alert">{passwordError}</div>}
                {passwordNotice && (
                  <div className="users-notice" role="status">
                    <Icon name="check" size={13} />
                    <span>{passwordNotice}</span>
                  </div>
                )}
              </div>
              <button
                type="submit"
                className="refresh-btn account-password-btn"
                disabled={passwordBusy || !currentPassword || !newPassword || !confirmPassword}
              >
                <Icon name="lock" size={13} />
                <span>{passwordBusy ? 'Changing...' : 'Change Password'}</span>
              </button>
            </div>
          </form>
        )}
      </div>

      <style>{`
        .account-panel { display: flex; flex-direction: column; gap: 16px; }
        .account-block { background: var(--surface); border: 1px solid var(--border); border-radius: var(--radius-lg); padding: 16px; }
        .account-panel .users-block-head { margin-bottom: 12px; }
        .account-panel .users-block-head h3 { margin: 0; font-size: 15px; font-weight: 600; color: var(--text); }
        .account-panel .users-block-sub { margin: 4px 0 0; font-size: 12.5px; color: var(--text-secondary); }
        .account-msg { margin-bottom: 10px; }
        .account-muted { font-size: 13px; color: var(--text-tertiary); padding: 8px 0; }
        .account-current-badge { margin-left: 8px; }
        .account-revoke-btn { padding: 4px 10px; color: var(--danger); border-color: rgba(var(--danger-rgb), 0.4); white-space: nowrap; }
        .account-revoke-btn:disabled { opacity: 0.55; cursor: not-allowed; }
        .account-note { display: flex; align-items: center; gap: 8px; padding: 10px 12px; font-size: 13px; color: var(--text-secondary); background: rgba(var(--info-rgb), 0.06); border: 1px solid rgba(var(--info-rgb), 0.15); border-radius: var(--radius); }
        .account-form-row { display: flex; gap: 12px; }
        .account-form-group { flex: 1; min-width: 0; margin-bottom: 12px; }
        .account-form-group .users-form-label { display: block; font-size: 11px; font-weight: 600; color: var(--text-secondary); text-transform: uppercase; letter-spacing: 0.4px; margin-bottom: 6px; }
        .account-form-group .users-input { width: 100%; padding: 9px 12px; background-color: var(--bg); border: 1px solid var(--border); border-radius: var(--radius); color: var(--text); font-size: 13px; font-family: inherit; box-sizing: border-box; transition: border-color 0.2s ease, box-shadow 0.2s ease; }
        .account-form-group .users-input:focus { outline: none; border-color: var(--primary); box-shadow: 0 0 0 1px rgba(var(--info-rgb), 0.3); }
        .account-form-foot { display: flex; align-items: center; justify-content: space-between; gap: 12px; }
        .account-form-msg { flex: 1; min-width: 0; }
        .account-panel .users-error { background: rgba(var(--danger-rgb), 0.1); border: 1px solid rgba(var(--danger-rgb), 0.3); border-radius: var(--radius); padding: 9px 12px; font-size: 13px; color: var(--danger); }
        .account-panel .users-notice { display: flex; align-items: center; gap: 8px; background: rgba(var(--success-rgb), 0.08); border: 1px solid rgba(var(--success-rgb), 0.25); border-radius: var(--radius); padding: 9px 12px; font-size: 13px; color: var(--success); }
        .account-password-btn { flex-shrink: 0; background-color: var(--primary); color: var(--on-primary); border-color: var(--primary); }
        .account-password-btn:disabled { opacity: 0.55; cursor: not-allowed; }
        @media (max-width: 760px) {
          .account-form-row { flex-direction: column; gap: 0; }
          .account-form-foot { flex-direction: column; align-items: stretch; }
        }
      `}</style>
    </div>
  )
}
