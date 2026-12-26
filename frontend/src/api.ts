import { apiErrorMessage, getAuthHeaders, handleAuthFailure } from './auth'

/** Same-origin base URL. Empty in production (nginx proxies /api). */
export const API_BASE_URL = import.meta.env.VITE_API_URL || ''

export interface ApiBody<T = unknown> {
  status?: string
  data?: T
  error?: string
  detail?: unknown
  message?: string
  [key: string]: unknown
}

export interface ApiResult<T = unknown> {
  ok: boolean
  status: number
  body: ApiBody<T> | null
  error: string
}

export interface ApiRequestOptions {
  method?: string
  body?: unknown
  /** Send the admin session token and sign out on 401. */
  auth?: boolean
  /** Retry transient network/non-OK responses with exponential backoff. */
  retries?: number
}

export interface EnvelopeResult<T> {
  ok: boolean
  source: 'live' | 'mock' | 'error'
  data: T | null
  error: string
}

export interface EnvelopeOptions {
  /** Accept `status: "mock"` in addition to `"success"`. Defaults to false. */
  allowMock?: boolean
  /** Require `body.data` to be present (not null/undefined). Defaults to true. */
  requireData?: boolean
  /** Fallback message when neither HTTP nor envelope provides one. */
  fallback?: string
}

/**
 * Small fetch helper for JSON API calls: builds the URL, adds JSON/auth
 * headers, optionally retries transient failures, signs out on 401, parses
 * the body and turns failures into a readable error string. Network errors
 * resolve with status 0.
 */
export async function apiJson<T = unknown>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<ApiResult<T>> {
  const { method, body, auth = false, retries = 0 } = options
  const headers: Record<string, string> = {}
  if (auth) Object.assign(headers, getAuthHeaders())
  else if (body !== undefined) headers['Content-Type'] = 'application/json'
  const effectiveMethod = method ?? (body !== undefined ? 'POST' : undefined)
  const init: RequestInit = {}
  if (effectiveMethod) init.method = effectiveMethod
  if (Object.keys(headers).length > 0) init.headers = headers
  if (body !== undefined) init.body = JSON.stringify(body)

  let res: Response | null = null
  let lastError: unknown = null
  for (let attempt = 0; attempt <= retries; attempt++) {
    try {
      res = await fetch(`${API_BASE_URL}${path}`, init)
      if (res.ok || attempt === retries) break
      await new Promise(r => setTimeout(r, 100 * 2 ** attempt))
    } catch (e) {
      lastError = e
      if (attempt === retries) {
        return {
          ok: false,
          status: 0,
          body: null,
          error: e instanceof Error ? e.message : 'Network error',
        }
      }
      await new Promise(r => setTimeout(r, 100 * 2 ** attempt))
    }
  }
  if (!res) {
    return {
      ok: false,
      status: 0,
      body: null,
      error: lastError instanceof Error ? lastError.message : 'Network error',
    }
  }
  if (auth) handleAuthFailure(res)
  const parsed = await res.json().catch(() => null)
  return {
    ok: res.ok,
    status: res.status,
    body: parsed as ApiBody<T> | null,
    error: res.ok ? '' : apiErrorMessage(parsed, res.status),
  }
}

/** Unwrap a `{ status, data, error }` response envelope into a single result. */
export function unwrapEnvelope<T>(
  result: ApiResult<T>,
  options: EnvelopeOptions = {},
): EnvelopeResult<T> {
  const { allowMock = false, requireData = true, fallback = 'Request failed' } = options
  const body = result.body
  if (!result.ok) {
    return { ok: false, source: 'error', data: null, error: result.error || fallback }
  }
  const status = body?.status
  const statusOk = status === 'success' || (allowMock && status === 'mock')
  const hasData = body?.data !== undefined && body?.data !== null
  if (!statusOk || (requireData && !hasData)) {
    const envelopeError =
      (typeof body?.error === 'string' && body.error) ||
      (typeof body?.detail === 'string' && body.detail) ||
      fallback
    return { ok: false, source: 'error', data: null, error: envelopeError }
  }
  return {
    ok: true,
    source: status === 'mock' ? 'mock' : 'live',
    data: (body?.data ?? null) as T | null,
    error: '',
  }
}
