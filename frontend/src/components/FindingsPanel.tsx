import { useCallback, useEffect, useMemo, useState } from 'react'
import { apiJson } from '../api'
import { useSession } from '../auth'
import { DataSourceBadge } from './DataSourceBadge'
import { EmptyState } from './EmptyState'
import { Icon } from './Icon'
import type {
  DataSourceStatus,
  FindingCategory,
  FindingItem,
  FindingsReport,
  FindingSeverity,
} from '../types'

const CATEGORY_ORDER: FindingCategory[] = [
  'exposed-pod',
  'no-default-deny',
  'bgp-down',
  'ipam-high',
  'privileged-pod',
]

const CATEGORY_LABELS: Record<FindingCategory, string> = {
  'exposed-pod': 'Exposed pods',
  'no-default-deny': 'No default-deny',
  'bgp-down': 'BGP down',
  'ipam-high': 'IPAM threshold',
  'privileged-pod': 'Privileged pods',
}

const SEVERITY_RANK: Record<FindingSeverity, number> = {
  critical: 0,
  high: 1,
  medium: 2,
  low: 3,
}

function FindingCard({ finding, isAdmin, busy, onToggleAck }: {
  finding: FindingItem
  isAdmin: boolean
  busy: boolean
  onToggleAck: (finding: FindingItem) => void
}) {
  const acknowledged = Boolean(finding.acknowledged)
  return (
    <div className={`finding-card severity-${finding.severity} ${acknowledged ? 'acknowledged' : ''}`}>
      <div className="finding-card-head">
        <span className={`finding-severity ${finding.severity}`}>{finding.severity}</span>
        <span className="finding-category">{CATEGORY_LABELS[finding.category] || finding.category}</span>
        {finding.namespace && <span className="coverage-ns-tag">{finding.namespace}</span>}
        {acknowledged && <span className="badge badge-muted">Acknowledged</span>}
        <span className="finding-target"><code>{finding.target}</code></span>
        {isAdmin && (
          <button
            type="button"
            className="refresh-btn finding-ack-btn"
            onClick={() => onToggleAck(finding)}
            disabled={busy}
            aria-label={`${acknowledged ? 'Restore' : 'Dismiss'} finding: ${finding.title}`}
            title={acknowledged ? 'Show this finding again' : 'Hide this finding from the open list'}
          >
            <Icon name={acknowledged ? 'refresh-cw' : 'check'} size={13} />
            {busy ? 'Saving...' : acknowledged ? 'Restore' : 'Dismiss'}
          </button>
        )}
      </div>
      <h4 className="finding-title">{finding.title}</h4>
      <p className="finding-detail">{finding.detail}</p>
      <div className="finding-suggestion">
        <Icon name="info" size={13} />
        <span>{finding.suggestion}</span>
      </div>
      {acknowledged && (finding.acknowledged_by || finding.acknowledged_at) && (
        <p className="finding-ack-meta">
          Acknowledged
          {finding.acknowledged_by ? ` by ${finding.acknowledged_by}` : ''}
          {finding.acknowledged_at ? ` at ${new Date(finding.acknowledged_at).toLocaleString()}` : ''}
        </p>
      )}
    </div>
  )
}

