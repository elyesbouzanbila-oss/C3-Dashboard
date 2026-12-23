import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { UsersPanel } from './UsersPanel'
import { useDashboard } from '../context/DashboardContext'
import { clearSession, saveSession } from '../auth'

vi.mock('../context/DashboardContext', () => ({
  useDashboard: vi.fn(),
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asPartial = (v: any) => v as any

function jsonResponse(body: unknown) {
  return {
    ok: true,
    status: 200,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

const USERS = [
  { username: 'super-user', role: 'admin', builtin: true },
  { username: 'alice', role: 'admin', builtin: false },
  { username: 'bob', role: 'viewer', builtin: false },
]

beforeEach(() => {
  clearSession()
  saveSession({ token: 'admin-token', username: 'alice', role: 'admin' })
  vi.mocked(useDashboard).mockReturnValue(asPartial({ refreshSignal: 0 }))
})

afterEach(() => {
  clearSession()
  vi.unstubAllGlobals()
})

describe('UsersPanel role management', () => {
  it('lists accounts and lets an admin change another account role', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string, init?: RequestInit) => {
      if (url === '/api/auth/sessions') {
        return Promise.resolve(jsonResponse({ status: 'success', data: [] }))
      }
      if (url === '/api/auth/users/bob/role' && init?.method === 'PATCH') {
        return Promise.resolve(
          jsonResponse({ status: 'success', data: { username: 'bob', role: 'admin' } }),
        )
      }
      return Promise.resolve(jsonResponse({ status: 'success', data: USERS }))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<UsersPanel />)

    const bobSelect = await screen.findByRole('combobox', { name: 'Role for bob' })
    expect(bobSelect).toHaveValue('viewer')
    // Built-in and signed-in accounts cannot have their role changed inline.
    expect(screen.queryByRole('combobox', { name: 'Role for super-user' })).not.toBeInTheDocument()
    expect(screen.queryByRole('combobox', { name: 'Role for alice' })).not.toBeInTheDocument()

    fireEvent.change(bobSelect, { target: { value: 'admin' } })

    await waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/auth/users/bob/role',
        expect.objectContaining({ method: 'PATCH' }),
      )
    })
    const patchCall = fetchMock.mock.calls.find(([url]) => url === '/api/auth/users/bob/role')
    expect((patchCall?.[1] as RequestInit).headers).toMatchObject({
      'X-Super-User-Token': 'admin-token',
    })
    expect(JSON.parse((patchCall?.[1] as RequestInit).body as string)).toEqual({ role: 'admin' })
    expect(await screen.findByText('Account "bob" role changed to Admin.')).toBeInTheDocument()
  })
})
