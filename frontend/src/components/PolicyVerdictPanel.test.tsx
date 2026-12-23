import { render, screen, waitFor } from '@testing-library/react'
import userEvent from '@testing-library/user-event'
import { describe, it, expect, beforeEach, vi } from 'vitest'
import { PolicyVerdictPanel } from './PolicyVerdictPanel'
import type { Pod, PolicyVerdictResult } from '../types'

vi.mock('../context/DashboardContext', () => ({
  useDashboard: () => ({ pods: MOCK_PODS }),
  useTabSubscription: vi.fn(),
}))

const MOCK_PODS: Pod[] = [
  { name: 'web-1', namespace: 'default', pod_ip: '10.0.0.1', node_name: 'n1', phase: 'Running', labels: {}, containers: [] },
  { name: 'api-1', namespace: 'production', pod_ip: '10.0.0.2', node_name: 'n2', phase: 'Running', labels: { app: 'api-server' }, containers: [] },
  { name: 'db-1', namespace: 'production', pod_ip: '10.0.0.3', node_name: 'n2', phase: 'Running', labels: { app: 'database' }, containers: [] },
]

const DENIED_RESULT: PolicyVerdictResult = {
  source: { name: 'api-1', namespace: 'production', labels: { app: 'api-server' }, pod_ip: '10.0.0.2' },
  target: { name: 'db-1', namespace: 'production', labels: { app: 'database' }, pod_ip: '10.0.0.3' },
  protocol: 'TCP',
  port: 5432,
  allowed: false,
  verdict: 'Denied',
  directions: {
    egress: {
      direction: 'Egress',
      allowed: true,
      outcome: 'allowed_by_rule',
      summary: "Allowed by policy 'allow-api-egress', Egress rule #1.",
      deciding_rule: {
        policy_name: 'allow-api-egress',
        policy_namespace: 'production',
        policy_type: 'NetworkPolicy',
        policy_order: 400,
        direction: 'Egress',
        index: 0,
        action: 'Allow',
        protocol: 'TCP',
        ports: ['5432/tcp'],
        peer_selector: "app == 'database'",
        peer_namespace_selector: null,
        peer_nets: [],
      },
      selecting_policies: [
        { name: 'allow-api-egress', namespace: 'production', type: 'NetworkPolicy' },
        { name: 'default-deny', namespace: null, type: 'GlobalNetworkPolicy' },
      ],
    },
    ingress: {
      direction: 'Ingress',
      allowed: false,
      outcome: 'denied_by_rule',
      summary: "Denied by policy 'default-deny', Ingress rule #1.",
      deciding_rule: {
        policy_name: 'default-deny',
        policy_namespace: null,
        policy_type: 'GlobalNetworkPolicy',
        policy_order: 1000,
        direction: 'Ingress',
        index: 0,
        action: 'Deny',
        protocol: null,
        ports: [],
        peer_selector: null,
        peer_namespace_selector: null,
        peer_nets: [],
      },
      selecting_policies: [
        { name: 'default-deny', namespace: null, type: 'GlobalNetworkPolicy' },
      ],
    },
  },
  warnings: [],
}

const ALLOWED_RESULT: PolicyVerdictResult = {
  source: DENIED_RESULT.source,
  target: DENIED_RESULT.target,
  protocol: 'TCP',
  port: 8080,
  allowed: true,
  verdict: 'Allowed',
  directions: {
    egress: {
      direction: 'Egress',
      allowed: true,
      outcome: 'allowed_by_default',
      summary: "No policy selects production/api-1 for egress; Calico's default allows this traffic.",
      deciding_rule: null,
      selecting_policies: [],
    },
    ingress: {
      direction: 'Ingress',
      allowed: true,
      outcome: 'allowed_by_default',
      summary: "No policy selects production/db-1 for ingress; Calico's default allows this traffic.",
      deciding_rule: null,
      selecting_policies: [],
    },
  },
  warnings: ['Policy \'tiered\' is in tier \'security\'; tier order is not evaluated.'],
}

async function pickPods(user: ReturnType<typeof userEvent.setup>) {
  await user.selectOptions(screen.getByLabelText('Source namespace'), 'production')
  await user.selectOptions(screen.getByLabelText('Source pod'), 'api-1')
  await user.selectOptions(screen.getByLabelText('Target namespace'), 'production')
  await user.selectOptions(screen.getByLabelText('Target pod'), 'db-1')
}

