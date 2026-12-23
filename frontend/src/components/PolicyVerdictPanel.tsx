import { useMemo, useState } from 'react'
import { useDashboard, useTabSubscription } from '../context/DashboardContext'
import { DataSourceBadge } from './DataSourceBadge'
import { EmptyState } from './EmptyState'
import { Icon } from './Icon'
import type { DataSourceStatus, PolicyVerdictResult, VerdictDirectionResult } from '../types'

const API_BASE_URL = import.meta.env.VITE_API_URL || ''

const PROTOCOLS = ['TCP', 'UDP', 'ICMP', 'ICMPv6', 'SCTP', 'ANY'] as const

function policyLabel(name: string, namespace?: string | null) {
  return namespace ? `${namespace}/${name}` : name
}

function DirectionCard({ title, subtitle, dir }: {
  title: string
  subtitle: string
  dir: VerdictDirectionResult
}) {
  const rule = dir.deciding_rule
  return (
    <div className={`verdict-direction ${dir.allowed ? 'allowed' : 'denied'}`}>
      <div className="verdict-direction-head">
        <div>
          <div className="verdict-direction-title">{title}</div>
          <div className="verdict-direction-sub">{subtitle}</div>
        </div>
        <span className={`verdict-pill ${dir.allowed ? 'allowed' : 'denied'}`}>
          {dir.allowed ? 'Allowed' : 'Denied'}
        </span>
      </div>
      <p className="verdict-direction-summary">{dir.summary}</p>

      {rule && (
        <dl className="verdict-rule">
          <div>
            <dt>Policy</dt>
            <dd>
              <code>{policyLabel(rule.policy_name, rule.policy_namespace)}</code>{' '}
              <span className="badge badge-muted">
                {rule.policy_type === 'GlobalNetworkPolicy' ? 'Global' : 'Namespaced'}
              </span>
            </dd>
          </div>
          <div>
            <dt>Rule</dt>
            <dd>
              #{rule.index + 1} · {rule.direction}
              {rule.policy_order != null ? ` · order ${rule.policy_order}` : ''}
            </dd>
          </div>
          <div>
            <dt>Action</dt>
            <dd>
              <span className={`verdict-action ${rule.action.toLowerCase()}`}>{rule.action}</span>
            </dd>
          </div>
          <div>
            <dt>Protocol</dt>
            <dd>{rule.protocol || 'any'}</dd>
          </div>
          <div>
            <dt>Ports</dt>
            <dd>{rule.ports.length > 0 ? rule.ports.join(', ') : 'all'}</dd>
          </div>
          <div>
            <dt>Peer</dt>
            <dd>
              {rule.peer_selector ? (
                <code className="verdict-selector">{rule.peer_selector}</code>
              ) : rule.peer_nets.length > 0 ? (
                <code className="verdict-selector">{rule.peer_nets.join(', ')}</code>
              ) : rule.peer_namespace_selector ? (
                <code className="verdict-selector">{rule.peer_namespace_selector}</code>
              ) : (
                'any peer'
              )}
            </dd>
          </div>
        </dl>
      )}

      <div className="verdict-selecting">
        <span className="verdict-label">
          {dir.direction} policies on {dir.direction === 'Egress' ? 'source' : 'target'}:
        </span>
        {dir.selecting_policies.length === 0 ? (
          <span className="coverage-no-policies">none</span>
        ) : (
          dir.selecting_policies.map(p => (
            <span key={`${p.namespace || ''}/${p.name}`} className="coverage-policy-tag">
              {policyLabel(p.name, p.namespace)}
            </span>
          ))
        )}
      </div>
    </div>
  )
}

