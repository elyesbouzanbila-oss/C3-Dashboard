import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { FindingsPanel } from './FindingsPanel'
import { clearSession, saveSession } from '../auth'
import type { FindingsReport } from '../types'

const REPORT: FindingsReport = {
  generated_at: '2026-12-23T10:00:00Z',
  ipam_threshold_pct: 80,
  summary: { critical: 0, high: 2, medium: 1, low: 1, total: 4 },
  by_category: { 'exposed-pod': 1, 'bgp-down': 1, 'ipam-high': 1, 'privileged-pod': 1 },
  findings: [
    {
      id: 'bgp-down|10.0.0.2',
      category: 'bgp-down',
      severity: 'high',
      title: 'BGP peer 10.0.0.2 is down',
      detail: 'Session state is Idle.',
      target: '10.0.0.2',
      suggestion: 'Check connectivity to the peer and the BGP configuration.',
    },
    {
      id: 'exposed-pod|default/web-1',
      category: 'exposed-pod',
      severity: 'high',
      title: 'Pod default/web-1 is not covered by any policy',
      detail: 'No policy selects this pod.',
      namespace: 'default',
      target: 'default/web-1',
      suggestion: 'Add a policy that selects this pod.',
    },
    {
      id: 'ipam-high|pool-a',
      category: 'ipam-high',
      severity: 'medium',
      title: 'IPAM pool pool-a is 85% used',
      detail: '510 of 600 addresses allocated.',
      target: 'pool-a',
      suggestion: 'Add a new IP pool or release unused blocks.',
    },
    {
      id: 'privileged-pod|default/agent',
      category: 'privileged-pod',
      severity: 'low',
      title: 'Pod default/agent runs a privileged container',
      detail: 'Container agent has privileged: true.',
      namespace: 'default',
      target: 'default/agent',
      suggestion: 'Remove privileged mode if it is not needed.',
    },
  ],
  warnings: ['BGP peer state was not reported by the data source.'],
}

const fetchMock = vi.fn()

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response)
}

describe('FindingsPanel', () => {
  beforeEach(() => {
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    clearSession()
    vi.unstubAllGlobals()
  })

  it('renders the prioritized findings list, summary and warnings', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: REPORT }))
    render(<FindingsPanel />)
    await waitFor(() => expect(screen.getByText('BGP peer 10.0.0.2 is down')).toBeInTheDocument())
    expect(screen.getByText('Pod default/web-1 is not covered by any policy')).toBeInTheDocument()
    expect(screen.getByText('IPAM pool pool-a is 85% used')).toBeInTheDocument()
    expect(screen.getByText('Critical + High').previousElementSibling?.textContent).toBe('2')
    expect(screen.getByText(/BGP peer state was not reported/)).toBeInTheDocument()
    expect(screen.getByText(/IPAM pools are flagged at 80%/)).toBeInTheDocument()
  })

  it('filters findings by category', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: REPORT }))
    render(<FindingsPanel />)
    await waitFor(() => expect(screen.getByText('BGP peer 10.0.0.2 is down')).toBeInTheDocument())
    fireEvent.click(screen.getByRole('button', { name: /BGP down \(1\)/ }))
    expect(screen.getByText('BGP peer 10.0.0.2 is down')).toBeInTheDocument()
    expect(screen.queryByText('Pod default/web-1 is not covered by any policy')).not.toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /^All \(4\)/ }))
    expect(screen.getByText('Pod default/web-1 is not covered by any policy')).toBeInTheDocument()
  })

  it('shows the empty state when there are no findings', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({
      status: 'success',
      data: {
        generated_at: '2026-12-23T10:00:00Z',
        ipam_threshold_pct: 80,
        summary: { critical: 0, high: 0, medium: 0, low: 0, total: 0 },
        by_category: {},
        findings: [],
        warnings: [],
      },
    }))
    render(<FindingsPanel />)
    await waitFor(() => expect(screen.getByText('No findings')).toBeInTheDocument())
  })

  it('shows an error when the endpoint fails', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'error', error: 'cluster unreachable' }, 502))
    render(<FindingsPanel />)
    await waitFor(() => expect(screen.getByText('cluster unreachable')).toBeInTheDocument())
  })

  it('hides Dismiss controls from viewers', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: REPORT }))
    render(<FindingsPanel />)
    await waitFor(() => expect(screen.getByText('BGP peer 10.0.0.2 is down')).toBeInTheDocument())
    expect(screen.queryByRole('button', { name: /Dismiss finding/ })).not.toBeInTheDocument()
  })

  it('lets an admin dismiss and restore a finding', async () => {
    saveSession({ token: 'admin-token', username: 'admin', role: 'admin' })
    fetchMock
      .mockReturnValueOnce(jsonResponse({ status: 'success', data: REPORT }))
      .mockReturnValueOnce(jsonResponse({
        status: 'success',
        data: {
          id: 'bgp-down|10.0.0.2',
          acknowledged: true,
          acknowledged_at: '2026-12-24T21:00:00Z',
          acknowledged_by: 'admin',
        },
      }))
      .mockReturnValueOnce(jsonResponse({
        status: 'success',
        data: { id: 'bgp-down|10.0.0.2', acknowledged: false },
      }))
    render(<FindingsPanel />)
    await waitFor(() => expect(screen.getByText('BGP peer 10.0.0.2 is down')).toBeInTheDocument())

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss finding: BGP peer 10.0.0.2 is down' }))
    await waitFor(() => expect(screen.queryByText('BGP peer 10.0.0.2 is down')).not.toBeInTheDocument())

    const [ackUrl, ackInit] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(ackUrl).toBe('/api/findings/ack')
    expect(ackInit.method).toBe('POST')
    expect((ackInit.headers as Record<string, string>)['X-Super-User-Token']).toBe('admin-token')
    expect(JSON.parse(String(ackInit.body))).toEqual({
      id: 'bgp-down|10.0.0.2',
      acknowledged: true,
    })

    fireEvent.click(screen.getByRole('button', { name: 'Show acknowledged (1)' }))
    const restore = await screen.findByRole('button', { name: 'Restore finding: BGP peer 10.0.0.2 is down' })
    expect(screen.getByText('BGP peer 10.0.0.2 is down')).toBeInTheDocument()
    expect(screen.getByText(/Acknowledged by admin/)).toBeInTheDocument()

    fireEvent.click(restore)
    await waitFor(() => expect(
      screen.getByRole('button', { name: 'Dismiss finding: BGP peer 10.0.0.2 is down' }),
    ).toBeInTheDocument())
    expect(JSON.parse(String((fetchMock.mock.calls[2][1] as RequestInit).body))).toEqual({
      id: 'bgp-down|10.0.0.2',
      acknowledged: false,
    })
    expect(screen.queryByText(/Acknowledged by admin/)).not.toBeInTheDocument()
  })
})
