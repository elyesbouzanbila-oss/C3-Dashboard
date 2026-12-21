import { useSyncExternalStore } from 'react'

export type UserRole = 'admin' | 'viewer'

export interface Session {
  token: string
  username: string
  role: UserRole
}

const STORAGE_KEY = 'k8s-dashboard-session'

function loadSession(): Session | null {
  try {
    const raw = sessionStorage.getItem(STORAGE_KEY)
    if (!raw) return null
    const parsed = JSON.parse(raw) as Partial<Session>
    if (typeof parsed.username !== 'string' || !parsed.username) return null
    if (parsed.role !== 'admin' && parsed.role !== 'viewer') return null
    return {
      token: typeof parsed.token === 'string' ? parsed.token : '',
      username: parsed.username,
      role: parsed.role,
    }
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
  current = session
  try {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify(session))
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
  if (res.status === 401 && getSession()?.token) clearSession()
}

export function useSession(): Session | null {
  return useSyncExternalStore(subscribe, getSession, getSession)
}
