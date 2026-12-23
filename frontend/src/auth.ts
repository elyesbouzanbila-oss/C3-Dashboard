import { useSyncExternalStore } from 'react'

export type UserRole = 'admin' | 'viewer'

export interface Session {
  token: string
  username: string
  role: UserRole
  /** Token expiry as Unix epoch seconds (derived from the signed token). */
  expiresAt?: number
}

const STORAGE_KEY = 'k8s-dashboard-session'

/** Decode the `exp` claim from a backend token WITHOUT trusting it for auth.
 * Used only to drive the local session-expiry countdown; the backend still
 * verifies the signature on every request. */
export function getTokenExpiresAt(token: string): number | undefined {
  try {
    const payloadB64 = token.split('.')[0]
    if (!payloadB64) return undefined
    const base64 = payloadB64.replace(/-/g, '+').replace(/_/g, '/')
    const padded = base64 + '='.repeat((4 - (base64.length % 4)) % 4)
    const claims = JSON.parse(atob(padded)) as { exp?: unknown }
    const exp = typeof claims?.exp === 'number' ? claims.exp : Number(claims?.exp)
    return Number.isFinite(exp) && exp > 0 ? Math.floor(exp) : undefined
  } catch {
    return undefined
  }
}

function isExpired(expiresAt: number | undefined, nowMs = Date.now()): boolean {
  return expiresAt !== undefined && expiresAt * 1000 <= nowMs
}

function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Session>
    // The signed token is the only credential. Never restore a role from
    // storage: the server confirms the live role through /api/auth/me, and
    // until then the session is treated as read-only.
    if (typeof parsed.token !== 'string' || !parsed.token) return null
    if (typeof parsed.username !== 'string' || !parsed.username) return null
    const expiresAt = typeof parsed.expiresAt === 'number' && Number.isFinite(parsed.expiresAt)
      ? parsed.expiresAt
      : getTokenExpiresAt(parsed.token)
    if (isExpired(expiresAt)) return null
    const restored: Session = { token: parsed.token, username: parsed.username, role: 'viewer' }
    if (expiresAt !== undefined) restored.expiresAt = expiresAt
    return restored
  } catch {
    return null
  }
}

let current: Session | null = loadSession()
const listeners = new Set<() => void>()

function emit() {
  listeners.forEach(fn => fn())
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => { listeners.delete(fn) }
}

export function getSession(): Session | null {
  return current
}

export function saveSession(session: Session) {
  const expiresAt = session.expiresAt ?? getTokenExpiresAt(session.token)
  current = expiresAt !== undefined ? { ...session, expiresAt } : session
  try {
    // Persist only the verifiable fields. The role stays in memory and is
    // re-read from the backend on every page load.
    const persisted: Record<string, unknown> = {
      token: session.token,
      username: session.username,
    }
    if (expiresAt !== undefined) persisted.expiresAt = expiresAt
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(persisted))
  } catch {
    // Storage can be unavailable (private mode); the session still lives in memory.
  }
  emit()
}

export function clearSession() {
  current = null
  try {
    sessionStorage.removeItem(STORAGE_KEY)
  } catch {
    // Ignore unavailable storage.
  }
  emit()
}

/** Sign out when an authenticated call reports an invalid or expired session. */
export function handleAuthFailure(res: Response) {
  if (res.status === 401 && getSession()) clearSession()
}

/** Seconds left before the session token expires, or null when unknown. */
export function getSessionSecondsRemaining(
  session: Session | null | undefined,
  nowMs: number = Date.now(),
): number | null {
  if (!session) return null
  const expiresAt = session.expiresAt ?? getTokenExpiresAt(session.token)
  if (expiresAt === undefined) return null
  return Math.max(0, Math.ceil(expiresAt - nowMs / 1000))
}

export function useSession(): Session | null {
  return useSyncExternalStore(subscribe, getSession, getSession)
}
