import { render, screen, fireEvent, cleanup } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { ThreatPanel } from './ThreatPanel'
import { useDashboard } from '../context/DashboardContext'
import type { ThreatTimelineData } from '../types'

vi.mock('../context/DashboardContext', () => ({
  useDashboard: vi.fn(),
  useTabSubscription: vi.fn(),
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asPartial = (v: any) => v as any

function makeTimeline(overrides: Partial<ThreatTimelineData> = {}): ThreatTimelineData {
  return {
    window_minutes: 60,
    bucket_seconds: 150,
    start: 1_700_000_000,
    end: 1_700_003_600,
    generated_at: 1_700_003_600,
    buckets: [
      { start: 1_700_000_100, iso: '2023-11-14T22:15:00Z', Critical: 2, High: 1, Medium: 0, Warning: 0, total: 3, audit_changes: 1 },
      { start: 1_700_000_250, iso: '2023-11-14T22:17:30Z', Critical: 0, High: 0, Medium: 1, Warning: 0, total: 1, audit_changes: 0 },
    ],
    events: [],
    audit_changes: [
      {
        id: 'audit-1',
        ts: 1_700_000_130,
        iso: '2023-11-14T22:15:30Z',
        actor: '10.0.0.5',
        action: 'delete pod',
        target: 'web-1',
        success: true,
        bucket_index: 0,
        related_threats: 2,
      },
      {
        id: 'audit-2',
        ts: 1_700_000_200,
        iso: '2023-11-14T22:16:40Z',
        actor: '10.0.0.9',
        action: 'change role',
        target: 'bob',
        success: false,
        bucket_index: 0,
        related_threats: 0,
      },
    ],
    totals: {
      Critical: 2,
      High: 1,
      Medium: 1,
      Warning: 0,
      total: 4,
      audit_changes: 2,
      correlated_changes: 1,
    },
    correlation_window_seconds: 60,
    audit_restricted: false,
    ...overrides,
  }
}

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
  }
}

beforeEach(() => {
  vi.mocked(useDashboard).mockReturnValue(asPartial({
    threats: [],
    wsConnected: true,
    loading: false,
    clearThreats: vi.fn(),
    refreshSignal: 0,
  }))
})

afterEach(() => {
  cleanup()
  vi.unstubAllGlobals()
})

describe('ThreatPanel timeline', () => {
  it('renders threat buckets, totals and correlated audit changes', async () => {
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ status: 'success', data: makeTimeline() }),
    )
    vi.stubGlobal('fetch', fetchMock)

    const { container } = render(<ThreatPanel />)

    expect(await screen.findByText('Threat Timeline')).toBeInTheDocument()
    expect(await screen.findByText(/delete pod · web-1/)).toBeInTheDocument()
    expect(screen.getByText(/change role · bob/)).toBeInTheDocument()
    expect(screen.getByText('denied')).toBeInTheDocument()
    expect(screen.getByText('2 related threats')).toBeInTheDocument()
    expect(screen.queryByText(/available to admin sessions only/i)).not.toBeInTheDocument()

    // Chart columns, legend and footer stats.
    const plot = screen.getByRole('img', { name: /Threat timeline: 4 threats over 60 minutes, 2 cluster changes/ })
    expect(plot).toBeInTheDocument()
    expect(screen.getByText(/correlated with threats/)).toBeInTheDocument()
    expect(screen.getByText(/Last 1h · 2 buckets of 2.5m/)).toBeInTheDocument()
    // First bucket has total 3 with 2 critical + 1 high; second has 1 medium.
    expect(container.querySelectorAll('.threat-timeline-seg').length).toBe(3)

    const [url, init] = fetchMock.mock.calls[0]
    expect(url).toBe('/api/threats/timeline?window_minutes=60')
    expect((init as RequestInit).headers).toBeDefined()
  })

  it('re-fetches the timeline when the window changes', async () => {
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      const minutes = Number(new URL(url, 'http://localhost').searchParams.get('window_minutes'))
      return Promise.resolve(
        jsonResponse({ status: 'success', data: makeTimeline({ window_minutes: minutes }) }),
      )
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<ThreatPanel />)
    await screen.findByText('Threat Timeline')
    expect(fetchMock).toHaveBeenCalledWith(
      '/api/threats/timeline?window_minutes=60',
      expect.anything(),
    )

    fireEvent.click(screen.getByRole('button', { name: '15m' }))
    await vi.waitFor(() => {
      expect(fetchMock).toHaveBeenCalledWith(
        '/api/threats/timeline?window_minutes=15',
        expect.anything(),
      )
    })
    expect(screen.getByRole('button', { name: '15m' })).toHaveAttribute('aria-pressed', 'true')
  })

  it('shows a restricted notice for viewers without audit changes', async () => {
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(
        jsonResponse({
          status: 'success',
          data: makeTimeline({
            audit_changes: [],
            audit_restricted: true,
            totals: {
              Critical: 2,
              High: 1,
              Medium: 1,
              Warning: 0,
              total: 4,
              audit_changes: 0,
              correlated_changes: 0,
            },
          }),
        }),
      ),
    )

    render(<ThreatPanel />)
    expect(
      await screen.findByText(/Cluster-change correlation from the audit log is available to admin sessions only\./),
    ).toBeInTheDocument()
    expect(screen.queryByText(/Cluster changes overlaid on the timeline/)).not.toBeInTheDocument()
  })

  it('shows an error with retry when the timeline request fails', async () => {
    const fetchMock = vi.fn().mockResolvedValue(jsonResponse({}, false, 500))
    vi.stubGlobal('fetch', fetchMock)

    render(<ThreatPanel />)
    expect(await screen.findByText('Timeline unavailable (HTTP 500).')).toBeInTheDocument()
    fireEvent.click(screen.getByRole('button', { name: /Retry/ }))
    await vi.waitFor(() => {
      expect(fetchMock.mock.calls.length).toBeGreaterThanOrEqual(2)
    })
  })
})
