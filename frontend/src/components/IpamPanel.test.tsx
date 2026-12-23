import { render, screen, fireEvent, waitFor, within } from '@testing-library/react'
import { describe, it, expect, vi, beforeEach, afterEach } from 'vitest'
import { IpamPanel } from './IpamPanel'
import { useDashboard } from '../context/DashboardContext'
import { clearSession, getSession, saveSession } from '../auth'

vi.mock('../context/DashboardContext', () => ({
  useDashboard: vi.fn(),
}))

// eslint-disable-next-line @typescript-eslint/no-explicit-any
const asPartial = (v: any) => v as any

function jsonResponse(body: unknown, ok = true, status = 200) {
  return {
    ok,
    status,
    json: async () => body,
    text: async () => JSON.stringify(body),
  }
}

const STALE_BLOCKS = [
  {
    name: 'block-worker-1-10-0-0-0',
    cidr: '10.0.0.0/26',
    pool: 'default-ipv4-ippool',
    allocations: 0,
    node: 'worker-1',
  },
  {
    name: 'block-worker-2-10-0-0-64',
    cidr: '10.0.0.64/26',
    pool: 'default-ipv4-ippool',
    allocations: 0,
    node: null,
  },
]

beforeEach(() => {
  clearSession()
  vi.mocked(useDashboard).mockReturnValue(asPartial({
    ipPools: [],
    ipamBlocks: [],
    ipPoolsStatus: 'live',
    ipamStatus: 'live',
    refreshSignal: 0,
  }))
})

afterEach(() => {
  clearSession()
  vi.unstubAllGlobals()
})

