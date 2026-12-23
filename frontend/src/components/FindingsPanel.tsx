import { useCallback, useEffect, useMemo, useState } from 'react'
import { DataSourceBadge } from './DataSourceBadge'
import { EmptyState } from './EmptyState'
import { Icon } from './Icon'
import type {
  DataSourceStatus,
  FindingCategory,
  FindingItem,
  FindingSeverity,
  FindingsReport,
} from '../types'

const API_BASE_URL = import.meta.env.VITE_API_URL || ''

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

function FindingCard({ finding }: { finding: FindingItem }) {
  return (
    <div className={`finding-card severity-${finding.severity}`}>
      <div className="finding-card-head">
        <span className={`finding-severity ${finding.severity}`}>{finding.severity}</span>
        <span className="finding-category">{CATEGORY_LABELS[finding.category] || finding.category}</span>
        {finding.namespace && <span className="coverage-ns-tag">{finding.namespace}</span>}
        <span className="finding-target"><code>{finding.target}</code></span>
      </div>
      <h4 className="finding-title">{finding.title}</h4>
      <p className="finding-detail">{finding.detail}</p>
      <div className="finding-suggestion">
        <Icon name="info" size={13} />
        <span>{finding.suggestion}</span>
      </div>
    </div>
  )
}

export function FindingsPanel() {
  const [report, setReport] = useState<FindingsReport | null>(null)
  const [status, setStatus] = useState<DataSourceStatus>('unknown')
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)
  const [filter, setFilter] = useState<'all' | FindingCategory>('all')

  const load = useCallback(async () => {
    setLoading(true)
    try {
      const res = await fetch(`${API_BASE_URL}/api/findings`)
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setError(`Request failed (HTTP ${res.status})`)
        setStatus('error')
        return
      }
      if ((body?.status === 'success' || body?.status === 'mock') && body.data) {
        setReport(body.data as FindingsReport)
        setStatus(body.status === 'mock' ? 'mock' : 'live')
        setError(null)
      } else {
        setReport(null)
        setStatus('error')
        setError(body?.error || 'Could not load findings')
      }
    } catch (e) {
      setStatus('error')
      setError(e instanceof Error ? e.message : 'Network error')
    } finally {
      setLoading(false)
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const visible = useMemo(() => {
    if (!report) return []
    const items = filter === 'all'
      ? report.findings
      : report.findings.filter(f => f.category === filter)
    return [...items].sort((a, b) => {
      const bySeverity = SEVERITY_RANK[a.severity] - SEVERITY_RANK[b.severity]
      return bySeverity !== 0 ? bySeverity : 0
    })
  }, [report, filter])

  const categories = useMemo(() => {
    if (!report) return []
    return CATEGORY_ORDER.filter(c => (report.by_category[c] || 0) > 0)
  }, [report])

  const summary = report?.summary
  const urgent = summary ? (summary.critical || 0) + (summary.high || 0) : 0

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
        containers. High-severity items are listed first.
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

      {report && summary && (
        <>
          <div className="findings-summary-grid">
            <div className="findings-summary-card">
              <span className="findings-summary-value">{summary.total}</span>
              <span className="findings-summary-label">Total findings</span>
            </div>
            <div className="findings-summary-card high">
              <span className="findings-summary-value">{urgent}</span>
              <span className="findings-summary-label">Critical + High</span>
            </div>
            <div className="findings-summary-card medium">
              <span className="findings-summary-value">{summary.medium}</span>
              <span className="findings-summary-label">Medium</span>
            </div>
            <div className="findings-summary-card low">
              <span className="findings-summary-value">{summary.low}</span>
              <span className="findings-summary-label">Low</span>
            </div>
          </div>

          <div className="findings-filter-row">
            <button
              type="button"
              className={`security-chip ${filter === 'all' ? 'active' : ''}`}
              onClick={() => setFilter('all')}
            >
              All ({report.findings.length})
            </button>
            {categories.map(cat => (
              <button
                key={cat}
                type="button"
                className={`security-chip ${filter === cat ? 'active' : ''}`}
                onClick={() => setFilter(cat)}
              >
                {CATEGORY_LABELS[cat]} ({report.by_category[cat] || 0})
              </button>
            ))}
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

          {report.findings.length === 0 ? (
            <EmptyState
              icon={<Icon name="check" size={48} />}
              message="No findings"
              submessage="No exposed pods, missing default-deny, down BGP peers, full IPAM pools or privileged containers were found."
            />
          ) : visible.length === 0 ? (
            <EmptyState
              icon={<Icon name="search" size={48} />}
              message="No findings in this category"
              submessage="Pick another category or show all findings."
            />
          ) : (
            <div className="findings-list">
              {visible.map(f => <FindingCard key={f.id} finding={f} />)}
            </div>
          )}

          <p className="findings-caveat">
            IPAM pools are flagged at {report.ipam_threshold_pct}% utilization. This page is
            read-only and refreshes when you open it or press Refresh.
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
