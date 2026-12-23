import { render, screen, fireEvent } from '@testing-library/react'
import { describe, it, expect, vi } from 'vitest'
import { AlertsBanner } from './AlertsBanner'
import { pruneDismissedAlerts } from '../context/DashboardContext'
import type { AlertItem } from '../types'

function makeAlert(overrides: Partial<AlertItem>): AlertItem {
  return {
    id: 'alert-1',
    rule: 'ipam_utilization',
    severity: 'warning',
    title: 'IP pool pool-1 utilization above 80%',
    message: 'Pool pool-1 is at 85.0% utilization.',
    ...overrides,
  }
}

describe('AlertsBanner', () => {
  it('renders nothing when there are no alerts', () => {
    const { container } = render(
      <AlertsBanner
        alerts={[]}
        counts={{ total: 0, critical: 0, warning: 0 }}
        onDismiss={vi.fn()}
        onDismissAll={vi.fn()}
      />,
    )
    expect(container.firstChild).toBeNull()
  })

  it('renders alert titles, messages and severity counts', () => {
    const alerts = [
      makeAlert({ id: 'a1', severity: 'critical', title: 'BGP peer down', message: 'peer-1 reported Idle' }),
      makeAlert({ id: 'a2', severity: 'warning', title: 'High IPAM usage', message: 'pool-1 above threshold' }),
    ]
    render(
      <AlertsBanner
        alerts={alerts}
        counts={{ total: 2, critical: 1, warning: 1 }}
        onDismiss={vi.fn()}
        onDismissAll={vi.fn()}
      />,
    )
    expect(screen.getByRole('alert')).toBeInTheDocument()
    expect(screen.getByText('BGP peer down')).toBeInTheDocument()
    expect(screen.getByText(/peer-1 reported Idle/)).toBeInTheDocument()
    expect(screen.getByText('High IPAM usage')).toBeInTheDocument()
    expect(screen.getByText('2 active threshold alerts')).toBeInTheDocument()
    expect(screen.getByText(/1 critical · 1 warning/)).toBeInTheDocument()
    expect(screen.getByRole('alert')).toHaveClass('critical')
  })

  it('calls onDismiss for a single alert and onDismissAll for dismiss all', () => {
    const onDismiss = vi.fn()
    const onDismissAll = vi.fn()
    const alerts = [
      makeAlert({ id: 'a1', title: 'Alert one' }),
      makeAlert({ id: 'a2', title: 'Alert two' }),
    ]
    render(
      <AlertsBanner
        alerts={alerts}
        counts={{ total: 2, critical: 0, warning: 2 }}
        onDismiss={onDismiss}
        onDismissAll={onDismissAll}
      />,
    )

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss alert: Alert one' }))
    expect(onDismiss).toHaveBeenCalledWith('a1')
    expect(onDismissAll).not.toHaveBeenCalled()

    fireEvent.click(screen.getByRole('button', { name: 'Dismiss all' }))
    expect(onDismissAll).toHaveBeenCalledTimes(1)
    // Controlled component: still shows the alerts until the parent applies dismissal.
    expect(screen.getByText('Alert one')).toBeInTheDocument()
  })

  it('prunes dismissals when an alert stops firing so recurrence shows again', () => {
    const alerts = [
      makeAlert({ id: 'recurring', title: 'Recurring alert' }),
      makeAlert({ id: 'still-firing', title: 'Still firing' }),
    ]
    expect(pruneDismissedAlerts(['recurring', 'still-firing'], alerts)).toEqual([
      'recurring',
      'still-firing',
    ])
    // "recurring" stopped firing; its dismissal is forgotten.
    expect(pruneDismissedAlerts(['recurring', 'still-firing'], [alerts[1]])).toEqual([
      'still-firing',
    ])
    // When it fires again it is no longer in the dismissed list.
    expect(pruneDismissedAlerts(['still-firing'], alerts)).toEqual(['still-firing'])
  })
})
