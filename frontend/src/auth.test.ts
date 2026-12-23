import { afterEach, describe, expect, it, vi } from 'vitest'

const STORAGE_KEY = 'k8s-dashboard-session'

async function loadAuthModule() {
  vi.resetModules()
  return import('./auth')
}

afterEach(() => {
  sessionStorage.clear()
  vi.resetModules()
})

function makeToken(payload: Record<string, unknown>): string {
  const b64 = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return `${b64}.signature`
}

describe('session storage hardening', () => {
  it('rejects a stored session that has no token', async () => {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ token: '', username: 'mallory', role: 'admin' }),
    )
    const auth = await loadAuthModule()
    expect(auth.getSession()).toBeNull()
  })

  it('ignores a role tampered in storage and starts as viewer', async () => {
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({ token: 'signed-token', username: 'mallory', role: 'admin' }),
    )
    const auth = await loadAuthModule()
    expect(auth.getSession()).toEqual({
      token: 'signed-token',
      username: 'mallory',
      role: 'viewer',
    })
  })

  it('does not persist the role', async () => {
    const auth = await loadAuthModule()
    auth.saveSession({ token: 'signed-token', username: 'alice', role: 'admin' })
    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '{}')).toEqual({
      token: 'signed-token',
      username: 'alice',
    })
    expect(auth.getSession()?.role).toBe('admin')
  })

  it('clears the session on a 401 response', async () => {
    const auth = await loadAuthModule()
    auth.saveSession({ token: 'signed-token', username: 'alice', role: 'viewer' })
    auth.handleAuthFailure(new Response(null, { status: 401 }))
    expect(auth.getSession()).toBeNull()
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull()
  })
})

describe('session expiry countdown', () => {
  it('decodes the exp claim from the signed token payload', async () => {
    const auth = await loadAuthModule()
    const exp = Math.floor(Date.now() / 1000) + 900
    expect(auth.getTokenExpiresAt(makeToken({ sub: 'alice', exp }))).toBe(exp)
    expect(auth.getTokenExpiresAt('not-a-token')).toBeUndefined()
    expect(auth.getTokenExpiresAt('')).toBeUndefined()
  })

  it('derives expiresAt from the token when saving a session', async () => {
    const auth = await loadAuthModule()
    const exp = Math.floor(Date.now() / 1000) + 600
    auth.saveSession({
      token: makeToken({ sub: 'alice', exp }),
      username: 'alice',
      role: 'viewer',
    })
    expect(auth.getSession()?.expiresAt).toBe(exp)
    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEY) || '{}')).toEqual({
      token: makeToken({ sub: 'alice', exp }),
      username: 'alice',
      expiresAt: exp,
    })
  })

  it('rejects an expired stored session when loading the page', async () => {
    const expiredExp = Math.floor(Date.now() / 1000) - 5
    sessionStorage.setItem(
      STORAGE_KEY,
      JSON.stringify({
        token: makeToken({ sub: 'alice', exp: expiredExp }),
        username: 'alice',
      }),
    )
    const auth = await loadAuthModule()
    expect(auth.getSession()).toBeNull()
  })

  it('restores a live session with its expiry', async () => {
    const exp = Math.floor(Date.now() / 1000) + 120
    const token = makeToken({ sub: 'alice', exp })
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ token, username: 'alice' }))
    const auth = await loadAuthModule()
    expect(auth.getSession()).toEqual({
      token,
      username: 'alice',
      role: 'viewer',
      expiresAt: exp,
    })
  })

  it('computes whole seconds remaining and clamps past expiry to zero', async () => {
    const auth = await loadAuthModule()
    const nowMs = 1_700_000_000_000
    const session = {
      token: 'tok',
      username: 'alice',
      role: 'viewer' as const,
      expiresAt: 1_700_000_090,
    }
    expect(auth.getSessionSecondsRemaining(session, nowMs)).toBe(90)
    expect(auth.getSessionSecondsRemaining(session, nowMs + 120_000)).toBe(0)
    expect(auth.getSessionSecondsRemaining(null, nowMs)).toBeNull()
  })
})
