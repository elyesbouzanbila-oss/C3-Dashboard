import { useMemo, useState } from 'react'
import { useDashboard, useTabSubscription } from '../context/DashboardContext'
import { DataSourceBadge } from './DataSourceBadge'
import { Icon } from './Icon'
import { getSession, handleAuthFailure } from '../auth'
import type {
  DataSourceStatus,
  PolicyDraftPayload,
  PolicySimulationResult,
} from '../types'

const API_BASE_URL = import.meta.env.VITE_API_URL || ''

type Direction = 'ingress' | 'egress'
type PolicyKind = 'NetworkPolicy' | 'GlobalNetworkPolicy'

interface DraftRuleForm {
  action: string
  protocol: string
  ports: string
  peer: string
  /** Original raw rule kept so fields the form does not edit (nets, notSelector, ...) survive. */
  raw?: Record<string, unknown>
}

interface DraftForm {
  name: string
  type: PolicyKind
  namespace: string
  selector: string
  order: string
  tier: string
  namespace_selector: string
  policy_type: Array<'Ingress' | 'Egress'>
  ingress: DraftRuleForm[]
  egress: DraftRuleForm[]
}

const ACTIONS = ['Allow', 'Deny', 'Pass', 'Log']
const PROTOCOLS = ['', 'TCP', 'UDP', 'ICMP', 'ICMPv6', 'SCTP']

function emptyForm(): DraftForm {
  return {
    name: '',
    type: 'GlobalNetworkPolicy',
    namespace: '',
    selector: '',
    order: '',
    tier: '',
    namespace_selector: '',
    policy_type: ['Ingress'],
    ingress: [],
    egress: [],
  }
}

function emptyRule(): DraftRuleForm {
  return { action: 'Allow', protocol: '', ports: '', peer: '' }
}

function authHeaders(): Record<string, string> {
  const h: Record<string, string> = { 'Content-Type': 'application/json' }
  const session = getSession()
  if (session?.token) h['X-Super-User-Token'] = session.token
  return h
}

function apiError(body: unknown, res: Response): string {
  const b = body as { detail?: unknown; error?: string } | null
  if (b && typeof b.detail === 'string') return b.detail
  if (b && Array.isArray(b.detail)) {
    const parts = (b.detail as Array<{ loc?: unknown[]; msg?: string }>)
      .map(d => {
        const field = Array.isArray(d.loc) ? d.loc.slice(1).join('.') : ''
        return field ? `${field}: ${d.msg}` : d.msg
      })
      .filter(Boolean)
    if (parts.length) return parts.join('; ')
  }
  if (b && typeof b.error === 'string') return b.error
  return `Request failed (HTTP ${res.status})`
}

function ruleToForm(raw: Record<string, unknown> | undefined, direction: Direction): DraftRuleForm {
  const r = raw || {}
  const peerBlock = (direction === 'ingress' ? r.source : r.destination) as
    | Record<string, unknown>
    | undefined
  const dest = r.destination as Record<string, unknown> | undefined
  const ports = Array.isArray(dest?.ports)
    ? (dest?.ports as unknown[]).map(p => String(p)).join(', ')
    : ''
  return {
    action: typeof r.action === 'string' ? r.action : 'Allow',
    protocol: typeof r.protocol === 'string' ? r.protocol : '',
    ports,
    peer: typeof peerBlock?.selector === 'string' ? peerBlock.selector : '',
    raw: r,
  }
}

function parsePorts(text: string): Array<number | string> {
  const ports: Array<number | string> = []
  for (const part of text.split(',')) {
    const token = part.trim()
    if (!token) continue
    if (/^\d+$/.test(token)) ports.push(Number(token))
    else ports.push(token)
  }
  return ports
}