describe('PolicyVerdictPanel', () => {
  beforeEach(() => {
    vi.restoreAllMocks()
  })

  it('renders the form with source, target and traffic sections', () => {
    render(<PolicyVerdictPanel />)
    expect(screen.getByText('Policy Verdict')).toBeInTheDocument()
    expect(screen.getByText('Source')).toBeInTheDocument()
    expect(screen.getByText('Target')).toBeInTheDocument()
    expect(screen.getByText('Traffic')).toBeInTheDocument()
    expect(screen.getByRole('button', { name: /check policy/i })).toBeInTheDocument()
  })

  it('shows a validation error when no source pod is selected', async () => {
    const user = userEvent.setup()
    render(<PolicyVerdictPanel />)
    await user.click(screen.getByRole('button', { name: /check policy/i }))
    expect(screen.getByText('Please select a source pod.')).toBeInTheDocument()
  })

  it('shows a validation error when no target pod is selected', async () => {
    const user = userEvent.setup()
    render(<PolicyVerdictPanel />)
    await user.selectOptions(screen.getByLabelText('Source namespace'), 'production')
    await user.selectOptions(screen.getByLabelText('Source pod'), 'api-1')
    await user.click(screen.getByRole('button', { name: /check policy/i }))
    expect(screen.getByText('Please select a target pod.')).toBeInTheDocument()
  })

  it('calls the verdict endpoint and shows denied verdict with deciding rules', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'success', data: DENIED_RESULT }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<PolicyVerdictPanel />)
    await pickPods(user)
    await user.click(screen.getByRole('button', { name: /check policy/i }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('/api/cni/policy-verdict?')
    expect(url).toContain('source_namespace=production')
    expect(url).toContain('source_pod=api-1')
    expect(url).toContain('target_namespace=production')
    expect(url).toContain('target_pod=db-1')
    expect(url).toContain('protocol=TCP')
    expect(url).toContain('port=80')

    const banner = await screen.findByRole('status')
    expect(banner).toHaveTextContent('Denied')
    expect(screen.getByText('Egress from source')).toBeInTheDocument()
    expect(screen.getByText('Ingress to target')).toBeInTheDocument()
    expect(screen.getByText("Allowed by policy 'allow-api-egress', Egress rule #1.")).toBeInTheDocument()
    expect(screen.getByText("Denied by policy 'default-deny', Ingress rule #1.")).toBeInTheDocument()
    expect(screen.getAllByText('production/allow-api-egress').length).toBeGreaterThanOrEqual(1)
    expect(screen.getAllByText('default-deny').length).toBeGreaterThanOrEqual(1)
    expect(screen.getByText("app == 'database'")).toBeInTheDocument()
  })

  it('shows allowed verdict, default-allow summaries and warnings', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'mock', data: ALLOWED_RESULT }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<PolicyVerdictPanel />)
    await pickPods(user)
    await user.click(screen.getByRole('button', { name: /check policy/i }))

    const banner = await screen.findByRole('status')
    expect(banner).toHaveTextContent('Allowed')
    expect(screen.getByText(/No policy selects production\/api-1 for egress/)).toBeInTheDocument()
    expect(screen.getByText(/tier order is not evaluated/)).toBeInTheDocument()
  })

  it('omits the port parameter for ICMP', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'success', data: ALLOWED_RESULT }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<PolicyVerdictPanel />)
    await pickPods(user)
    await user.selectOptions(screen.getByLabelText('Protocol'), 'ICMP')
    await user.click(screen.getByRole('button', { name: /check policy/i }))

    await waitFor(() => expect(fetchMock).toHaveBeenCalledTimes(1))
    const url = String(fetchMock.mock.calls[0][0])
    expect(url).toContain('protocol=ICMP')
    expect(url).not.toContain('port=')
  })

  it('shows the API error message on a 404 response', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: false,
      status: 404,
      json: async () => ({ detail: 'Target pod production/db-1 not found' }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<PolicyVerdictPanel />)
    await pickPods(user)
    await user.click(screen.getByRole('button', { name: /check policy/i }))

    expect(await screen.findByText('Target pod production/db-1 not found')).toBeInTheDocument()
  })

  it('shows an error when the backend returns an error envelope', async () => {
    const fetchMock = vi.fn().mockResolvedValue({
      ok: true,
      status: 200,
      json: async () => ({ status: 'error', data: null, error: 'Request failed — see server logs for details' }),
    })
    vi.stubGlobal('fetch', fetchMock)
    const user = userEvent.setup()
    render(<PolicyVerdictPanel />)
    await pickPods(user)
    await user.click(screen.getByRole('button', { name: /check policy/i }))

    expect(await screen.findByText('Request failed — see server logs for details')).toBeInTheDocument()
  })
})
