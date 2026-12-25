import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { PolicyDriftPanel } from './PolicyDriftPanel'
import { saveSession, clearSession } from '../auth'
import type { PolicyDriftData } from '../types'

vi.mock('../context/DashboardContext', () => ({
  useTabSubscription: vi.fn(),
}))

const DRIFT: PolicyDriftData = {
  has_baseline: true,
  baseline: {
    saved_at: '2026-12-20T10:00:00Z',
    saved_by: 'admin',
    policy_count: 3,
  },
  drift: {
    summary: { added: 1, removed: 1, changed: 1, unchanged: 2, has_changes: true },
    added: [
      {
        name: 'new-exposure',
        type: 'GlobalNetworkPolicy',
        namespace: null,
        selector: "app == 'api'",
        policy_type: ['Ingress'],
        order: 500,
        rule_count: 1,
      },
    ],
    removed: [
      {
        name: 'old-deny',
        type: 'NetworkPolicy',
        namespace: 'production',
        selector: "app == 'legacy'",
        policy_type: ['Ingress', 'Egress'],
        order: 300,
        rule_count: 2,
      },
    ],
    changed: [
      {
        name: 'allow-web',
        type: 'GlobalNetworkPolicy',
        namespace: null,
        selector: "app == 'web'",
        changes: [
          { field: 'selector', before: "app == 'we'", after: "app == 'web'" },
          {
            field: 'ingress',
            direction: 'Ingress',
            before: null,
            after: null,
            added: [{ index: 0, rule: { action: 'Allow', protocol: 'TCP' } }],
            removed: [],
            modified: [
              {
                index: 0,
                before: { action: 'Deny' },
                after: { action: 'Allow' },
              },
            ],
          },
        ],
      },
    ],
  },
}

const fetchMock = vi.fn()

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response)
}

const NO_BASELINE: PolicyDriftData = { has_baseline: false, baseline: null, drift: null }

describe('PolicyDriftPanel', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    clearSession()
    vi.unstubAllGlobals()
  })

  it('shows added, removed and changed policies with rule and field diffs', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: DRIFT }))
    render(<PolicyDriftPanel />)
    await waitFor(() => expect(screen.getByText('Policy Drift')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('Added policies')).toBeInTheDocument())

    expect(screen.getByText('Removed policies')).toBeInTheDocument()
    expect(screen.getByText('new-exposure')).toBeInTheDocument()
    expect(screen.getByText('production/old-deny')).toBeInTheDocument()
    expect(screen.getByText('allow-web')).toBeInTheDocument()
    expect(screen.getByText("app == 'we'")).toBeInTheDocument()
    expect(screen.getAllByText("app == 'web'").length).toBeGreaterThan(0)
    expect(screen.getByText('Modified rules')).toBeInTheDocument()
    expect(screen.getByText('Added rules')).toBeInTheDocument()
    expect(screen.getByText(/"action": "Deny"/)).toBeInTheDocument()
    expect(screen.getByText(/Baseline saved/)).toBeInTheDocument()
    expect(screen.queryByLabelText('Baseline to compare with')).not.toBeInTheDocument()
  })

  it('lets an admin save a baseline with the admin token', async () => {
    saveSession({ token: 'admin-token', username: 'admin', role: 'admin' })
    fetchMock
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: NO_BASELINE }))
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: { saved_at: '2026-12-23T10:00:00Z', policy_count: 4 } }))
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: DRIFT }))

    render(<PolicyDriftPanel />)
    await waitFor(() => expect(screen.getByText('No policy baseline saved yet')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: /Save Baseline/ }))
    await waitFor(() => expect(screen.getByText('Baseline saved with 4 policies.')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('Added policies')).toBeInTheDocument())

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe('/api/cni/policies/baseline')
    expect(init.method).toBe('POST')
    expect((init.headers as Record<string, string>)['X-Super-User-Token']).toBe('admin-token')
  })

  it('lets an admin delete the baseline with the admin token', async () => {
    saveSession({ token: 'admin-token', username: 'admin', role: 'admin' })
    fetchMock
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: DRIFT }))
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: { deleted: true } }))
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: NO_BASELINE }))

    render(<PolicyDriftPanel />)
    await waitFor(() => expect(screen.getByText('Added policies')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /Delete Baseline/ }))
    await waitFor(() => expect(screen.getByText('Baseline deleted.')).toBeInTheDocument())
    await waitFor(() => expect(screen.getByText('No policy baseline saved yet')).toBeInTheDocument())

    const [url, init] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(url).toBe('/api/cni/policies/baseline')
    expect(init.method).toBe('DELETE')
    expect((init.headers as Record<string, string>)['X-Super-User-Token']).toBe('admin-token')
  })

  it('hides save and delete buttons for non-admin viewers', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: NO_BASELINE }))
    render(<PolicyDriftPanel />)
    await waitFor(() => expect(screen.getByText('No policy baseline saved yet')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /Save Baseline/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Delete Baseline/ })).not.toBeInTheDocument()
  })

  it('shows the clean state when nothing changed', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({
      status: 'success',
      data: {
        has_baseline: true,
        baseline: { saved_at: '2026-12-20T10:00:00Z', saved_by: 'admin', policy_count: 1 },
        drift: {
          summary: { added: 0, removed: 0, changed: 0, unchanged: 1, has_changes: false },
          added: [],
          removed: [],
          changed: [],
        },
      },
    }))
    render(<PolicyDriftPanel />)
    await waitFor(() => expect(screen.getByText('No policy changes since the baseline.')).toBeInTheDocument())
  })

  it('shows an error when the drift endpoint fails', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'error', error: 'baseline file is corrupt' }, 503))
    render(<PolicyDriftPanel />)
    await waitFor(() => expect(screen.getByText('baseline file is corrupt')).toBeInTheDocument())
  })

  it('compares against an older saved baseline from history', async () => {
    const withHistory: PolicyDriftData = {
      ...DRIFT,
      history: [
        { saved_at: '2026-12-20T10:00:00Z', saved_by: 'admin', policy_count: 3 },
        { saved_at: '2026-12-19T09:00:00Z', saved_by: 'admin', policy_count: 2 },
      ],
    }
    fetchMock
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: withHistory }))
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: withHistory }))
    render(<PolicyDriftPanel />)
    await waitFor(() => expect(screen.getByText('Added policies')).toBeInTheDocument())

    const select = screen.getByLabelText('Baseline to compare with')
    fireEvent.change(select, { target: { value: '2026-12-19T09:00:00Z' } })
    await waitFor(() => expect(fetchMock).toHaveBeenCalledWith(
      '/api/cni/policies/drift?baseline_at=2026-12-19T09%3A00%3A00Z',
      expect.anything(),
    ))
  })
})
