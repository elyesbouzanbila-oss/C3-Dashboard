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
}

/**
 * Small fetch helper for JSON API calls: builds the URL, adds JSON/auth
 * headers, signs out on 401, parses the body and turns failures into a
 * readable error string. Network errors resolve with status 0.
 */
export async function apiJson<T = unknown>(
  path: string,
  options: ApiRequestOptions = {},
): Promise<ApiResult<T>> {
  const { method, body, auth = false } = options
  const headers: Record<string, string> = {}
  if (auth) Object.assign(headers, getAuthHeaders())
  else if (body !== undefined) headers['Content-Type'] = 'application/json'
  const effectiveMethod = method ?? (body !== undefined ? 'POST' : undefined)
  const init: RequestInit = {}
  if (effectiveMethod) init.method = effectiveMethod
  if (Object.keys(headers).length > 0) init.headers = headers
  if (body !== undefined) init.body = JSON.stringify(body)

  let res: Response
  try {
    res = await fetch(`${API_BASE_URL}${path}`, init)
  } catch (e) {
    return {
      ok: false,
      status: 0,
      body: null,
      error: e instanceof Error ? e.message : 'Network error',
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
