import { render, screen, fireEvent, waitFor } from '@testing-library/react'
import { describe, it, expect, beforeEach, afterEach, vi } from 'vitest'
import { PolicySimulatorPanel } from './PolicySimulatorPanel'
import { saveSession, clearSession } from '../auth'
import type { PolicySimulationResult } from '../types'

vi.mock('../context/DashboardContext', () => ({
  useDashboard: () => ({
    pods: [
      { name: 'web-1', namespace: 'default' },
      { name: 'api-1', namespace: 'production' },
    ],
    cniPolicies: [
      {
        name: 'allow-api',
        namespace: 'production',
        type: 'NetworkPolicy',
        rules_count: 1,
        rule_actions: ['Allow'],
      },
    ],
  }),
  useTabSubscription: vi.fn(),
}))

const SIM_RESULT: PolicySimulationResult = {
  policy: {
    name: 'allow-web',
    namespace: null,
    type: 'GlobalNetworkPolicy',
    selector: "app == 'web'",
    policy_type: ['Ingress'],
  },
  replaces_existing: false,
  selected_pods: [
    { namespace: 'default', pod_name: 'web-1' },
    { namespace: 'production', pod_name: 'api-1' },
  ],
  selected_count: 2,
  newly_covered: [{ namespace: 'default', pod_name: 'web-1' }],
  newly_covered_count: 1,
  newly_exposed: [{ namespace: 'production', pod_name: 'api-1' }],
  newly_exposed_count: 1,
  changes: [
    {
      namespace: 'default',
      pod_name: 'web-1',
      change: 'became_covered',
      before_policies: [],
      after_policies: ['allow-web'],
    },
    {
      namespace: 'production',
      pod_name: 'api-1',
      change: 'became_exposed',
      before_policies: ['allow-api'],
      after_policies: [],
    },
  ],
  exposed_before: 1,
  exposed_after: 1,
  covered_before: 0,
  covered_after: 2,
  namespace_summary: [
    { namespace: 'default', total: 1, exposed_before: 1, exposed_after: 0 },
    { namespace: 'production', total: 1, exposed_before: 0, exposed_after: 1 },
  ],
  warnings: [],
}

function jsonResponse(body: unknown, status = 200): Promise<Response> {
  return Promise.resolve({
    ok: status >= 200 && status < 300,
    status,
    json: async () => body,
  } as unknown as Response)
}

const fetchMock = vi.fn()

describe('PolicySimulatorPanel', () => {
  beforeEach(() => {
    saveSession({ token: 'admin-token', username: 'admin', role: 'admin' })
    fetchMock.mockReset()
    vi.stubGlobal('fetch', fetchMock)
  })

  afterEach(() => {
    clearSession()
    vi.unstubAllGlobals()
  })

  const fillDraft = () => {
    fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'allow-web' } })
    fireEvent.change(screen.getByLabelText(/Pod selector/), { target: { value: "app == 'web'" } })
  }

  it('disables Apply until the current draft has been simulated', async () => {
    render(<PolicySimulatorPanel />)
    const apply = screen.getByRole('button', { name: /Apply Policy to Cluster/ })
    expect(apply).toBeDisabled()

    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'mock', data: SIM_RESULT }))
    fillDraft()
    fireEvent.click(screen.getByRole('button', { name: /^Simulate$/ }))

    await waitFor(() => expect(screen.getByText('Simulation result')).toBeInTheDocument())
    expect(apply).not.toBeDisabled()
    expect(screen.getByText('Became covered')).toBeInTheDocument()
    expect(screen.getByText('Became exposed')).toBeInTheDocument()
    expect(screen.getAllByText('production/api-1').length).toBeGreaterThan(0)

    // Editing the draft after simulating disables Apply again.
    fireEvent.change(screen.getByLabelText(/Pod selector/), { target: { value: "app == 'db'" } })
    expect(apply).toBeDisabled()
  })

  it('sends the draft, simulates it, then applies with the admin token', async () => {
    render(<PolicySimulatorPanel />)
    fillDraft()

    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: SIM_RESULT }))
    fireEvent.click(screen.getByRole('button', { name: /^Simulate$/ }))
    await waitFor(() => expect(screen.getByText('Simulation result')).toBeInTheDocument())

    const [simUrl, simInit] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(simUrl).toBe('/api/cni/policies/simulate')
    expect(simInit.method).toBe('POST')
    expect((simInit.headers as Record<string, string>)['X-Super-User-Token']).toBe('admin-token')
    const simBody = JSON.parse(String(simInit.body))
    expect(simBody.name).toBe('allow-web')
    expect(simBody.selector).toBe("app == 'web'")

    fetchMock.mockReturnValueOnce(jsonResponse({ status: 'success', data: { applied: true } }))
    fireEvent.click(screen.getByRole('button', { name: /Apply Policy to Cluster/ }))
    await waitFor(() => expect(screen.getByText(/was applied to the cluster/)).toBeInTheDocument())

    const [applyUrl, applyInit] = fetchMock.mock.calls[1] as [string, RequestInit]
    expect(applyUrl).toBe('/api/cni/policies/apply')
    expect(applyInit.method).toBe('POST')
    expect((applyInit.headers as Record<string, string>)['X-Super-User-Token']).toBe('admin-token')
  })

  it('shows a validation message from the backend', async () => {
    render(<PolicySimulatorPanel />)
    fillDraft()
    fetchMock.mockReturnValueOnce(jsonResponse({ detail: 'Selector syntax is not valid.' }, 422))
    fireEvent.click(screen.getByRole('button', { name: /^Simulate$/ }))
    await waitFor(() => expect(screen.getByText('Selector syntax is not valid.')).toBeInTheDocument())
    expect(screen.getByRole('button', { name: /Apply Policy to Cluster/ })).toBeDisabled()
  })

  it('loads an existing policy into the draft form', async () => {
    fetchMock.mockReturnValueOnce(jsonResponse({
      status: 'success',
      data: {
        name: 'allow-api',
        type: 'NetworkPolicy',
        namespace: 'production',
        selector: "app == 'api'",
        order: 500,
        policy_type: ['Ingress'],
        ingress: [{ action: 'Allow', protocol: 'TCP', source: { selector: "app == 'web'" }, destination: { ports: [8080] } }],
        egress: [],
      },
    }))
    render(<PolicySimulatorPanel />)
    fireEvent.change(screen.getByLabelText(/Start from an existing policy/), {
      target: { value: 'NetworkPolicy|production|allow-api' },
    })
    await waitFor(() => expect(screen.getByLabelText('Name')).toHaveValue('allow-api'))
    expect(screen.getByLabelText(/Pod selector/)).toHaveValue("app == 'api'")
    expect(screen.getByLabelText(/Ingress rules rule 1 ports/)).toHaveValue('8080')
    expect(screen.getByLabelText(/Ingress rules rule 1 peer selector/)).toHaveValue("app == 'web'")
    const [url] = fetchMock.mock.calls[0] as [string, RequestInit]
    expect(url).toContain('/api/cni/policies/draft?')
    expect(url).toContain('name=allow-api')
  })
})