function formRuleToRaw(rule: DraftRuleForm, direction: Direction): Record<string, unknown> {
  const raw: Record<string, unknown> = { ...(rule.raw || {}) }
  raw.action = rule.action || 'Allow'
  const protocol = rule.protocol.trim()
  if (protocol) raw.protocol = protocol.toUpperCase()
  else delete raw.protocol

  const peer = rule.peer.trim()
  const ports = parsePorts(rule.ports)

  if (direction === 'ingress') {
    const source: Record<string, unknown> = { ...((raw.source as Record<string, unknown>) || {}) }
    if (peer) source.selector = peer
    else delete source.selector
    raw.source = source
    const destination: Record<string, unknown> = {
      ...((raw.destination as Record<string, unknown>) || {}),
    }
    if (ports.length > 0) destination.ports = ports
    else delete destination.ports
    raw.destination = destination
  } else {
    const destination: Record<string, unknown> = {
      ...((raw.destination as Record<string, unknown>) || {}),
    }
    if (peer) destination.selector = peer
    else delete destination.selector
    if (ports.length > 0) destination.ports = ports
    else delete destination.ports
    raw.destination = destination
  }
  return raw
}

function buildPayload(form: DraftForm): PolicyDraftPayload {
  const name = form.name.trim()
  if (!name) throw new Error('Policy name is required.')
  if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(name)) {
    throw new Error('Policy name must be lowercase letters, digits and hyphens.')
  }
  if (form.type === 'NetworkPolicy') {
    const ns = form.namespace.trim()
    if (!ns) throw new Error('Namespace is required for a NetworkPolicy.')
    if (!/^[a-z0-9]([-a-z0-9]*[a-z0-9])?$/.test(ns)) {
      throw new Error('Namespace must be lowercase letters, digits and hyphens.')
    }
  }
  if (form.policy_type.length === 0) throw new Error('Select at least one direction: Ingress or Egress.')
  let order: number | null = null
  if (form.order.trim() !== '') {
    const parsed = Number(form.order)
    if (!Number.isFinite(parsed)) throw new Error('Order must be a number.')
    order = parsed
  }
  return {
    name,
    type: form.type,
    namespace: form.type === 'NetworkPolicy' ? form.namespace.trim() : null,
    selector: form.selector.trim(),
    order,
    tier: form.tier || null,
    namespace_selector: form.namespace_selector || null,
    policy_type: form.policy_type,
    ingress: form.ingress.map(r => formRuleToRaw(r, 'ingress')),
    egress: form.egress.map(r => formRuleToRaw(r, 'egress')),
  }
}

function RuleEditor({ direction, rules, onChange }: {
  direction: Direction
  rules: DraftRuleForm[]
  onChange: (rules: DraftRuleForm[]) => void
}) {
  const title = direction === 'ingress' ? 'Ingress rules' : 'Egress rules'
  const peerPlaceholder = direction === 'ingress'
    ? "Source selector, e.g. app == 'api-server' (empty = any)"
    : "Destination selector, e.g. app == 'database' (empty = any)"

  const update = (index: number, patch: Partial<DraftRuleForm>) => {
    onChange(rules.map((r, i) => (i === index ? { ...r, ...patch } : r)))
  }

  return (
    <div className="sim-rules">
      <div className="sim-rules-head">
        <span className="sim-label">{title}</span>
        <button type="button" className="refresh-btn" onClick={() => onChange([...rules, emptyRule()])}>
          <Icon name="plus" size={13} /> Add rule
        </button>
      </div>
      {rules.length === 0 ? (
        <div className="sim-rules-empty">
          No {direction} rules. The implicit default for selected pods applies to this direction.
        </div>
      ) : (
        rules.map((rule, index) => (
          <div className="sim-rule-row" key={index}>
            <div className="sim-rule-top">
              <span className="sim-rule-index">#{index + 1}</span>
              <select
                className="sim-input sim-input-narrow"
                aria-label={`${title} rule ${index + 1} action`}
                value={rule.action}
                onChange={e => update(index, { action: e.target.value })}
              >
                {ACTIONS.map(a => <option key={a} value={a}>{a}</option>)}
              </select>
              <select
                className="sim-input sim-input-narrow"
                aria-label={`${title} rule ${index + 1} protocol`}
                value={rule.protocol}
                onChange={e => update(index, { protocol: e.target.value })}
              >
                {PROTOCOLS.map(p => <option key={p || 'any'} value={p}>{p || 'Any protocol'}</option>)}
              </select>
              <input
                className="sim-input sim-input-ports"
                aria-label={`${title} rule ${index + 1} ports`}
                placeholder="Ports: 80, 443 or 8000:9000 (empty = all)"
                value={rule.ports}
                onChange={e => update(index, { ports: e.target.value })}
              />
              <button
                type="button"
                className="sim-rule-remove"
                aria-label={`Remove ${title} rule ${index + 1}`}
                title="Remove rule"
                onClick={() => onChange(rules.filter((_, i) => i !== index))}
              >
                <Icon name="trash-2" size={14} />
              </button>
            </div>
            <input
              className="sim-input"
              aria-label={`${title} rule ${index + 1} peer selector`}
              placeholder={peerPlaceholder}
              value={rule.peer}
              onChange={e => update(index, { peer: e.target.value })}
            />
          </div>
        ))
      )}
    </div>
  )
}

