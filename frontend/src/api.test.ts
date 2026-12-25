import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { apiJson } from './api'
import { clearSession, getSession, saveSession } from './auth'

const fetchMock = vi.fn()

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response)
}

describe('apiJson', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    clearSession()
    vi.unstubAllGlobals()
  })

  it('sends no init when there is no method, body or auth', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: 1 }))
    const result = await apiJson<number>('/api/ping')
    expect(fetchMock).toHaveBeenCalledWith('/api/ping', {})
    expect(result).toMatchObject({ ok: true, status: 200, error: '' })
    expect(result.body?.data).toBe(1)
  })

  it('sends JSON body, default POST method and admin token with auth', async () => {
    saveSession({ token: 'admin-token', username: 'admin', role: 'admin' })
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: { ok: true } }))
    await apiJson('/api/thing', { body: { a: 1 }, auth: true })
    const [url, init] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toBe('/api/thing')
    expect(init.method).toBe('POST')
    expect(init.headers).toMatchObject({
      'Content-Type': 'application/json',
      'X-Super-User-Token': 'admin-token',
    })
    expect(init.body).toBe(JSON.stringify({ a: 1 }))
  })

  it('returns the backend error message on failure', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ detail: 'Selector syntax is not valid.' }, 422))
    const result = await apiJson('/api/thing')
    expect(result.ok).toBe(false)
    expect(result.status).toBe(422)
    expect(result.error).toBe('Selector syntax is not valid.')
  })

  it('resolves network errors with status 0', async () => {
    fetchMock.mockRejectedValueOnce(new Error('connection refused'))
    const result = await apiJson('/api/thing')
    expect(result).toMatchObject({ ok: false, status: 0, body: null, error: 'connection refused' })
  })

  it('signs out on 401 when auth is enabled', async () => {
    saveSession({ token: 'expired-token', username: 'admin', role: 'admin' })
    fetchMock.mockReturnValueOnce(jsonResponse({ detail: 'Session expired' }, 401))
    const result = await apiJson('/api/thing', { auth: true })
    expect(result.ok).toBe(false)
    expect(getSession()).toBeNull()
  })
})