export function PolicyVerdictPanel() {
  useTabSubscription('policies')

  const { pods } = useDashboard()

  const [sourceNs, setSourceNs] = useState('')
  const [sourcePod, setSourcePod] = useState('')
  const [targetNs, setTargetNs] = useState('')
  const [targetPod, setTargetPod] = useState('')
  const [protocol, setProtocol] = useState('TCP')
  const [port, setPort] = useState('80')
  const [checking, setChecking] = useState(false)
  const [result, setResult] = useState<PolicyVerdictResult | null>(null)
  const [status, setStatus] = useState<DataSourceStatus>('unknown')
  const [error, setError] = useState<string | null>(null)

  const namespaces = useMemo(
    () => [...new Set(pods.map(p => p.namespace))].sort(),
    [pods],
  )
  const effectiveSourceNs = sourceNs || namespaces[0] || ''
  const effectiveTargetNs = targetNs || namespaces[0] || ''

  const sourcePods = useMemo(
    () => pods.filter(p => p.namespace === effectiveSourceNs).map(p => p.name).sort(),
    [pods, effectiveSourceNs],
  )
  const targetPods = useMemo(
    () => pods.filter(p => p.namespace === effectiveTargetNs).map(p => p.name).sort(),
    [pods, effectiveTargetNs],
  )

  const portApplicable = protocol !== 'ICMP' && protocol !== 'ICMPv6'

  const handleCheck = async () => {
    if (!effectiveSourceNs || !sourcePod) {
      setResult(null)
      setError('Please select a source pod.')
      return
    }
    if (!effectiveTargetNs || !targetPod) {
      setResult(null)
      setError('Please select a target pod.')
      return
    }
    let portValue: number | null = null
    if (portApplicable) {
      const trimmed = port.trim()
      const parsed = Number(trimmed)
      if (!/^\d+$/.test(trimmed) || parsed < 1 || parsed > 65535) {
        setResult(null)
        setError('Please enter a valid port (1-65535).')
        return
      }
      portValue = parsed
    }

    setChecking(true)
    setError(null)
    try {
      const params = new URLSearchParams({
        source_namespace: effectiveSourceNs,
        source_pod: sourcePod,
        target_namespace: effectiveTargetNs,
        target_pod: targetPod,
        protocol,
      })
      if (portValue !== null) params.set('port', String(portValue))

      const res = await fetch(`${API_BASE_URL}/api/cni/policy-verdict?${params.toString()}`)
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setResult(null)
        setStatus('error')
        setError(body?.detail || body?.error || `Request failed (HTTP ${res.status})`)
        return
      }
      if ((body?.status === 'success' || body?.status === 'mock') && body.data) {
        setResult(body.data as PolicyVerdictResult)
        setStatus(body.status === 'mock' ? 'mock' : 'live')
        setError(null)
      } else {
        setResult(null)
        setStatus('error')
        setError(body?.error || body?.detail || 'Verdict unavailable')
      }
    } catch (err) {
      setResult(null)
      setStatus('error')
      setError(err instanceof Error ? err.message : 'Network error')
    } finally {
      setChecking(false)
    }
  }

  return (
    <div className="subsection verdict-panel">
      <div className="subsection-header">
        <h3>Policy Verdict</h3>
        <DataSourceBadge status={status} label="Policy verdict" />
      </div>

      <p className="verdict-intro">
        Pick two pods and a port. The check reads the Calico policy rules and shows if traffic is
        allowed or denied, and which rule decides. It sends no traffic and creates no test pods.
      </p>

      <div className="verdict-form">
        <div className="verdict-form-group">
          <h4 className="verdict-form-title">Source</h4>
          <div className="verdict-form-row">
            <div className="verdict-field">
              <label className="verdict-field-label" htmlFor="verdict-source-ns">Namespace</label>
              <select
                id="verdict-source-ns"
                className="verdict-select"
                aria-label="Source namespace"
                value={effectiveSourceNs}
                onChange={e => { setSourceNs(e.target.value); setSourcePod('') }}
              >
                {namespaces.length === 0 && <option value="">—</option>}
                {namespaces.map(ns => (
                  <option key={ns} value={ns}>{ns}</option>
                ))}
              </select>
            </div>
            <div className="verdict-field" style={{ flex: 2 }}>
              <label className="verdict-field-label" htmlFor="verdict-source-pod">Pod</label>
              <select
                id="verdict-source-pod"
                className="verdict-select"
                aria-label="Source pod"
                value={sourcePod}
                onChange={e => setSourcePod(e.target.value)}
              >
                <option value="">— Select pod —</option>
                {sourcePods.map(name => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="verdict-form-group">
          <h4 className="verdict-form-title">Target</h4>
          <div className="verdict-form-row">
            <div className="verdict-field">
              <label className="verdict-field-label" htmlFor="verdict-target-ns">Namespace</label>
              <select
                id="verdict-target-ns"
                className="verdict-select"
                aria-label="Target namespace"
                value={effectiveTargetNs}
                onChange={e => { setTargetNs(e.target.value); setTargetPod('') }}
              >
                {namespaces.length === 0 && <option value="">—</option>}
                {namespaces.map(ns => (
                  <option key={ns} value={ns}>{ns}</option>
                ))}
              </select>
            </div>
            <div className="verdict-field" style={{ flex: 2 }}>
              <label className="verdict-field-label" htmlFor="verdict-target-pod">Pod</label>
              <select
                id="verdict-target-pod"
                className="verdict-select"
                aria-label="Target pod"
                value={targetPod}
                onChange={e => setTargetPod(e.target.value)}
              >
                <option value="">— Select pod —</option>
                {targetPods.map(name => (
                  <option key={name} value={name}>{name}</option>
                ))}
              </select>
            </div>
          </div>
        </div>

        <div className="verdict-form-group verdict-form-traffic">
          <h4 className="verdict-form-title">Traffic</h4>
          <div className="verdict-form-row">
            <div className="verdict-field">
              <label className="verdict-field-label" htmlFor="verdict-protocol">Protocol</label>
              <select
                id="verdict-protocol"
                className="verdict-select"
                aria-label="Protocol"
                value={protocol}
                onChange={e => setProtocol(e.target.value)}
              >
                {PROTOCOLS.map(p => (
                  <option key={p} value={p}>{p}</option>
                ))}
              </select>
            </div>
            <div className="verdict-field">
              <label className="verdict-field-label" htmlFor="verdict-port">Port</label>
              <input
                id="verdict-port"
                className="verdict-input"
                aria-label="Port"
                type="number"
                min={1}
                max={65535}
                value={portApplicable ? port : ''}
                disabled={!portApplicable}
                placeholder={portApplicable ? '80' : 'not used'}
                onChange={e => setPort(e.target.value)}
              />
            </div>
          </div>
        </div>

        <button
          type="button"
          className="refresh-btn verdict-check-btn"
          onClick={handleCheck}
          disabled={checking}
        >
          {checking ? (
            <>
              <div className="spinner" style={{ width: '14px', height: '14px', borderWidth: '2px' }} />
              Checking...
            </>
          ) : (
            <>
              <Icon name="check" size={15} />
              Check Policy
            </>
          )}
        </button>
      </div>

      {error && (
        <div className="verdict-error" role="alert">
          <Icon name="alert-triangle" size={15} />
          <span>{error}</span>
        </div>
      )}

      {pods.length === 0 && !result && (
        <EmptyState
          icon={<Icon name="pod" size={48} />}
          message="No pods available"
          submessage="Verdicts need at least one loaded pod and the Calico policies."
        />
      )}

      {result && (
        <div className="verdict-result">
          <div className={`verdict-banner ${result.allowed ? 'allowed' : 'denied'}`} role="status">
            <div className="verdict-banner-icon">
              <Icon name={result.allowed ? 'check' : 'x'} size={26} />
            </div>
            <div className="verdict-banner-text">
              <div className="verdict-banner-title">{result.verdict}</div>
              <div className="verdict-banner-sub">
                <code>{result.source.namespace}/{result.source.name}</code>
                {' → '}
                <code>{result.target.namespace}/{result.target.name}</code>
                {' · '}
                {result.protocol}
                {result.port != null ? `/${result.port}` : ''}
              </div>
            </div>
          </div>

          <div className="verdict-directions">
            <DirectionCard
              title="Egress from source"
              subtitle={`${result.source.namespace}/${result.source.name}`}
              dir={result.directions.egress}
            />
            <DirectionCard
              title="Ingress to target"
              subtitle={`${result.target.namespace}/${result.target.name}`}
              dir={result.directions.ingress}
            />
          </div>

          {result.warnings.length > 0 && (
            <div className="verdict-warnings">
              <div className="verdict-warnings-title">
                <Icon name="alert-triangle" size={14} />
                <span>Notes — parts of the rules this check could not evaluate</span>
              </div>
              <ul>
                {result.warnings.map(w => (
                  <li key={w}>{w}</li>
                ))}
              </ul>
            </div>
          )}

          <p className="verdict-caveat">
            Static check based on Calico NetworkPolicy and GlobalNetworkPolicy rules. It does not
            create test pods or send traffic. Tiers, L7 HTTP rules and named ports are not evaluated.
          </p>
        </div>
      )}

      <style>{`
        .verdict-intro {
          font-size: 13px;
          color: var(--text-secondary);
          line-height: 1.5;
          margin-bottom: 16px;
          max-width: 760px;
        }
        .verdict-form {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 16px 20px;
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius-lg);
          padding: 18px;
          margin-bottom: 18px;
        }
        .verdict-form-group {
          min-width: 0;
        }
        .verdict-form-title {
          font-size: 11px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.5px;
          color: var(--text-tertiary);
          margin-bottom: 10px;
          padding-bottom: 6px;
          border-bottom: 1px solid var(--border);
        }
        .verdict-form-row {
          display: flex;
          gap: 12px;
          flex-wrap: wrap;
        }
        .verdict-field {
          flex: 1;
          min-width: 120px;
        }
        .verdict-field-label {
          display: block;
          font-size: 11px;
          color: var(--text-secondary);
          font-weight: 500;
          margin-bottom: 4px;
        }
        .verdict-select,
        .verdict-input {
          width: 100%;
          padding: 8px 10px;
          background-color: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          color: var(--text);
          font-size: 13px;
          font-family: inherit;
        }
        .verdict-select {
          cursor: pointer;
        }
        .verdict-select:focus,
        .verdict-input:focus {
          outline: none;
          border-color: var(--primary);
        }
        .verdict-input:disabled {
          opacity: 0.5;
          cursor: not-allowed;
        }
        .verdict-check-btn {
          grid-column: 1 / -1;
          justify-content: center;
          padding: 10px 16px;
          font-size: 13px;
          font-weight: 600;
        }
        .verdict-check-btn:not(:disabled) {
          background-color: var(--primary);
          color: var(--on-primary);
          border-color: var(--primary);
        }
        .verdict-error {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 10px 14px;
          margin-bottom: 16px;
          background-color: var(--danger-light);
          border: 1px solid rgba(var(--danger-rgb), 0.4);
          border-radius: var(--radius);
          color: var(--danger);
          font-size: 13px;
        }
        .verdict-result {
          display: flex;
          flex-direction: column;
          gap: 16px;
        }
        .verdict-banner {
          display: flex;
          align-items: center;
          gap: 14px;
          padding: 16px 18px;
          border-radius: var(--radius-lg);
          border: 1px solid var(--border);
          border-left-width: 4px;
          background-color: var(--surface);
        }
        .verdict-banner.allowed {
          border-left-color: var(--success);
          background-color: var(--success-light);
        }
        .verdict-banner.denied {
          border-left-color: var(--danger);
          background-color: var(--danger-light);
        }
        .verdict-banner-icon {
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .verdict-banner.allowed .verdict-banner-icon { color: var(--success); }
        .verdict-banner.denied .verdict-banner-icon { color: var(--danger); }
        .verdict-banner-title {
          font-size: 20px;
          font-weight: 700;
          line-height: 1.2;
        }
        .verdict-banner.allowed .verdict-banner-title { color: var(--success); }
        .verdict-banner.denied .verdict-banner-title { color: var(--danger); }
        .verdict-banner-sub {
          font-size: 12px;
          color: var(--text-secondary);
          margin-top: 4px;
          word-break: break-word;
        }
        .verdict-banner-sub code {
          font-family: var(--font-mono);
          color: var(--text);
        }
        .verdict-directions {
          display: grid;
          grid-template-columns: 1fr 1fr;
          gap: 16px;
        }
        .verdict-direction {
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-top: 3px solid var(--text-tertiary);
          border-radius: var(--radius-lg);
          padding: 16px;
          min-width: 0;
        }
        .verdict-direction.allowed { border-top-color: var(--success); }
        .verdict-direction.denied { border-top-color: var(--danger); }
        .verdict-direction-head {
          display: flex;
          align-items: flex-start;
          justify-content: space-between;
          gap: 10px;
          margin-bottom: 8px;
        }
        .verdict-direction-title {
          font-size: 14px;
          font-weight: 600;
          color: var(--text);
        }
        .verdict-direction-sub {
          font-size: 11px;
          color: var(--text-tertiary);
          font-family: var(--font-mono);
          margin-top: 2px;
          word-break: break-word;
        }
        .verdict-pill {
          display: inline-flex;
          align-items: center;
          padding: 2px 9px;
          border-radius: 12px;
          font-size: 11px;
          font-weight: 700;
          letter-spacing: 0.2px;
          flex-shrink: 0;
        }
        .verdict-pill.allowed {
          background-color: var(--success-light);
          color: var(--success);
        }
        .verdict-pill.denied {
          background-color: var(--danger-light);
          color: var(--danger);
        }
        .verdict-direction-summary {
          font-size: 13px;
          color: var(--text-secondary);
          line-height: 1.5;
          margin-bottom: 12px;
        }
        .verdict-rule {
          margin: 0 0 12px;
          padding: 12px;
          background-color: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          display: grid;
          gap: 7px;
        }
        .verdict-rule > div {
          display: grid;
          grid-template-columns: 74px 1fr;
          gap: 10px;
          align-items: baseline;
        }
        .verdict-rule dt {
          font-size: 11px;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          color: var(--text-tertiary);
        }
        .verdict-rule dd {
          font-size: 12px;
          color: var(--text);
          min-width: 0;
          word-break: break-word;
        }
        .verdict-rule code,
        .verdict-selector {
          font-family: var(--font-mono);
          font-size: 12px;
          color: var(--primary);
        }
        .verdict-action {
          font-weight: 700;
          text-transform: capitalize;
        }
        .verdict-action.allow { color: var(--success); }
        .verdict-action.deny { color: var(--danger); }
        .verdict-action.pass { color: var(--info); }
        .verdict-action.log { color: var(--warning); }
        .verdict-selecting {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 6px;
        }
        .verdict-label {
          font-size: 11px;
          color: var(--text-tertiary);
        }
        .verdict-warnings {
          padding: 12px 14px;
          background-color: var(--warning-light);
          border: 1px solid rgba(var(--warning-rgb), 0.35);
          border-radius: var(--radius);
          font-size: 12px;
          color: var(--text-secondary);
        }
        .verdict-warnings-title {
          display: flex;
          align-items: center;
          gap: 6px;
          font-weight: 600;
          color: var(--warning);
          margin-bottom: 6px;
        }
        .verdict-warnings ul {
          margin: 0;
          padding-left: 20px;
          display: grid;
          gap: 4px;
        }
        .verdict-caveat {
          font-size: 11px;
          color: var(--text-tertiary);
          line-height: 1.5;
        }
        @media (max-width: 900px) {
          .verdict-form,
          .verdict-directions {
            grid-template-columns: 1fr;
          }
        }
      `}</style>
    </div>
  )
}