describe('IpamPanel stale IPAM cleanup', () => {
  it('lists stale blocks and lets an admin release selected blocks after confirmation', async () => {
    saveSession({ token: 'admin-token', username: 'alice', role: 'admin' })

    let released = false
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === '/api/cni/ipam/stale-blocks/release') {
        released = true
        return Promise.resolve(
          jsonResponse({
            status: 'success',
            data: {
              released: ['block-worker-1-10-0-0-0'],
              released_count: 1,
              skipped: [],
              skipped_count: 0,
              errors: [],
              stale_count: 2,
            },
          }),
        )
      }
      if (url === '/api/cni/ipam/stale-blocks') {
        return Promise.resolve(
          jsonResponse({ status: 'success', data: released ? [STALE_BLOCKS[1]] : STALE_BLOCKS }),
        )
      }
      return Promise.resolve(jsonResponse({ status: 'error' }, false, 404))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<IpamPanel />)

    expect(await screen.findByText('block-worker-1-10-0-0-0')).toBeInTheDocument()
    expect(screen.getByText('10.0.0.64/26')).toBeInTheDocument()
    expect(screen.getByText('2 stale')).toBeInTheDocument()

    // Release Selected is disabled until at least one block is checked.
    const releaseSelected = screen.getByRole('button', { name: /Release Selected/ })
    expect(releaseSelected).toBeDisabled()

    fireEvent.click(screen.getByRole('checkbox', { name: 'Select stale block block-worker-1-10-0-0-0' }))
    expect(releaseSelected).toBeEnabled()
    fireEvent.click(releaseSelected)

    const dialog = screen.getByRole('alertdialog', { name: 'Confirm stale block release' })
    expect(within(dialog).getByText(/Release 1 selected stale IPAM block\?/)).toBeInTheDocument()

    fireEvent.click(within(dialog).getByRole('button', { name: /Confirm release/ }))

    expect(await screen.findByText('Released 1 stale block.')).toBeInTheDocument()
    const releaseCall = fetchMock.mock.calls.find(([url]) => url === '/api/cni/ipam/stale-blocks/release')
    expect(releaseCall).toBeDefined()
    expect((releaseCall?.[1] as RequestInit).method).toBe('POST')
    expect((releaseCall?.[1] as RequestInit).headers).toMatchObject({
      'X-Super-User-Token': 'admin-token',
    })
    expect(JSON.parse((releaseCall?.[1] as RequestInit).body as string)).toEqual({
      all: false,
      names: ['block-worker-1-10-0-0-0'],
    })

    // The list reloads after a successful release.
    await waitFor(() => {
      expect(screen.queryByText('block-worker-1-10-0-0-0')).not.toBeInTheDocument()
    })
    expect(screen.getByText('block-worker-2-10-0-0-64')).toBeInTheDocument()
    expect(screen.getByText('1 stale')).toBeInTheDocument()
  })

  it('supports releasing all stale blocks and reports skipped blocks', async () => {
    saveSession({ token: 'admin-token', username: 'alice', role: 'admin' })
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === '/api/cni/ipam/stale-blocks/release') {
        return Promise.resolve(
          jsonResponse({
            status: 'success',
            data: {
              released: ['block-worker-1-10-0-0-0'],
              released_count: 1,
              skipped: ['block-worker-2-10-0-0-64'],
              skipped_count: 1,
              errors: [],
              stale_count: 1,
            },
          }),
        )
      }
      return Promise.resolve(jsonResponse({ status: 'success', data: STALE_BLOCKS }))
    })
    vi.stubGlobal('fetch', fetchMock)

    render(<IpamPanel />)
    await screen.findByText('block-worker-1-10-0-0-0')

    fireEvent.click(screen.getByRole('button', { name: /Release All/ }))
    const dialog = screen.getByRole('alertdialog', { name: 'Confirm stale block release' })
    expect(within(dialog).getByText(/Release all 2 stale IPAM blocks\?/)).toBeInTheDocument()
    fireEvent.click(within(dialog).getByRole('button', { name: /Confirm release/ }))

    expect(
      await screen.findByText(/Released 1 stale block\. Skipped 1 block that were no longer stale\./),
    ).toBeInTheDocument()
    const releaseCall = fetchMock.mock.calls.find(([url]) => url === '/api/cni/ipam/stale-blocks/release')
    expect(JSON.parse((releaseCall?.[1] as RequestInit).body as string)).toEqual({
      all: true,
      names: [],
    })
  })

  it('shows stale blocks read-only to viewers with no release controls', async () => {
    saveSession({ token: 'viewer-token', username: 'bob', role: 'viewer' })
    const fetchMock = vi.fn().mockResolvedValue(
      jsonResponse({ status: 'success', data: STALE_BLOCKS }),
    )
    vi.stubGlobal('fetch', fetchMock)

    render(<IpamPanel />)

    expect(await screen.findByText('block-worker-1-10-0-0-0')).toBeInTheDocument()
    expect(screen.getByText('Admin role required to release stale IPAM blocks.')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Release All/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Release Selected/ })).not.toBeInTheDocument()
    expect(screen.queryByRole('checkbox')).not.toBeInTheDocument()
    expect(screen.queryByRole('alertdialog')).not.toBeInTheDocument()
  })

  it('shows an empty state when there are no stale blocks', async () => {
    saveSession({ token: 'admin-token', username: 'alice', role: 'admin' })
    vi.stubGlobal(
      'fetch',
      vi.fn().mockResolvedValue(jsonResponse({ status: 'success', data: [] })),
    )

    render(<IpamPanel />)
    expect(await screen.findByText('No stale IPAM blocks')).toBeInTheDocument()
    expect(screen.queryByRole('button', { name: /Release All/ })).not.toBeInTheDocument()
  })

  it('surfaces a release error from the backend', async () => {
    saveSession({ token: 'admin-token', username: 'alice', role: 'admin' })
    const fetchMock = vi.fn().mockImplementation((url: string) => {
      if (url === '/api/cni/ipam/stale-blocks/release') {
        return Promise.resolve(jsonResponse({ detail: 'This action requires an admin role.' }, false, 403))
      }
      return Promise.resolve(jsonResponse({ status: 'success', data: STALE_BLOCKS }))
    })
    vi.stubGlobal('fetch', fetchMock)
    expect(getSession()?.role).toBe('admin')

    render(<IpamPanel />)
    await screen.findByText('block-worker-1-10-0-0-0')
    fireEvent.click(screen.getByRole('button', { name: /Release All/ }))
    fireEvent.click(screen.getByRole('button', { name: /Confirm release/ }))

    expect(await screen.findByText('This action requires an admin role.')).toBeInTheDocument()
  })
})
