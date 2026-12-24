import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { AccountPanel } from './AccountPanel'
import { clearSession, getSession, saveSession } from '../auth'

const NOW = Math.floor(Date.now() / 1000)

function makeToken(payload: Record<string, unknown>): string {
  const b64 = btoa(JSON.stringify(payload))
    .replace(/\+/g, '-')
    .replace(/\//g, '_')
    .replace(/=+$/, '')
  return `${b64}.signature`
}

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

const ADMIN_SESSION = {
  id: 'sess-self',
  username: 'alice',
  role: 'admin',
  ip: '10.0.0.5',
  created_at: NOW - 30,
  expires_at: NOW + 600,
  last_seen: NOW,
  current: true,
}

const VIEWER_SESSION = {
  id: 'sess-other',
  username: 'bob',
  role: 'viewer',
  ip: '10.0.0.9',
  created_at: NOW - 120,
  expires_at: NOW + 480,
  last_seen: NOW,
  current: false,
}

beforeEach(() => {
  clearSession()
  saveSession({
    token: makeToken({ sub: 'alice', exp: NOW + 900 }),
    username: 'alice',
    role: 'admin',
  })
})

afterEach(() => {
  clearSession()
  vi.unstubAllGlobals()
})

describe('AccountPanel', () => {
  it('lists active sessions with role, IP and expiry countdown', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ status: 'success', data: [ADMIN_SESSION, VIEWER_SESSION] }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<AccountPanel />)

    expect(await screen.findByText('bob')).toBeInTheDocument()
    expect(screen.getByText('alice')).toBeInTheDocument()
    expect(screen.getByText('This device')).toBeInTheDocument()
    expect(screen.getByText('10.0.0.5')).toBeInTheDocument()
    expect(screen.getByText('10.0.0.9')).toBeInTheDocument()
    expect(screen.getAllByText(/left$/).length).toBe(2)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/auth/sessions')
    expect((init as RequestInit).headers).toMatchObject({
      'X-Super-User-Token': getSession()?.token,
    })
  })

  it('revokes another session and reloads the list', async () => {
    const fetchMock = vi.fn().mockImplementation((_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        return Promise.resolve(jsonResponse({ status: 'success', data: { id: 'sess-other', revoked: true } }))
      }
      return Promise.resolve(jsonResponse({ status: 'success', data: [ADMIN_SESSION, VIEWER_SESSION] }))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<AccountPanel />)
    const revokeBtn = await screen.findByRole('button', { name: 'Revoke session for bob' })
    fireEvent.click(revokeBtn)

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/sessions/sess-other',
        expect.objectContaining({ method: 'DELETE' }),
      )
    })
    const deleteCall = fetchMock.mock.calls.find(
      ([, init]) => (init as RequestInit | undefined)?.method === 'DELETE',
    )
    expect((deleteCall?.[1] as RequestInit).headers).toMatchObject({
      'X-Super-User-Token': getSession()?.token,
    })
    expect(await screen.findByText('Session for "bob" revoked.')).toBeInTheDocument()
    // Initial load + reload after revoke.
    expect(fetchMock.mock.calls.filter(([, init]) => !(init as RequestInit | undefined)?.method).length).toBe(2)
  })

  it('validates and submits a password change, storing the fresh token and expiry', async () => {
    const newToken = makeToken({ sub: 'alice', exp: NOW + 1800 })
    const newExpiry = NOW + 1800
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/auth/change-password' && init?.method === 'POST') {
        return Promise.resolve(
          jsonResponse({
            status: 'success',
            data: { username: 'alice', role: 'admin', token: newToken, expires_at: newExpiry },
          }),
        )
      }
      return Promise.resolve(jsonResponse({ status: 'success', data: [ADMIN_SESSION] }))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<AccountPanel />)
    await screen.findByText('alice')

    const current = screen.getByLabelText('Current password')
    const next = screen.getByLabelText('New password')
    const confirm = screen.getByLabelText('Confirm new password')

    // Mismatched confirmation is rejected client-side.
    fireEvent.change(current, { target: { value: 'old-password' } })
    fireEvent.change(next, { target: { value: 'new-password' } })
    fireEvent.change(confirm, { target: { value: 'different-password' } })
    fireEvent.click(screen.getByRole('button', { name: /Change Password/i }))
    expect(await screen.findByText('New password and confirmation do not match.')).toBeInTheDocument()
    expect(fetchMock.mock.calls.some(([url]) => url === '/api/auth/change-password')).toBe(false)

    // Fix confirmation and submit.
    fireEvent.change(confirm, { target: { value: 'new-password' } })
    fireEvent.click(screen.getByRole('button', { name: /Change Password/i }))

    expect(
      await screen.findByText(/Password changed\. Other sessions were signed out/),
    ).toBeInTheDocument()

    const passwordCall = fetchMock.mock.calls.find(([url]) => url === '/api/auth/change-password')
    expect(JSON.parse((passwordCall?.[1] as RequestInit).body as string)).toEqual({
      current_password: 'old-password',
      new_password: 'new-password',
    })
    expect(getSession()).toMatchObject({
      token: newToken,
      username: 'alice',
      role: 'admin',
      expiresAt: newExpiry,
    })
  })

  it('hides the password form for the built-in super-user account', async () => {
    clearSession()
    saveSession({
      token: makeToken({ sub: 'super-user', exp: NOW + 900 }),
      username: 'super-user',
      role: 'admin',
    })
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({
        status: 'success',
        data: [{ ...ADMIN_SESSION, username: 'super-user', id: 'sess-builtin' }],
      }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<AccountPanel />)
    expect(
      screen.getByText(/configured via SUPER_USER_PASSWORD and cannot be changed here/),
    ).toBeInTheDocument()
    expect(screen.queryByLabelText('Current password')).not.toBeInTheDocument()
  })
})
