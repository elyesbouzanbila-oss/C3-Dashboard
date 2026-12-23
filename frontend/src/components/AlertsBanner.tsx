import type { AlertCounts, AlertItem } from '../types'
import { Icon } from './Icon'

interface AlertsBannerProps {
  /** Currently visible (not dismissed) alerts */
  alerts: AlertItem[]
  counts: AlertCounts
  onDismiss: (id: string) => void
  onDismissAll: () => void
}

/**
 * Threshold-alert banner shown above the dashboard content. Dismissal state
 * lives in the dashboard context, which clears it when an alert stops firing.
 */
export function AlertsBanner({ alerts, counts, onDismiss, onDismissAll }: AlertsBannerProps) {
  if (alerts.length === 0) return null

  const hasCritical = alerts.some(a => a.severity === 'critical')

  return (
    <div
      className={`alerts-banner ${hasCritical ? 'critical' : 'warning'}`}
      role="alert"
      aria-live="polite"
    >
      <div className="alerts-banner-head">
        <span className="alerts-banner-icon"><Icon name="alert-triangle" size={16} /></span>
        <div className="alerts-banner-summary">
          <strong>{alerts.length} active threshold alert{alerts.length === 1 ? '' : 's'}</strong>
          <span>
            {counts.critical} critical · {counts.warning} warning
          </span>
        </div>
        <button
          type="button"
          className="alerts-banner-dismiss-all"
          onClick={onDismissAll}
        >
          Dismiss all
        </button>
      </div>
      <ul className="alerts-banner-list">
        {alerts.map(alert => (
          <li key={alert.id} className={`alerts-banner-item ${alert.severity}`}>
            <span className={`alerts-banner-severity ${alert.severity}`}>
              {alert.severity === 'critical' ? 'Critical' : 'Warning'}
            </span>
            <span className="alerts-banner-text">
              <strong>{alert.title}</strong> — {alert.message}
            </span>
            <button
              type="button"
              className="alerts-banner-dismiss"
              onClick={() => onDismiss(alert.id)}
              aria-label={`Dismiss alert: ${alert.title}`}
              title="Dismiss alert"
            >
              <Icon name="x" size={13} />
            </button>
          </li>
        ))}
      </ul>
    </div>
  )
}