export function PolicySimulatorPanel() {
  useTabSubscription('policies')

  const { pods, cniPolicies } = useDashboard()

  const [form, setForm] = useState<DraftForm>(emptyForm)
  const [loadKey, setLoadKey] = useState('')
  const [simResult, setSimResult] = useState<PolicySimulationResult | null>(null)
  const [simulatedPayload, setSimulatedPayload] = useState<string | null>(null)
  const [status, setStatus] = useState<DataSourceStatus>('unknown')
  const [busy, setBusy] = useState<'simulate' | 'apply' | 'load' | null>(null)
  const [error, setError] = useState<string | null>(null)
  const [notice, setNotice] = useState<string | null>(null)

  const namespaces = useMemo(
    () => [...new Set(pods.map(p => p.namespace))].sort(),
    [pods],
  )
  const sortedPolicies = useMemo(
    () => [...(cniPolicies || [])].sort((a, b) => {
      const ka = `${a.type}|${a.namespace || ''}|${a.name}`
      const kb = `${b.type}|${b.namespace || ''}|${b.name}`
      return ka.localeCompare(kb)
    }),
    [cniPolicies],
  )

  const formPayload = useMemo<PolicyDraftPayload | null>(() => {
    try {
      return buildPayload(form)
    } catch {
      return null
    }
  }, [form])
  const formPayloadJson = formPayload ? JSON.stringify(formPayload) : null
  const canApply = Boolean(
    simResult && formPayload && simulatedPayload && simulatedPayload === formPayloadJson,
  )

  const patchForm = (patch: Partial<DraftForm>) => {
    setForm(prev => ({ ...prev, ...patch }))
    setNotice(null)
  }

  const toggleDirection = (direction: 'Ingress' | 'Egress') => {
    setForm(prev => {
      const has = prev.policy_type.includes(direction)
      const next = has
        ? prev.policy_type.filter(d => d !== direction)
        : [...prev.policy_type, direction]
      return { ...prev, policy_type: next }
    })
    setNotice(null)
  }

  const handleLoadExisting = async (key: string) => {
    setLoadKey(key)
    setError(null)
    setNotice(null)
    if (!key) return
    const [type, namespace, name] = key.split('|')
    setBusy('load')
    try {
      const params = new URLSearchParams({ name, type })
      if (namespace) params.set('namespace', namespace)
      const res = await fetch(`${API_BASE_URL}/api/cni/policies/draft?${params.toString()}`, {
        headers: authHeaders(),
      })
      handleAuthFailure(res)
      const body = await res.json().catch(() => null)
      if (!res.ok || !body || (body.status !== 'success' && body.status !== 'mock') || !body.data) {
        setError(apiError(body, res))
        return
      }
      const d = body.data as {
        name: string
        type: PolicyKind
        namespace?: string | null
        selector?: string
        order?: number | null
        tier?: string | null
        namespace_selector?: string | null
        policy_type?: string[]
        ingress?: Array<Record<string, unknown>>
        egress?: Array<Record<string, unknown>>
      }
      setForm({
        name: d.name,
        type: d.type,
        namespace: d.namespace || '',
        selector: d.selector || '',
        order: d.order != null ? String(d.order) : '',
        tier: d.tier || '',
        namespace_selector: d.namespace_selector || '',
        policy_type: (d.policy_type && d.policy_type.length > 0
          ? d.policy_type.filter((t): t is 'Ingress' | 'Egress' => t === 'Ingress' || t === 'Egress')
          : ['Ingress']),
        ingress: (d.ingress || []).map(r => ruleToForm(r, 'ingress')),
        egress: (d.egress || []).map(r => ruleToForm(r, 'egress')),
      })
      setSimResult(null)
      setSimulatedPayload(null)
      setNotice(`Loaded policy "${d.name}". Change it and simulate to see the effect.`)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error')
    } finally {
      setBusy(null)
    }
  }

  const handleSimulate = async () => {
    setError(null)
    setNotice(null)
    let payload: PolicyDraftPayload
    try {
      payload = buildPayload(form)
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Invalid draft')
      return
    }
    setBusy('simulate')
    try {
      const res = await fetch(`${API_BASE_URL}/api/cni/policies/simulate`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(payload),
      })
      handleAuthFailure(res)
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setSimResult(null)
        setSimulatedPayload(null)
        setError(apiError(body, res))
        return
      }
      if ((body?.status === 'success' || body?.status === 'mock') && body.data) {
        setSimResult(body.data as PolicySimulationResult)
        setSimulatedPayload(JSON.stringify(payload))
        setStatus(body.status === 'mock' ? 'mock' : 'live')
        if (body.status === 'mock') setNotice('Simulation used demo data.')
      } else {
        setSimResult(null)
        setSimulatedPayload(null)
        setError(body?.error || 'Simulation failed')
      }
    } catch (e) {
      setSimResult(null)
      setSimulatedPayload(null)
      setError(e instanceof Error ? e.message : 'Network error')
    } finally {
      setBusy(null)
    }
  }

  const handleApply = async () => {
    if (!formPayload || !canApply) return
    setError(null)
    setNotice(null)
    setBusy('apply')
    try {
      const res = await fetch(`${API_BASE_URL}/api/cni/policies/apply`, {
        method: 'POST',
        headers: authHeaders(),
        body: JSON.stringify(formPayload),
      })
      handleAuthFailure(res)
      const body = await res.json().catch(() => null)
      if (!res.ok) {
        setError(apiError(body, res))
        return
      }
      if (body?.status === 'success') {
        setNotice(`Policy "${formPayload.name}" was applied to the cluster. The apply step is in the audit log.`)
        setSimResult(null)
        setSimulatedPayload(null)
      } else {
        setError(body?.error || 'Apply failed')
      }
    } catch (e) {
      setError(e instanceof Error ? e.message : 'Network error')
    } finally {
      setBusy(null)
    }
  }

  return (
    <div className="subsection sim-panel">
      <div className="subsection-header">
        <h3>Policy What-if Simulator</h3>
        <DataSourceBadge status={status} label="Simulation data" />
      </div>

      <p className="sim-intro">
        Draft or edit a policy and see which pods it selects and which pods become covered or
        exposed. Nothing changes in the cluster until you apply. Admin only.
      </p>

      <div className="sim-card">
        <div className="sim-load-row">
          <label className="sim-field-label" htmlFor="sim-load-existing">Start from an existing policy</label>
          <select
            id="sim-load-existing"
            className="sim-input"
            value={loadKey}
            disabled={busy !== null}
            onChange={e => { void handleLoadExisting(e.target.value) }}
          >
            <option value="">— New draft policy —</option>
            {sortedPolicies.map(p => {
              const key = `${p.type}|${p.namespace || ''}|${p.name}`
              return (
                <option key={key} value={key}>
                  {p.type === 'GlobalNetworkPolicy' ? 'Global' : p.namespace}/{p.name}
                </option>
              )
            })}
          </select>
        </div>

        <div className="sim-grid">
          <div className="sim-field">
            <label className="sim-field-label" htmlFor="sim-name">Name</label>
            <input
              id="sim-name"
              className="sim-input"
              placeholder="e.g. allow-api-ingress"
              value={form.name}
              onChange={e => patchForm({ name: e.target.value })}
            />
          </div>
          <div className="sim-field">
            <label className="sim-field-label" htmlFor="sim-type">Scope</label>
            <select
              id="sim-type"
              className="sim-input"
              value={form.type}
              onChange={e => patchForm({
                type: e.target.value as PolicyKind,
                namespace: e.target.value === 'GlobalNetworkPolicy' ? '' : form.namespace,
              })}
            >
              <option value="GlobalNetworkPolicy">GlobalNetworkPolicy</option>
              <option value="NetworkPolicy">NetworkPolicy (one namespace)</option>
            </select>
          </div>
          {form.type === 'NetworkPolicy' ? (
            <div className="sim-field">
              <label className="sim-field-label" htmlFor="sim-namespace">Namespace</label>
              <select
                id="sim-namespace"
                className="sim-input"
                value={form.namespace}
                onChange={e => patchForm({ namespace: e.target.value })}
              >
                <option value="">— Select namespace —</option>
                {namespaces.map(ns => <option key={ns} value={ns}>{ns}</option>)}
              </select>
            </div>
          ) : (
            <div className="sim-field">
              <label className="sim-field-label" htmlFor="sim-ns-selector">Namespace selector (optional)</label>
              <input
                id="sim-ns-selector"
                className="sim-input"
                placeholder="e.g. projectcalico.org/name == 'production'"
                value={form.namespace_selector}
                onChange={e => patchForm({ namespace_selector: e.target.value })}
              />
            </div>
          )}
          <div className="sim-field">
            <label className="sim-field-label" htmlFor="sim-selector">Pod selector (empty = all pods)</label>
            <input
              id="sim-selector"
              className="sim-input"
              placeholder="e.g. app == 'frontend'"
              value={form.selector}
              onChange={e => patchForm({ selector: e.target.value })}
            />
          </div>
          <div className="sim-field">
            <label className="sim-field-label" htmlFor="sim-order">Order (optional, lower runs first)</label>
            <input
              id="sim-order"
              className="sim-input"
              placeholder="e.g. 500"
              value={form.order}
              onChange={e => patchForm({ order: e.target.value })}
            />
          </div>
          <div className="sim-field">
            <span className="sim-field-label">Policy types</span>
            <div className="sim-toggle-row">
              {(['Ingress', 'Egress'] as const).map(dir => (
                <button
                  key={dir}
                  type="button"
                  className={`sim-type-btn ${form.policy_type.includes(dir) ? 'active' : ''}`}
                  aria-pressed={form.policy_type.includes(dir)}
                  onClick={() => toggleDirection(dir)}
                >
                  <Icon name={form.policy_type.includes(dir) ? 'check' : 'circle'} size={12} />
                  {dir}
                </button>
              ))}
            </div>
          </div>
        </div>

        {form.policy_type.includes('Ingress') && (
          <RuleEditor
            direction="ingress"
            rules={form.ingress}
            onChange={rules => patchForm({ ingress: rules })}
          />
        )}
        {form.policy_type.includes('Egress') && (
          <RuleEditor
            direction="egress"
            rules={form.egress}
            onChange={rules => patchForm({ egress: rules })}
          />
        )}

        <div className="sim-actions">
          <button
            type="button"
            className="refresh-btn sim-simulate-btn"
            onClick={() => { void handleSimulate() }}
            disabled={busy !== null}
          >
            <Icon name="eye" size={15} />
            {busy === 'simulate' ? 'Simulating...' : 'Simulate'}
          </button>
          <button
            type="button"
            className="refresh-btn sim-apply-btn"
            onClick={() => { void handleApply() }}
            disabled={!canApply || busy !== null}
            title={canApply ? 'Write this policy to the cluster' : 'Run a simulation of the current draft first'}
          >
            <Icon name="check" size={15} />
            {busy === 'apply' ? 'Applying...' : 'Apply Policy to Cluster'}
          </button>
          {!canApply && simResult !== null && (
            <span className="sim-apply-hint">Simulate the current draft before applying.</span>
          )}
        </div>
      </div>

      {error && (
        <div className="sim-message sim-message-error" role="alert">
          <Icon name="alert-triangle" size={15} />
          <span>{error}</span>
        </div>
      )}
      {notice && (
        <div className="sim-message sim-message-info" role="status">
          <Icon name="info" size={15} />
          <span>{notice}</span>
        </div>
      )}

      {simResult && (
        <div className="sim-result">
          <div className="sim-result-head">
            <h4 className="sim-result-title">
              Simulation result
              <span className="badge badge-muted" style={{ marginLeft: 8 }}>
                {simResult.replaces_existing ? 'Replaces existing policy' : 'New policy'}
              </span>
            </h4>
            <span className="sim-result-policy">
              <code>{simResult.policy.namespace ? `${simResult.policy.namespace}/` : ''}{simResult.policy.name}</code>
              {' · '}selector <code>{simResult.policy.selector || 'all()'}</code>
            </span>
          </div>

          <div className="coverage-summary-cards">
            <div className="coverage-summary-card">
              <div className="coverage-summary-icon" style={{ backgroundColor: 'var(--primary-light)', color: 'var(--primary)' }}>
                <Icon name="pod" size={24} />
              </div>
              <div className="coverage-summary-content">
                <span className="coverage-summary-value" style={{ color: 'var(--primary)' }}>{simResult.selected_count}</span>
                <span className="coverage-summary-label">Pods selected by draft</span>
              </div>
            </div>
            <div className="coverage-summary-card">
              <div className="coverage-summary-icon" style={{ backgroundColor: 'var(--success-light)', color: 'var(--success)' }}>
                <Icon name="shield" size={24} />
              </div>
              <div className="coverage-summary-content">
                <span className="coverage-summary-value" style={{ color: 'var(--success)' }}>{simResult.newly_covered_count}</span>
                <span className="coverage-summary-label">Newly covered</span>
              </div>
            </div>
            <div className="coverage-summary-card coverage-card-danger">
              <div className="coverage-summary-icon" style={{ backgroundColor: 'var(--danger-light)', color: 'var(--danger)' }}>
                <Icon name="unlock" size={24} />
              </div>
              <div className="coverage-summary-content">
                <span className="coverage-summary-value" style={{ color: 'var(--danger)' }}>{simResult.newly_exposed_count}</span>
                <span className="coverage-summary-label">Newly exposed</span>
              </div>
            </div>
            <div className="coverage-summary-card">
              <div className="coverage-summary-icon" style={{ backgroundColor: 'var(--purple-light)', color: 'var(--purple)' }}>
                <Icon name="layers" size={24} />
              </div>
              <div className="coverage-summary-content">
                <span className="coverage-summary-value" style={{ color: 'var(--purple)' }}>
                  {simResult.exposed_before} → {simResult.exposed_after}
                </span>
                <span className="coverage-summary-label">Exposed pods before → after</span>
              </div>
            </div>
          </div>

          {simResult.selected_count === 0 && (
            <div className="sim-message sim-message-info">
              <Icon name="info" size={15} />
              <span>This draft selects no pods. Check the selector or namespace scope.</span>
            </div>
          )}

          {simResult.changes.length > 0 && (
            <div className="storage-table-wrapper" style={{ marginBottom: 16 }}>
              <table className="storage-table">
                <thead>
                  <tr>
                    <th>Pod</th>
                    <th>Change</th>
                    <th>Covered by (after)</th>
                  </tr>
                </thead>
                <tbody>
                  {simResult.changes.map(c => (
                    <tr key={`${c.namespace}/${c.pod_name}`}>
                      <td className="cell-mono">{c.namespace}/{c.pod_name}</td>
                      <td>
                        <span className={`sim-change-pill ${c.change}`}>
                          {c.change === 'became_covered' ? 'Became covered' : 'Became exposed'}
                        </span>
                      </td>
                      <td>
                        {c.after_policies.length === 0 ? (
                          <span className="coverage-no-policies">(none)</span>
                        ) : (
                          <div className="coverage-policy-list">
                            {c.after_policies.slice(0, 4).map(name => (
                              <span key={name} className="coverage-policy-tag">{name}</span>
                            ))}
                            {c.after_policies.length > 4 && (
                              <span className="coverage-policy-more">+{c.after_policies.length - 4}</span>
                            )}
                          </div>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {simResult.changes.length === 0 && (
            <p className="sim-no-change">Coverage does not change: no pod becomes covered or exposed.</p>
          )}

          {simResult.selected_pods.length > 0 && (
            <div className="sim-selected">
              <span className="sim-field-label">Pods selected by the draft</span>
              <div className="sim-chip-list">
                {simResult.selected_pods.slice(0, 40).map(p => (
                  <span key={`${p.namespace}/${p.pod_name}`} className="coverage-policy-tag">
                    {p.namespace}/{p.pod_name}
                  </span>
                ))}
                {simResult.selected_pods.length > 40 && (
                  <span className="coverage-policy-more">+{simResult.selected_pods.length - 40} more</span>
                )}
              </div>
            </div>
          )}

          {simResult.warnings.length > 0 && (
            <div className="sim-warnings">
              <div className="sim-warnings-title">
                <Icon name="alert-triangle" size={14} />
                <span>Notes</span>
              </div>
              <ul>
                {simResult.warnings.map(w => <li key={w}>{w}</li>)}
              </ul>
            </div>
          )}

          {simResult.namespace_summary.length > 0 && (
            <div className="storage-table-wrapper">
              <table className="storage-table">
                <thead>
                  <tr>
                    <th>Namespace</th>
                    <th>Pods</th>
                    <th>Exposed before</th>
                    <th>Exposed after</th>
                  </tr>
                </thead>
                <tbody>
                  {simResult.namespace_summary.map(ns => (
                    <tr key={ns.namespace}>
                      <td><span className="coverage-ns-tag">{ns.namespace}</span></td>
                      <td>{ns.total}</td>
                      <td>{ns.exposed_before}</td>
                      <td>{ns.exposed_after}</td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}
        </div>
      )}

      <style>{`
        .sim-intro {
          font-size: 13px;
          color: var(--text-secondary);
          line-height: 1.5;
          margin-bottom: 14px;
          max-width: 780px;
        }
        .sim-card {
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius-lg);
          padding: 18px;
          display: flex;
          flex-direction: column;
          gap: 16px;
          margin-bottom: 16px;
        }
        .sim-load-row {
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .sim-grid {
          display: grid;
          grid-template-columns: repeat(auto-fit, minmax(220px, 1fr));
          gap: 14px;
        }
        .sim-field {
          display: flex;
          flex-direction: column;
          gap: 4px;
          min-width: 0;
        }
        .sim-field-label,
        .sim-label {
          font-size: 11px;
          font-weight: 600;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          color: var(--text-tertiary);
        }
        .sim-input {
          width: 100%;
          padding: 8px 10px;
          background-color: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          color: var(--text);
          font-size: 13px;
          font-family: inherit;
        }
        .sim-input:focus {
          outline: none;
          border-color: var(--primary);
        }
        .sim-input:disabled {
          opacity: 0.6;
        }
        .sim-input-narrow {
          width: auto;
          min-width: 106px;
        }
        .sim-input-ports {
          flex: 1;
          min-width: 160px;
        }
        .sim-toggle-row {
          display: flex;
          gap: 8px;
          padding-top: 2px;
        }
        .sim-type-btn {
          display: inline-flex;
          align-items: center;
          gap: 5px;
          padding: 7px 12px;
          background-color: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          color: var(--text-secondary);
          font-size: 12px;
          font-weight: 500;
          cursor: pointer;
        }
        .sim-type-btn.active {
          background-color: var(--primary-light);
          border-color: var(--primary);
          color: var(--primary);
        }
        .sim-rules {
          display: flex;
          flex-direction: column;
          gap: 10px;
          padding-top: 12px;
          border-top: 1px solid var(--border);
        }
        .sim-rules-head {
          display: flex;
          align-items: center;
          justify-content: space-between;
          gap: 10px;
        }
        .sim-rules-empty {
          font-size: 12px;
          color: var(--text-tertiary);
          font-style: italic;
        }
        .sim-rule-row {
          display: flex;
          flex-direction: column;
          gap: 8px;
          padding: 10px;
          background-color: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
        }
        .sim-rule-top {
          display: flex;
          align-items: center;
          gap: 8px;
          flex-wrap: wrap;
        }
        .sim-rule-index {
          font-size: 11px;
          font-family: var(--font-mono);
          color: var(--text-tertiary);
          min-width: 22px;
        }
        .sim-rule-remove {
          display: inline-flex;
          align-items: center;
          justify-content: center;
          padding: 6px;
          background: none;
          border: 1px solid var(--border);
          border-radius: var(--radius);
          color: var(--text-tertiary);
          cursor: pointer;
        }
        .sim-rule-remove:hover {
          color: var(--danger);
          border-color: var(--danger);
        }
        .sim-actions {
          display: flex;
          align-items: center;
          gap: 10px;
          flex-wrap: wrap;
        }
        .sim-simulate-btn:not(:disabled) {
          background-color: var(--primary);
          border-color: var(--primary);
          color: var(--on-primary);
          font-weight: 600;
          padding: 8px 16px;
        }
        .sim-apply-btn:not(:disabled) {
          background-color: var(--success-light);
          border-color: var(--success);
          color: var(--success);
          font-weight: 600;
          padding: 8px 16px;
        }
        .sim-apply-hint {
          font-size: 12px;
          color: var(--text-tertiary);
        }
        .sim-message {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 10px 14px;
          margin-bottom: 14px;
          border-radius: var(--radius);
          font-size: 13px;
        }
        .sim-message-error {
          background-color: var(--danger-light);
          border: 1px solid rgba(var(--danger-rgb), 0.4);
          color: var(--danger);
        }
        .sim-message-info {
          background-color: var(--info-light);
          border: 1px solid rgba(var(--info-rgb), 0.35);
          color: var(--text-secondary);
        }
        .sim-result {
          display: flex;
          flex-direction: column;
          gap: 14px;
        }
        .sim-result-head {
          display: flex;
          align-items: baseline;
          justify-content: space-between;
          gap: 12px;
          flex-wrap: wrap;
        }
        .sim-result-title {
          font-size: 15px;
          font-weight: 600;
          color: var(--text);
          display: flex;
          align-items: center;
        }
        .sim-result-policy {
          font-size: 12px;
          color: var(--text-tertiary);
        }
        .sim-result-policy code {
          font-family: var(--font-mono);
          color: var(--primary);
        }
        .sim-change-pill {
          display: inline-flex;
          padding: 2px 9px;
          border-radius: 12px;
          font-size: 11px;
          font-weight: 600;
        }
        .sim-change-pill.became_covered {
          background-color: var(--success-light);
          color: var(--success);
        }
        .sim-change-pill.became_exposed {
          background-color: var(--danger-light);
          color: var(--danger);
        }
        .sim-no-change {
          font-size: 13px;
          color: var(--text-secondary);
        }
        .sim-selected {
          display: flex;
          flex-direction: column;
          gap: 6px;
        }
        .sim-chip-list {
          display: flex;
          flex-wrap: wrap;
          gap: 6px;
        }
        .sim-warnings {
          padding: 12px 14px;
          background-color: var(--warning-light);
          border: 1px solid rgba(var(--warning-rgb), 0.35);
          border-radius: var(--radius);
          font-size: 12px;
          color: var(--text-secondary);
        }
        .sim-warnings-title {
          display: flex;
          align-items: center;
          gap: 6px;
          font-weight: 600;
          color: var(--warning);
          margin-bottom: 6px;
        }
        .sim-warnings ul {
          margin: 0;
          padding-left: 20px;
          display: grid;
          gap: 4px;
        }
      `}</style>
    </div>
  )
}
