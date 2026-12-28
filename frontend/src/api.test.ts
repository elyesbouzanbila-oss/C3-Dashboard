import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { apiJson, unwrapEnvelope } from './api'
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

  it('retries transient failures when retries is set', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('temporary glitch'))
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: 'ok' }))
    const result = await apiJson<string>('/api/flaky', { retries: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ ok: true, status: 200, error: '' })
    expect(result.body?.data).toBe('ok')
  })

  it('retries non-ok responses until success', async () => {
    fetchMock
      .mockReturnValueOnce(jsonResponse({ detail: 'bad gateway' }, 502))
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: 42 }))
    const result = await apiJson<number>('/api/retry-http', { retries: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result.ok).toBe(true)
    expect(result.body?.data).toBe(42)
  })

  it('returns the last HTTP error after retries are exhausted', async () => {
    fetchMock
      .mockReturnValueOnce(jsonResponse({ detail: 'bad gateway' }, 502))
      .mockReturnValueOnce(jsonResponse({ detail: 'service unavailable' }, 503))
    const result = await apiJson('/api/always-down', { retries: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({
      ok: false,
      status: 503,
      body: { detail: 'service unavailable' },
      error: 'service unavailable',
    })
  })

  it('returns the last network error after retries are exhausted', async () => {
    fetchMock
      .mockRejectedValueOnce(new Error('first failure'))
      .mockRejectedValueOnce(new Error('second failure'))
    const result = await apiJson('/api/offline', { retries: 1 })
    expect(fetchMock).toHaveBeenCalledTimes(2)
    expect(result).toMatchObject({ ok: false, status: 0, body: null, error: 'second failure' })
  })
})

describe('unwrapEnvelope', () => {
  it('unwraps success and mock envelopes when allowMock is true', () => {
    const live = unwrapEnvelope({ ok: true, status: 200, body: { status: 'success', data: { id: 1 } }, error: '' }, { allowMock: true })
    expect(live).toEqual({ ok: true, source: 'live', data: { id: 1 }, error: '' })

    const mock = unwrapEnvelope({ ok: true, status: 200, body: { status: 'mock', data: { id: 2 } }, error: '' }, { allowMock: true })
    expect(mock).toEqual({ ok: true, source: 'mock', data: { id: 2 }, error: '' })
  })

  it('rejects mock envelopes by default', () => {
    const res = unwrapEnvelope({ ok: true, status: 200, body: { status: 'mock', data: { id: 2 } }, error: '' }, { fallback: 'Nope' })
    expect(res).toEqual({ ok: false, source: 'error', data: null, error: 'Nope' })
  })

  it('allows missing data when requireData is false', () => {
    const res = unwrapEnvelope({ ok: true, status: 200, body: { status: 'success' }, error: '' }, { requireData: false })
    expect(res).toEqual({ ok: true, source: 'live', data: null, error: '' })
  })

  it('surfaces HTTP, envelope error, detail, or fallback messages', () => {
    expect(unwrapEnvelope({ ok: false, status: 500, body: null, error: 'Boom' }).error).toBe('Boom')
    expect(unwrapEnvelope({ ok: false, status: 0, body: null, error: '' }, { fallback: 'Offline' }).error).toBe('Offline')
    expect(unwrapEnvelope({ ok: true, status: 200, body: { status: 'error', error: 'Bad policy' }, error: '' }).error).toBe('Bad policy')
    expect(unwrapEnvelope({ ok: true, status: 200, body: { status: 'error', detail: 'No cluster' }, error: '' }).error).toBe('No cluster')
  })
})
