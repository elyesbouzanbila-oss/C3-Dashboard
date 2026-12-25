import { useCallback, useEffect, useState } from 'react'
import { useTabSubscription } from '../context/DashboardContext'
import { DataSourceBadge } from './DataSourceBadge'
import { EmptyState } from './EmptyState'
import { Icon } from './Icon'
import { apiJson } from '../api'
import { useSession } from '../auth'
import type {
  DataSourceStatus,
  DriftChange,
  DriftPolicySummary,
  DriftRuleChange,
  PolicyDriftData,
} from '../types'

function formatValue(value: unknown): string {
  if (value === null || value === undefined || value === '') return '(none)'
  if (Array.isArray(value)) return value.length ? value.map(String).join(', ') : '(none)'
  if (typeof value === 'object') return JSON.stringify(value)
  return String(value)
}

function policyDisplay(p: { name: string; namespace?: string | null; type: string }): string {
  return p.namespace ? `${p.namespace}/${p.name}` : p.name
}

function PolicyTable({ title, policies, tone }: {
  title: string
  policies: DriftPolicySummary[]
  tone: 'added' | 'removed'
}) {
  if (policies.length === 0) return null
  return (
    <div className="drift-section">
      <h4 className={`drift-section-title ${tone}`}>
        {title} <span className="drift-count">{policies.length}</span>
      </h4>
      <div className="storage-table-wrapper">
        <table className="storage-table">
          <thead>
            <tr>
              <th>Policy</th>
              <th>Scope</th>
              <th>Selector</th>
              <th>Types</th>
              <th>Rules</th>
            </tr>
          </thead>
          <tbody>
            {policies.map(p => (
              <tr key={`${p.type}|${p.namespace || ''}|${p.name}`}>
                <td className="cell-mono">{policyDisplay(p)}</td>
                <td>
                  <span className="badge badge-muted">
                    {p.type === 'GlobalNetworkPolicy' ? 'Global' : 'Namespaced'}
                  </span>
                </td>
                <td><code className="drift-inline-code">{p.selector || 'all()'}</code></td>
                <td>{(p.policy_type || []).join(', ') || 'Ingress'}</td>
                <td>{p.rule_count}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
    </div>
  )
}

function RuleList({ kind, items }: { kind: 'added' | 'removed'; items: DriftRuleChange[] }) {
  if (items.length === 0) return null
  return (
    <div className="drift-rule-group">
      <span className={`drift-rule-kind ${kind}`}>{kind === 'added' ? 'Added rules' : 'Removed rules'}</span>
      {items.map((item, i) => (
        <pre key={`${kind}-${i}`} className="drift-rule-json">
          {JSON.stringify(item.rule, null, 2)}
        </pre>
      ))}
    </div>
  )
}

function RuleDiff({ change }: { change: DriftChange }) {
  const added = change.added || []
  const removed = change.removed || []
  const modified = change.modified || []
  return (
    <div className="drift-rule-change">
      <div className="drift-field-name">{change.direction || change.field} rules</div>
      {modified.length > 0 && (
        <div className="drift-rule-group">
          <span className="drift-rule-kind modified">Modified rules</span>
          {modified.map((m, i) => (
            <div key={`modified-${i}`} className="drift-rule-pair">
              <div>
                <span className="drift-rule-side before">Before</span>
                <pre className="drift-rule-json">{JSON.stringify(m.before, null, 2)}</pre>
              </div>
              <div>
                <span className="drift-rule-side after">After</span>
                <pre className="drift-rule-json">{JSON.stringify(m.after, null, 2)}</pre>
              </div>
            </div>
          ))}
        </div>
      )}
      <RuleList kind="added" items={added} />
      <RuleList kind="removed" items={removed} />
    </div>
  )
}

export function PolicyDriftPanel() {
  useTabSubscription('policies')

  const session = useSession()
  const isAdmin = session?.role === 'admin'

  const [data, setData] = useState<PolicyDriftData | null>(null)
  const [status, setStatus] = useState<DataSourceStatus>('unknown')
  const [loading, setLoading] = useState(false)
  const [busy, setBusy] = useState<'save' | 'delete' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)
  const [selectedBaselineAt, setSelectedBaselineAt] = useState('')

  const load = useCallback(async (baselineAt: string) => {
    setLoading(true)
    const query = baselineAt ? `?baseline_at=${encodeURIComponent(baselineAt)}` : ''
    const result = await apiJson<PolicyDriftData>(`/api/cni/policies/drift${query}`)
    setLoading(false)
    const body = result.body
    if (!result.ok) {
      setError(result.error || 'Could not load policy drift')
      setStatus('error')
      return
    }
    if ((body?.status === 'success' || body?.status === 'mock') && body.data) {
      setData(body.data)
      setStatus(body.status === 'mock' ? 'mock' : 'live')
      setError(null)
    } else {
      setData(null)
      setStatus('error')
      setError(body?.error || 'Could not load policy drift')
    }
  }, [])

  useEffect(() => {
    const timer = window.setTimeout(() => {
      void load('')
    }, 0)
    return () => window.clearTimeout(timer)
  }, [load])

  const saveBaseline = async () => {
    setBusy('save')
    setError(null)
    setNotice(null)
    const result = await apiJson<{ policy_count: number }>('/api/cni/policies/baseline', {
      method: 'POST', auth: true,
    })
    setBusy(null)
    if (!result.ok || result.body?.status !== 'success' || !result.body.data) {
      setError(result.error || result.body?.error || 'Could not save the baseline')
      return
    }
    setNotice(`Baseline saved with ${result.body.data.policy_count} policies.`)
    setSelectedBaselineAt('')
    await load('')
  }

  const deleteBaseline = async () => {
    setBusy('delete')
    setError(null)
    setNotice(null)
    const result = await apiJson('/api/cni/policies/baseline', { method: 'DELETE', auth: true })
    setBusy(null)
    if (!result.ok || result.body?.status !== 'success') {
      setError(result.error || result.body?.error || 'Could not delete the baseline')
      return
    }
    setNotice('Baseline deleted.')
    setSelectedBaselineAt('')
    await load('')
  }

  const selectBaseline = (savedAt: string) => {
    setSelectedBaselineAt(savedAt)
    setError(null)
    void load(savedAt)
  }

  const drift = data?.drift
  const summary = drift?.summary

  return (
    <div className="subsection drift-panel">
      <div className="subsection-header">
        <h3>Policy Drift</h3>
        <DataSourceBadge status={status} label="Policy drift" />
        <button
          type="button"
          className="refresh-btn"
          onClick={() => { void load(selectedBaselineAt) }}
          disabled={loading}
          title="Reload drift"
        >
          <Icon name="refresh-cw" size={14} />
          {loading ? 'Refreshing...' : 'Refresh'}
        </button>
      </div>

      <p className="drift-intro">
        Save the current Calico policies as a baseline. The dashboard then shows policies added,
        removed or changed since that baseline, with the fields and rules that differ.
      </p>

      {error && (
        <div className="drift-message drift-message-error" role="alert">
          <Icon name="alert-triangle" size={15} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="drift-message drift-message-info" role="status">
          <Icon name="info" size={15} />
          <span>{notice}</span>
        </div>
      )}

      {isAdmin && (
        <div className="drift-actions">
          <button
            type="button"
            className="refresh-btn drift-save-btn"
            onClick={() => { void saveBaseline() }}
            disabled={busy !== null}
          >
            <Icon name="download" size={14} />
            {busy === 'save' ? 'Saving...' : data?.has_baseline ? 'Replace Baseline' : 'Save Baseline'}
          </button>
          {data?.has_baseline && (
            <button
              type="button"
              className="refresh-btn drift-delete-btn"
              onClick={() => { void deleteBaseline() }}
              disabled={busy !== null}
            >
              <Icon name="trash-2" size={14} />
              {busy === 'delete' ? 'Deleting...' : 'Delete Baseline'}
            </button>
          )}
          <span className="drift-admin-hint">Saving or deleting the baseline is written to the audit log.</span>
        </div>
      )}

      {!data && loading && (
        <div className="drift-loading"><div className="spinner" /><span>Loading policy drift...</span></div>
      )}

      {data && !data.has_baseline && (
        <EmptyState
          icon={<Icon name="layers" size={48} />}
          message="No policy baseline saved yet"
          submessage={
            isAdmin
              ? 'Save a baseline to start tracking policy changes. Only an admin can save or delete it.'
              : 'An admin needs to save a baseline before drift can be shown.'
          }
        />
      )}

      {data?.has_baseline && data.baseline && summary && drift && (
        <>
          <div className="drift-baseline-row">
            <div className="drift-baseline">
              <Icon name="clock" size={14} />
              <span>
                Baseline saved {' '}
                <strong>{data.baseline.saved_at ? new Date(data.baseline.saved_at).toLocaleString() : 'unknown time'}</strong>
                {data.baseline.saved_by ? <> by <strong>{data.baseline.saved_by}</strong></> : null}
                {' · '}{data.baseline.policy_count} policies
              </span>
            </div>
            {data.history && data.history.length > 1 && (
              <label className="drift-history-select">
                <span className="drift-history-label">Compare with</span>
                <select
                  aria-label="Baseline to compare with"
                  value={selectedBaselineAt || data.baseline.saved_at || ''}
                  onChange={e => selectBaseline(e.target.value)}
                  disabled={loading}
                >
                  {data.history.map((h, i) => (
                    <option key={h.saved_at || i} value={h.saved_at || ''}>
                      {h.saved_at ? new Date(h.saved_at).toLocaleString() : 'unknown time'}
                      {' · '}{h.saved_by || 'unknown'} · {h.policy_count} policies{i === 0 ? ' (latest)' : ''}
                    </option>
                  ))}
                </select>
              </label>
            )}
          </div>

          <div className="coverage-summary-cards">
            <div className="coverage-summary-card">
              <div className="coverage-summary-icon" style={{ backgroundColor: 'var(--success-light)', color: 'var(--success)' }}>
                <Icon name="plus" size={24} />
              </div>
              <div className="coverage-summary-content">
                <span className="coverage-summary-value" style={{ color: 'var(--success)' }}>{summary.added}</span>
                <span className="coverage-summary-label">Added</span>
              </div>
            </div>
            <div className="coverage-summary-card coverage-card-danger">
              <div className="coverage-summary-icon" style={{ backgroundColor: 'var(--danger-light)', color: 'var(--danger)' }}>
                <Icon name="trash-2" size={24} />
              </div>
              <div className="coverage-summary-content">
                <span className="coverage-summary-value" style={{ color: 'var(--danger)' }}>{summary.removed}</span>
                <span className="coverage-summary-label">Removed</span>
              </div>
            </div>
            <div className="coverage-summary-card">
              <div className="coverage-summary-icon" style={{ backgroundColor: 'var(--warning-light)', color: 'var(--warning)' }}>
                <Icon name="edit" size={24} />
              </div>
              <div className="coverage-summary-content">
                <span className="coverage-summary-value" style={{ color: 'var(--warning)' }}>{summary.changed}</span>
                <span className="coverage-summary-label">Changed</span>
              </div>
            </div>
            <div className="coverage-summary-card">
              <div className="coverage-summary-icon" style={{ backgroundColor: 'var(--purple-light)', color: 'var(--purple)' }}>
                <Icon name="shield" size={24} />
              </div>
              <div className="coverage-summary-content">
                <span className="coverage-summary-value" style={{ color: 'var(--purple)' }}>{summary.unchanged}</span>
                <span className="coverage-summary-label">Unchanged</span>
              </div>
            </div>
          </div>

          {!summary.has_changes ? (
            <div className="drift-message drift-message-ok" role="status">
              <Icon name="check" size={15} />
              <span>No policy changes since the baseline.</span>
            </div>
          ) : (
            <>
              <PolicyTable title="Added policies" policies={drift.added} tone="added" />
              <PolicyTable title="Removed policies" policies={drift.removed} tone="removed" />

              {drift.changed.length > 0 && (
                <div className="drift-section">
                  <h4 className="drift-section-title changed">
                    Changed policies <span className="drift-count">{drift.changed.length}</span>
                  </h4>
                  <div className="drift-changed-list">
                    {drift.changed.map(p => (
                      <div key={`${p.type}|${p.namespace || ''}|${p.name}`} className="drift-policy-card">
                        <div className="drift-policy-head">
                          <span className="badge badge-muted">
                            {p.type === 'GlobalNetworkPolicy' ? 'Global' : 'Namespaced'}
                          </span>
                          <code className="drift-policy-name">{policyDisplay(p)}</code>
                          <span className="drift-policy-selector">
                            selector: <code>{p.selector || 'all()'}</code>
                          </span>
                        </div>
                        <div className="drift-changes">
                          {p.changes.map((c, idx) => (
                            <div key={`${c.field}-${idx}`} className="drift-change">
                              {c.field === 'ingress' || c.field === 'egress' ? (
                                <RuleDiff change={c} />
                              ) : (
                                <div className="drift-field-change">
                                  <span className="drift-field-name">{c.field}</span>
                                  <code className="drift-before">{formatValue(c.before)}</code>
                                  <span className="drift-arrow">→</span>
                                  <code className="drift-after">{formatValue(c.after)}</code>
                                </div>
                              )}
                            </div>
                          ))}
                        </div>
                      </div>
                    ))}
                  </div>
                </div>
              )}
            </>
          )}
        </>
      )}

      <style>{`
        .drift-intro {
          font-size: 13px;
          color: var(--text-secondary);
          line-height: 1.5;
          margin-bottom: 14px;
          max-width: 780px;
        }
        .drift-actions {
          display: flex;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
          margin-bottom: 16px;
        }
        .drift-save-btn {
          background-color: var(--primary-light);
          border-color: var(--primary);
          color: var(--primary);
          font-weight: 600;
        }
        .drift-delete-btn:hover {
          color: var(--danger);
          border-color: var(--danger);
          background-color: var(--danger-light);
        }
        .drift-admin-hint {
          font-size: 11px;
          color: var(--text-tertiary);
        }
        .drift-loading {
          display: flex;
          align-items: center;
          gap: 10px;
          padding: 30px 0;
          color: var(--text-secondary);
          font-size: 13px;
        }
        .drift-message {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 10px 14px;
          margin-bottom: 14px;
          border-radius: var(--radius);
          font-size: 13px;
        }
        .drift-message-error {
          background-color: var(--danger-light);
          border: 1px solid rgba(var(--danger-rgb), 0.4);
          color: var(--danger);
        }
        .drift-message-info {
          background-color: var(--info-light);
          border: 1px solid rgba(var(--info-rgb), 0.35);
          color: var(--text-secondary);
        }
        .drift-message-ok {
          background-color: var(--success-light);
          border: 1px solid rgba(var(--success-rgb), 0.35);
          color: var(--success);
        }
        .drift-baseline {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 12px;
          color: var(--text-secondary);
          padding: 10px 14px;
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          margin-bottom: 16px;
        }
        .drift-section {
          margin-bottom: 20px;
        }
        .drift-section-title {
          font-size: 13px;
          font-weight: 600;
          margin-bottom: 10px;
          display: flex;
          align-items: center;
          gap: 8px;
          color: var(--text);
        }
        .drift-section-title.added { color: var(--success); }
        .drift-section-title.removed { color: var(--danger); }
        .drift-section-title.changed { color: var(--warning); }
        .drift-count {
          font-size: 11px;
          padding: 1px 8px;
          border-radius: 10px;
          background-color: var(--surface);
          border: 1px solid var(--border);
          color: var(--text-secondary);
        }
        .drift-inline-code {
          font-family: var(--font-mono);
          font-size: 12px;
          color: var(--primary);
        }
        .drift-changed-list {
          display: flex;
          flex-direction: column;
          gap: 12px;
        }
        .drift-policy-card {
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius-lg);
          padding: 14px 16px;
        }
        .drift-policy-head {
          display: flex;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
          margin-bottom: 10px;
        }
        .drift-policy-name {
          font-family: var(--font-mono);
          font-size: 13px;
          font-weight: 600;
          color: var(--text);
        }
        .drift-policy-selector {
          font-size: 12px;
          color: var(--text-tertiary);
        }
        .drift-policy-selector code {
          font-family: var(--font-mono);
          color: var(--primary);
        }
        .drift-changes {
          display: flex;
          flex-direction: column;
          gap: 10px;
        }
        .drift-change {
          padding: 10px 12px;
          background-color: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
        }
        .drift-field-change {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
          font-size: 12px;
        }
        .drift-field-name {
          font-size: 11px;
          font-weight: 600;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          color: var(--text-tertiary);
          margin-bottom: 6px;
        }
        .drift-field-change .drift-field-name {
          margin-bottom: 0;
          min-width: 110px;
        }
        .drift-before,
        .drift-after {
          font-family: var(--font-mono);
          font-size: 12px;
          padding: 2px 7px;
          border-radius: 4px;
          word-break: break-word;
        }
        .drift-before {
          background-color: var(--danger-light);
          color: var(--danger);
        }
        .drift-after {
          background-color: var(--success-light);
          color: var(--success);
        }
        .drift-arrow {
          color: var(--text-tertiary);
        }
        .drift-rule-change {
          display: flex;
          flex-direction: column;
          gap: 8px;
          font-size: 12px;
        }
        .drift-rule-group {
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .drift-rule-kind {
          font-size: 11px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.4px;
        }
        .drift-rule-kind.added { color: var(--success); }
        .drift-rule-kind.removed { color: var(--danger); }
        .drift-rule-kind.modified { color: var(--warning); }
        .drift-rule-pair {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 10px;
        }
        .drift-rule-side {
          display: block;
          font-size: 10px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          margin-bottom: 4px;
        }
        .drift-rule-side.before { color: var(--danger); }
        .drift-rule-side.after { color: var(--success); }
        .drift-rule-json {
          margin: 0;
          padding: 8px 10px;
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          font-family: var(--font-mono);
          font-size: 11px;
          line-height: 1.45;
          color: var(--text-secondary);
          overflow-x: auto;
          white-space: pre-wrap;
          word-break: break-word;
        }
        .drift-baseline-row {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
          margin-bottom: 16px;
        }
        .drift-baseline-row .drift-baseline {
          margin-bottom: 0;
        }
        .drift-history-select {
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 12px;
          color: var(--text-secondary);
        }
        .drift-history-label {
          font-size: 11px;
          font-weight: 600;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          color: var(--text-tertiary);
        }
        .drift-history-select select {
          max-width: 320px;
          padding: 6px 8px;
          background-color: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          color: var(--text);
          font-size: 12px;
          font-family: inherit;
        }
        @media (max-width: 760px) {
          .drift-rule-pair {
            grid-template-columns: 1fr;
          }
        }
      `}</style>
    </div>
  )
}