export function FindingsPanel() {
  const session = useSession()
  const isAdmin = session?.role === 'admin'

  const [report, setReport] = useState<FindingsReport | null>(null)
  const [status, setStatus] = useState<DataSourceStatus>('unknown')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<'all' | FindingCategory>('all')
  const [showAcknowledged, setShowAcknowledged] = useState(false)
  const [ackBusyId, setAckBusyId] = useState<string | null>(null)

  const load = useCallback(async () => {
    setLoading(true)
    const result = await apiJson<FindingsReport>('/api/findings')
    setLoading(false)
    const body = result.body
    if (!result.ok) {
      setError(result.error || 'Could not load findings')
      setStatus('error')
      return
    }
    if ((body?.status === 'success' || body?.status === 'mock') && body.data) {
      setReport(body.data)
      setStatus(body.status === 'mock' ? 'mock' : 'live')
      setError(null)
    } else {
      setReport(null)
      setStatus('error')
      setError(body?.error || 'Could not load findings')
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const toggleAck = useCallback(async (finding: FindingItem) => {
    const next = !finding.acknowledged
    setAckBusyId(finding.id)
    setError(null)
    const result = await apiJson<{
      id: string
      acknowledged: boolean
      acknowledged_at?: string
      acknowledged_by?: string
    }>('/api/findings/ack', {
      method: 'POST',
      body: { id: finding.id, acknowledged: next },
      auth: true,
    })
    setAckBusyId(null)
    if (!result.ok || result.body?.status !== 'success') {
      setError(result.error || result.body?.error || 'Could not update the finding acknowledgement.')
      return
    }
    const ackData = result.body?.data
    setReport(prev => prev ? {
      ...prev,
      findings: prev.findings.map(f => (
        f.id === finding.id
          ? {
            ...f,
            acknowledged: next,
            acknowledged_at: ackData?.acknowledged_at ?? null,
            acknowledged_by: ackData?.acknowledged_by ?? null,
          }
          : f
      )),
    } : prev)
  }, [])

  const allFindings = report?.findings ?? []
  const openFindings = useMemo(
    () => (report?.findings ?? []).filter(f => !f.acknowledged),
    [report],
  )
  const acknowledgedCount = allFindings.length - openFindings.length

  const activeFindings = useMemo(
    () => (report ? (showAcknowledged ? report.findings : openFindings) : []),
    [report, showAcknowledged, openFindings],
  )

  const visible = useMemo(() => {
    const items = filter === 'all'
      ? activeFindings
      : activeFindings.filter(f => f.category === filter)
    return [...items].sort((a, b) => SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity])
  }, [activeFindings, filter])

  const categories = useMemo(() => {
    const counts = new Map<FindingCategory, number>()
    for (const f of activeFindings) counts.set(f.category, (counts.get(f.category) || 0) + 1)
    return CATEGORY_ORDER.filter(c => (counts.get(c) || 0) > 0)
  }, [activeFindings])

  const openSummary = useMemo(() => {
    const counts = { total: openFindings.length, urgent: 0, medium: 0, low: 0 }
    for (const f of openFindings) {
      if (f.severity === 'critical' || f.severity === 'high') counts.urgent += 1
      else if (f.severity === 'medium') counts.medium += 1
      else if (f.severity === 'low') counts.low += 1
    }
    return counts
  }, [openFindings])

  return (
    <div className="subsection findings-panel">
      <div className="subsection-header">
        <h3>Exposure Findings</h3>
        <DataSourceBadge status={status} label="Findings data" />
        <button
          type="button"
          className="refresh-btn"
          onClick={() => { void load() }}
          disabled={loading}
          title="Reload findings"
        >
          <Icon name="refresh-cw" size={14} />
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      <p className="findings-intro">
        One prioritized list of problems to fix first: exposed pods, namespaces without
        default-deny, BGP sessions down, IPAM pools over the threshold, and privileged or root
        containers. High-severity items are listed first. Admins can dismiss a finding to keep
        the open list focused.
      </p>

      {error && (
        <div className="findings-message findings-message-error" role="alert">
          <Icon name="alert-triangle" size={15} />
          <span>{error}</span>
        </div>
      )}

      {!report && loading && (
        <div className="findings-loading"><div className="spinner" /><span>Loading findings...</span></div>
      )}

      {report && (
        <>
          <div className="findings-summary-grid">
            <div className="findings-summary-card">
              <span className="findings-summary-value">{openSummary.total}</span>
              <span className="findings-summary-label">Open findings</span>
            </div>
            <div className="findings-summary-card high">
              <span className="findings-summary-value">{openSummary.urgent}</span>
              <span className="findings-summary-label">Critical + High</span>
            </div>
            <div className="findings-summary-card medium">
              <span className="findings-summary-value">{openSummary.medium}</span>
              <span className="findings-summary-label">Medium</span>
            </div>
            <div className="findings-summary-card low">
              <span className="findings-summary-value">{openSummary.low}</span>
              <span className="findings-summary-label">Low</span>
            </div>
            {acknowledgedCount > 0 && (
              <div className="findings-summary-card acknowledged">
                <span className="findings-summary-value">{acknowledgedCount}</span>
                <span className="findings-summary-label">Acknowledged</span>
              </div>
            )}
          </div>

          <div className="findings-filter-row">
            <button
              type="button"
              className={`security-chip ${filter === 'all' ? 'active' : ''}`}
              onClick={() => setFilter('all')}
            >
              All ({activeFindings.length})
            </button>
            {categories.map(cat => {
              const count = activeFindings.filter(f => f.category === cat).length
              return (
                <button
                  key={cat}
                  type="button"
                  className={`security-chip ${filter === cat ? 'active' : ''}`}
                  onClick={() => setFilter(cat)}
                >
                  {CATEGORY_LABELS[cat]} ({count})
                </button>
              )
            })}
            {acknowledgedCount > 0 && (
              <button
                type="button"
                className={`security-chip findings-ack-toggle ${showAcknowledged ? 'active' : ''}`}
                aria-pressed={showAcknowledged}
                onClick={() => setShowAcknowledged(prev => !prev)}
              >
                {showAcknowledged ? 'Hide acknowledged' : `Show acknowledged (${acknowledgedCount})`}
              </button>
            )}
          </div>

          {report.warnings.length > 0 && (
            <div className="findings-warnings">
              <div className="findings-warnings-title">
                <Icon name="alert-triangle" size={14} />
                <span>Notes</span>
              </div>
              <ul>
                {report.warnings.map(w => <li key={w}>{w}</li>)}
              </ul>
            </div>
          )}

          {allFindings.length === 0 ? (
            <EmptyState
              icon={<Icon name="check" size={48} />}
              message="No findings"
              submessage="No exposed pods, missing default-deny, down BGP peers, full IPAM pools or privileged containers were found."
            />
          ) : openFindings.length === 0 && !showAcknowledged ? (
            <EmptyState
              icon={<Icon name="check" size={48} />}
              message="All findings acknowledged"
              submessage="Dismissed findings stay hidden until you restore them or show acknowledged items."
            />
          ) : visible.length === 0 ? (
            <EmptyState
              icon={<Icon name="search" size={48} />}
              message="No findings in this category"
              submessage="Pick another category or show all findings."
            />
          ) : (
            <div className="findings-list">
              {visible.map(f => (
                <FindingCard
                  key={f.id}
                  finding={f}
                  isAdmin={isAdmin}
                  busy={ackBusyId === f.id}
                  onToggleAck={finding => { void toggleAck(finding) }}
                />
              ))}
            </div>
          )}

          <p className="findings-caveat">
            IPAM pools are flagged at {report.ipam_threshold_pct}% utilization. This page refreshes
            when you open it or press Refresh. Acknowledged findings are saved on the backend and
            stay hidden until restored.
          </p>
        </>
      )}

      <style>{`
        .findings-intro {
          font-size: 13px;
          color: var(--text-secondary);
          line-height: 1.5;
          margin-bottom: 14px;
          max-width: 820px;
        }
        .findings-loading {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 30px 0;
          color: var(--text-secondary);
          font-size: 13px;
        }
        .findings-message {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 10px 14px;
          margin-bottom: 14px;
          border-radius: var(--radius);
          font-size: 13px;
        }
        .findings-message-error {
          background-color: var(--danger-light);
          border: 1px solid rgba(var(--danger-rgb), 0.4);
          color: var(--danger);
        }
        .findings-summary-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(150px, 1fr));
          gap: 12px;
          margin-bottom: 16px;
        }
        .findings-summary-card {
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius-lg);
          padding: 14px 16px;
          display: flex;
          flex-direction: column;
          gap: 2px;
        }
        .findings-summary-value {
          font-size: 24px;
          font-weight: 700;
          line-height: 1.1;
          color: var(--text);
        }
        .findings-summary-card.high .findings-summary-value { color: var(--warning); }
        .findings-summary-card.medium .findings-summary-value { color: var(--primary); }
        .findings-summary-card.low .findings-summary-value { color: var(--info); }
        .findings-summary-card.acknowledged .findings-summary-value { color: var(--text-secondary); }
        .findings-summary-label {
          font-size: 12px;
          color: var(--text-secondary);
          font-weight: 500;
        }
        .findings-filter-row {
          display: flex;
          flex-wrap: wrap;
          gap: 8px;
          margin-bottom: 16px;
        }
        .findings-ack-toggle {
          margin-left: auto;
        }
        .findings-warnings {
          padding: 12px 14px;
          margin-bottom: 16px;
          background-color: var(--warning-light);
          border: 1px solid rgba(var(--warning-rgb), 0.35);
          border-radius: var(--radius);
          font-size: 12px;
          color: var(--text-secondary);
        }
        .findings-warnings-title {
          display: flex;
          align-items: center;
          gap: 6px;
          font-weight: 600;
          color: var(--warning);
          margin-bottom: 6px;
        }
        .findings-warnings ul {
          margin: 0;
          padding-left: 20px;
          display: grid;
          gap: 4px;
        }
        .findings-list {
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .finding-card {
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-left: 3px solid var(--text-tertiary);
          border-radius: var(--radius);
          padding: 14px 16px;
        }
        .finding-card.severity-critical,
        .finding-card.severity-high { border-left-color: var(--danger); }
        .finding-card.severity-medium { border-left-color: var(--warning); }
        .finding-card.severity-low { border-left-color: var(--info); }
        .finding-card.acknowledged {
          opacity: 0.65;
          border-left-color: var(--text-tertiary);
        }
        .finding-card-head {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
          margin-bottom: 8px;
        }
        .finding-severity {
          display: inline-flex;
          align-items: center;
          padding: 2px 8px;
          border-radius: 10px;
          font-size: 10px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.5px;
        }
        .finding-severity.critical,
        .finding-severity.high {
          background-color: var(--danger-light);
          color: var(--danger);
        }
        .finding-severity.medium {
          background-color: var(--warning-light);
          color: var(--warning);
        }
        .finding-severity.low {
          background-color: var(--info-light);
          color: var(--info);
        }
        .finding-category {
          font-size: 11px;
          font-weight: 600;
          color: var(--text-secondary);
        }
        .finding-target {
          margin-left: auto;
          font-size: 11px;
          color: var(--text-tertiary);
        }
        .finding-target code {
          font-family: var(--font-mono);
          color: var(--text-secondary);
        }
        .finding-ack-btn {
          padding: 4px 8px;
          font-size: 11px;
        }
        .finding-title {
          font-size: 14px;
          font-weight: 600;
          color: var(--text);
          margin: 0 0 4px;
          line-height: 1.4;
        }
        .finding-detail {
          font-size: 13px;
          color: var(--text-secondary);
          line-height: 1.5;
          margin: 0 0 8px;
        }
        .finding-suggestion {
          display: flex;
          align-items: flex-start;
          gap: 6px;
          font-size: 12px;
          color: var(--text-tertiary);
          line-height: 1.45;
        }
        .finding-suggestion svg {
          flex-shrink: 0;
          margin-top: 2px;
        }
        .finding-ack-meta {
          margin: 8px 0 0;
          font-size: 11px;
          color: var(--text-tertiary);
        }
        .findings-caveat {
          margin-top: 16px;
          font-size: 11px;
          color: var(--text-tertiary);
          line-height: 1.5;
        }
      `}</style>
    </div>
  )
}
