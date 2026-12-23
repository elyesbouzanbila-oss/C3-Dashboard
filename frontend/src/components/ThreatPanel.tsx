import { useState, useMemo, useCallback, useEffect } from 'react'
import { useDashboard, useTabSubscription } from '../context/DashboardContext'
import type { ThreatEvent, ThreatTimelineData, ThreatTimelineBucket } from '../types'
import { EmptyState } from './EmptyState'
import { Skeleton } from './Skeleton'
import { getPriorityColor } from '../utils'
import { Icon } from './Icon'
import { getSession } from '../auth'

const API_BASE_URL = import.meta.env.VITE_API_URL || ''
const SEVERITIES = ['Critical', 'High', 'Medium', 'Warning'] as const

const TIMELINE_WINDOWS = [
  { minutes: 15, label: '15m' },
  { minutes: 60, label: '1h' },
  { minutes: 360, label: '6h' },
  { minutes: 1440, label: '24h' },
] as const

const TIMELINE_REFRESH_MS = 30_000

function formatBucketTime(startSeconds: number, bucketSeconds: number): string {
  const date = new Date(startSeconds * 1000)
  if (bucketSeconds >= 3600) {
    return `${date.toLocaleDateString([], { month: 'short', day: 'numeric' })} ${date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })}`
  }
  return date.toLocaleTimeString([], { hour: '2-digit', minute: '2-digit' })
}

function formatChangeTime(tsSeconds: number): string {
  return new Date(tsSeconds * 1000).toLocaleTimeString([], {
    hour: '2-digit', minute: '2-digit', second: '2-digit',
  })
}

function ThreatTimelineChart({ data }: { data: ThreatTimelineData }) {
  const { buckets, bucket_seconds: bucketSeconds } = data
  const maxThreats = Math.max(1, ...buckets.map(b => b.total))
  const labelEvery = Math.max(1, Math.ceil(buckets.length / 8))

  return (
    <div className="threat-timeline">
      <div className="threat-timeline-legend" aria-hidden="true">
        {SEVERITIES.map(sev => (
          <span key={sev} className="threat-timeline-legend-item">
            <span className="threat-timeline-swatch" style={{ backgroundColor: getPriorityColor(sev) }} />
            {sev}
          </span>
        ))}
        <span className="threat-timeline-legend-item threat-timeline-legend-change">
          <span className="threat-timeline-legend-marker" />
          Cluster change
        </span>
        <span className="threat-timeline-legend-scale">peak {Math.max(...buckets.map(b => b.total))} / bucket</span>
      </div>

      <div className="threat-timeline-plot" role="img" aria-label={`Threat timeline: ${data.totals.total} threats over ${data.window_minutes} minutes, ${data.totals.audit_changes} cluster changes`}>
        {buckets.map((b: ThreatTimelineBucket, idx: number) => {
          const timeLabel = formatBucketTime(b.start, bucketSeconds)
          const showLabel = idx % labelEvery === 0 || idx === buckets.length - 1
          const tooltip = `${new Date(b.start * 1000).toLocaleString()} — ${b.total} threat${b.total === 1 ? '' : 's'} (${b.Critical}C / ${b.High}H / ${b.Medium}M / ${b.Warning}W), ${b.audit_changes} cluster change${b.audit_changes === 1 ? '' : 's'}`
          return (
            <div key={b.start} className="threat-timeline-col" title={tooltip}>
              <div className="threat-timeline-marker-lane">
                {b.audit_changes > 0 && (
                  <span
                    className="threat-timeline-marker"
                    title={`${b.audit_changes} cluster change${b.audit_changes === 1 ? '' : 's'}`}
                  />
                )}
              </div>
              <div className="threat-timeline-bar-area">
                {b.total === 0 ? (
                  <span className="threat-timeline-zero" />
                ) : (
                  SEVERITIES.map(sev => {
                    const count = b[sev]
                    if (!count) return null
                    return (
                      <span
                        key={sev}
                        className="threat-timeline-seg"
                        style={{
                          height: `${(count / maxThreats) * 100}%`,
                          backgroundColor: getPriorityColor(sev),
                        }}
                      />
                    )
                  })
                )}
              </div>
              <span className="threat-timeline-tick">{showLabel ? timeLabel : '\u00a0'}</span>
            </div>
          )
        })}
      </div>

      <div className="threat-timeline-footer">
        <div className="threat-timeline-stats">
          <span><strong>{data.totals.total}</strong> threat{data.totals.total === 1 ? '' : 's'}</span>
          <span><strong>{data.totals.audit_changes}</strong> cluster change{data.totals.audit_changes === 1 ? '' : 's'}</span>
          <span className={data.totals.correlated_changes > 0 ? 'correlated' : ''}>
            <strong>{data.totals.correlated_changes}</strong> correlated with threats
          </span>
        </div>
        <span className="threat-timeline-window-label">
          Last {data.window_minutes >= 60 ? `${data.window_minutes / 60}h` : `${data.window_minutes}m`} · {buckets.length} buckets of {bucketSeconds >= 60 ? `${bucketSeconds / 60}m` : `${bucketSeconds}s`}
        </span>
      </div>

      {data.audit_changes.length > 0 ? (
        <div className="threat-timeline-changes">
          <div className="threat-timeline-changes-head">
            <Icon name="shield" size={13} />
            <span>Cluster changes overlaid on the timeline</span>
          </div>
          <ul className="threat-timeline-change-list">
            {data.audit_changes.slice(0, 8).map(change => (
              <li key={change.id} className={`threat-timeline-change ${change.related_threats > 0 ? 'correlated' : ''}`}>
                <span className="threat-timeline-change-time">{formatChangeTime(change.ts)}</span>
                <span className={`threat-timeline-change-action ${change.success ? '' : 'failed'}`}>
                  {change.action}{change.target ? ` · ${change.target}` : ''}
                </span>
                {!change.success && <span className="badge badge-muted">denied</span>}
                {change.related_threats > 0 && (
                  <span className="threat-timeline-correlation" title={`${change.related_threats} threat event(s) within ${data.correlation_window_seconds}s of this change`}>
                    <Icon name="zap" size={11} />
                    {change.related_threats} related threat{change.related_threats === 1 ? '' : 's'}
                  </span>
                )}
              </li>
            ))}
          </ul>
        </div>
      ) : data.audit_restricted ? (
        <div className="threat-timeline-restricted">
          <Icon name="lock" size={13} />
          <span>Cluster-change correlation from the audit log is available to admin sessions only.</span>
        </div>
      ) : (
        <div className="threat-timeline-restricted">
          <Icon name="shield" size={13} />
          <span>No cluster changes recorded in this window.</span>
        </div>
      )}
    </div>
  )
}

function getRelativeTime(timestamp: string): string {
  const now = Date.now()
  const time = new Date(timestamp).getTime()
  if (isNaN(time)) return 'just now'
  const diff = Math.floor((now - time) / 1000)
  if (diff < 5) return 'just now'
  if (diff < 60) return `${diff}s ago`
  if (diff < 3600) return `${Math.floor(diff / 60)}m ago`
  if (diff < 86400) return `${Math.floor(diff / 3600)}h ago`
  return new Date(timestamp).toLocaleDateString()
}

export function ThreatPanel() {
  const { threats, wsConnected, loading, clearThreats, refreshSignal } = useDashboard()

  // Fetch threat history from the vault when this tab becomes active
  useTabSubscription('threats')
  const onClear = clearThreats
  const [searchQuery, setSearchQuery] = useState('')
  const [severityFilter, setSeverityFilter] = useState<string>('all')
  const [paused, setPaused] = useState(false)
  const [pausedSnapshot, setPausedSnapshot] = useState<ThreatEvent[] | null>(null)
  const [tick, setTick] = useState(0)

  // ── Timeline + audit correlation ──────────────────────────────
  const [timeline, setTimeline] = useState<ThreatTimelineData | null>(null)
  const [timelineWindow, setTimelineWindow] = useState<number>(60)
  const [timelineLoading, setTimelineLoading] = useState(false)
  const [timelineError, setTimelineError] = useState<string | null>(null)
  const [timelineNonce, setTimelineNonce] = useState(0)

  // Re-render periodically to keep relative timestamps fresh
  useEffect(() => {
    const interval = setInterval(() => {
      setTick(prev => prev + 1)
    }, 5000)
    return () => clearInterval(interval)
  }, [])

  useEffect(() => {
    let cancelled = false
    const load = async () => {
      if (typeof fetch !== 'function') return
      if (!cancelled) {
        setTimelineLoading(true)
        setTimelineError(null)
      }
      try {
        const token = getSession()?.token
        const headers: Record<string, string> = {}
        if (token) headers['X-Super-User-Token'] = token
        const res = await fetch(
          `${API_BASE_URL}/api/threats/timeline?window_minutes=${timelineWindow}`,
          { headers },
        )
        if (cancelled) return
        if (!res.ok) {
          setTimelineError(`Timeline unavailable (HTTP ${res.status}).`)
          return
        }
        const d = await res.json()
        if (cancelled) return
        const data = d?.data
        if (data && Array.isArray(data.buckets)) {
          setTimeline(data as ThreatTimelineData)
        } else {
          setTimelineError('Timeline response was malformed.')
        }
      } catch {
        if (!cancelled) setTimelineError('Threat timeline unavailable.')
      } finally {
        if (!cancelled) setTimelineLoading(false)
      }
    }
    void load()
    const interval = setInterval(() => { void load() }, TIMELINE_REFRESH_MS)
    return () => {
      cancelled = true
      clearInterval(interval)
    }
  }, [timelineWindow, refreshSignal, timelineNonce])

  // Take snapshot when pausing
  const handlePauseToggle = useCallback(() => {
    setPaused(prev => {
      if (!prev) {
        setPausedSnapshot(threats)
      }
      return !prev
    })
  }, [threats])

  const handleClear = useCallback(() => {
    setPausedSnapshot(null)
    setPaused(false)
    onClear?.()
  }, [onClear])

  // Use snapshot when paused, live data otherwise
  const displayThreats = paused && pausedSnapshot ? pausedSnapshot : threats

  const filteredThreats = useMemo(() => {
    const q = searchQuery.toLowerCase().trim()
    return displayThreats.filter(t => {
      if (severityFilter !== 'all' && t.priority !== severityFilter) return false
      if (!q) return true
      return (
        (t.rule || '').toLowerCase().includes(q) ||
        (t.output || '').toLowerCase().includes(q) ||
        (t.priority || '').toLowerCase().includes(q)
      )
    })
  }, [displayThreats, searchQuery, severityFilter])

  const isFiltered = searchQuery.trim().length > 0 || severityFilter !== 'all'

  // Compute severity counts
  const severityCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const sev of SEVERITIES) {
      counts[sev] = displayThreats.filter(t => t.priority === sev).length
    }
    return counts
  }, [displayThreats])

  return (
    <div className="section threats-section">
      <h2>Threat Detection</h2>

      {/* ── Polished status bar (compact-bar pattern) ── */}
      <div className="dashboard-compact-bar stagger-item" style={{ animationDelay: '0s' }}>
        <div className="dashboard-mini-stat">
          <span className="dashboard-mini-stat-icon" style={{ color: wsConnected ? 'var(--success)' : 'var(--danger)' }}>
            <Icon name={wsConnected ? 'radio' : 'alert-triangle'} size={16} />
          </span>
          <div className="dashboard-mini-stat-content">
            <span className="dashboard-mini-stat-value" style={{
              color: wsConnected ? 'var(--success)' : 'var(--danger)',
              fontSize: '12px',
              fontWeight: 600,
            }}>
              {wsConnected ? 'Live' : 'Disconnected'}
            </span>
            <span className="dashboard-mini-stat-label">
              {wsConnected ? 'Real-time monitoring active' : 'Connecting to threat stream...'}
            </span>
          </div>
        </div>
        <div className="dashboard-mini-stat">
          <span className="dashboard-mini-stat-icon" style={{ color: 'var(--danger)' }}>
            <Icon name="alert-triangle" size={16} />
          </span>
          <div className="dashboard-mini-stat-content">
            <span className="dashboard-mini-stat-value" style={{ color: 'var(--danger)' }}>
              {severityCounts.Critical || 0}
            </span>
            <span className="dashboard-mini-stat-label">Critical</span>
          </div>
        </div>
        <div className="dashboard-mini-stat">
          <span className="dashboard-mini-stat-icon" style={{ color: 'var(--warning)' }}>
            <Icon name="alert-triangle" size={16} />
          </span>
          <div className="dashboard-mini-stat-content">
            <span className="dashboard-mini-stat-value" style={{ color: 'var(--warning)' }}>
              {severityCounts.High || 0}
            </span>
            <span className="dashboard-mini-stat-label">High</span>
          </div>
        </div>
        <div className="dashboard-mini-stat">
          <span className="dashboard-mini-stat-icon" style={{ color: 'var(--info)' }}>
            <Icon name="info" size={16} />
          </span>
          <div className="dashboard-mini-stat-content">
            <span className="dashboard-mini-stat-value" style={{ color: 'var(--info)' }}>
              {(severityCounts.Medium || 0) + (severityCounts.Warning || 0)}
            </span>
            <span className="dashboard-mini-stat-label">Medium/Warning</span>
          </div>
        </div>
        <div className="dashboard-compbar-actions">
          <span className="dashboard-last-updated">
            {paused ? 'Stream paused' : `${filteredThreats.length} of ${displayThreats.length} events`}
          </span>
        </div>
      </div>

      {/* ── Threat timeline with cluster-change overlay ── */}
      <div className="threat-timeline-card">
        <div className="threat-timeline-head">
          <div className="threat-timeline-title">
            <h3><Icon name="activity" size={15} /> Threat Timeline</h3>
            <p>Threat counts over time, overlaid with cluster changes recorded in the audit log.</p>
          </div>
          <div className="threat-timeline-controls">
            <div className="threat-timeline-window" role="group" aria-label="Timeline window">
              {TIMELINE_WINDOWS.map(w => (
                <button
                  key={w.minutes}
                  type="button"
                  className={`threat-timeline-window-btn ${timelineWindow === w.minutes ? 'active' : ''}`}
                  onClick={() => setTimelineWindow(w.minutes)}
                  aria-pressed={timelineWindow === w.minutes}
                >
                  {w.label}
                </button>
              ))}
            </div>
            <button
              type="button"
              className="refresh-btn threat-timeline-refresh"
              onClick={() => setTimelineNonce(n => n + 1)}
              disabled={timelineLoading}
              title="Refresh timeline"
              aria-label="Refresh threat timeline"
            >
              <Icon name="refresh-cw" size={13} />
            </button>
          </div>
        </div>

        {timeline ? (
          <>
            {timelineError && (
              <div className="threat-timeline-error" role="status">
                <Icon name="alert-triangle" size={13} />
                <span>{timelineError} Showing the last loaded data.</span>
              </div>
            )}
            <ThreatTimelineChart data={timeline} />
          </>
        ) : timelineLoading ? (
          <div className="threat-timeline-placeholder">Loading threat timeline...</div>
        ) : timelineError ? (
          <div className="threat-timeline-error" role="alert">
            <Icon name="alert-triangle" size={14} />
            <span>{timelineError}</span>
            <button
              type="button"
              className="refresh-btn threat-timeline-retry"
              onClick={() => setTimelineNonce(n => n + 1)}
            >
              Retry
            </button>
          </div>
        ) : (
          <div className="threat-timeline-placeholder">No timeline data available.</div>
        )}
      </div>

      {/* Toolbar */}
      <div className="security-toolbar" style={{ marginBottom: '16px' }}>
        <div className="security-search" style={{ flex: 1 }}>
          <Icon name="search" size={16} className="security-search-icon" />
          <input
            type="text"
            className="security-search-input"
            placeholder="Search by rule, output, or priority..."
            value={searchQuery}
            onChange={e => setSearchQuery(e.target.value)}
            aria-label="Search threats"
          />
          {searchQuery && (
            <button
              className="security-search-clear"
              onClick={() => setSearchQuery('')}
              aria-label="Clear search"
            >
              <Icon name="x" size={16} />
            </button>
          )}
        </div>
        <div className="security-filter-chips">
          <button
            className={`security-chip ${severityFilter === 'all' ? 'active' : ''}`}
            onClick={() => setSeverityFilter('all')}
          >
            All
          </button>
          {SEVERITIES.map(sev => (
            <button
              key={sev}
              className={`security-chip chip-danger ${severityFilter === sev ? 'active' : ''}`}
              onClick={() => setSeverityFilter(sev)}
              style={severityFilter === sev ? {
                backgroundColor: getPriorityColor(sev),
                borderColor: getPriorityColor(sev),
                color: sev === 'Warning' || sev === 'Medium' ? '#000' : '#fff'
              } : undefined}
            >
              {sev}
            </button>
          ))}
        </div>
        <button
          className="refresh-btn"
          onClick={handlePauseToggle}
          title={paused ? 'Resume threat stream' : 'Pause threat stream'}
          aria-label={paused ? 'Resume' : 'Pause'}
          style={{ color: paused ? 'var(--warning)' : undefined, borderColor: paused ? 'var(--warning)' : undefined }}
        >
          <Icon name={paused ? 'play' : 'pause'} size={16} />
          <span>{paused ? 'Resume' : 'Pause'}</span>
        </button>
        <button
          className="refresh-btn"
          onClick={handleClear}
          title="Clear all threat events"
          aria-label="Clear threats"
        >
          <Icon name="trash-2" size={16} />
          <span>Clear</span>
        </button>
      </div>

      {/* Results meta */}
      {isFiltered && (
        <div className="security-results-meta">
          Found {filteredThreats.length} event{filteredThreats.length !== 1 ? 's' : ''}
          {searchQuery && <span> · <strong>"{searchQuery}"</strong></span>}
          {severityFilter !== 'all' && <span> · {severityFilter} only</span>}
        </div>
      )}

      {loading && displayThreats.length === 0 ? (
        <div className="threat-list" aria-label="Loading threats" data-tick={tick}>
          <Skeleton variant="threat" count={5} />
        </div>
      ) : displayThreats.length === 0 && !paused ? (
        <EmptyState
          icon={<Icon name="alert-triangle" size={48} />}
          message="No threats detected"
          submessage="All clear — no security events captured yet."
        />
      ) : paused && pausedSnapshot && displayThreats.length === 0 ? (
        <EmptyState
          icon={<Icon name="info" size={48} />}
          message="Threat stream paused — no events captured yet"
          submessage="Resume the stream to start receiving events."
        />
      ) : filteredThreats.length === 0 ? (
        <EmptyState
          icon={<Icon name="search" size={48} />}
          message="No matching threats"
          submessage="Try adjusting your search or filter criteria."
        />
      ) : (
        <div className="threat-list stagger-container" style={{ display: 'flex', flexDirection: 'column' }}>
          {filteredThreats.map((threat, idx) => (
            <div
              key={threat.id}
              className={`threat-card ${(threat.priority || '').toLowerCase()} gradient-border-card stagger-item`}
              style={{ animationDelay: `${0.03 + idx * 0.04}s` }}
            >
              <div className="threat-header">
                <span className="priority-dot" style={{ backgroundColor: getPriorityColor(threat.priority) }} role="img" aria-label={threat.priority}></span>
                <span className="priority">{threat.priority}</span>
                <span className="rule" title={threat.rule}>{threat.rule}</span>
                <span className="time" title={new Date(threat.time).toLocaleString()}>{getRelativeTime(threat.time)}</span>
              </div>
              <p className="output" title={threat.output}>{threat.output}</p>
            </div>
          ))}
        </div>
      )}

      <style>{`
        .threat-timeline-card {
          background: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius-lg);
          padding: 16px;
          margin-bottom: 16px;
        }
        .threat-timeline-head {
          display: flex;
          justify-content: space-between;
          align-items: flex-start;
          gap: 12px;
          flex-wrap: wrap;
          margin-bottom: 12px;
        }
        .threat-timeline-title h3 {
          margin: 0;
          display: flex;
          align-items: center;
          gap: 8px;
          font-size: 15px;
          font-weight: 600;
          color: var(--text);
        }
        .threat-timeline-title p {
          margin: 4px 0 0;
          font-size: 12.5px;
          color: var(--text-secondary);
        }
        .threat-timeline-controls {
          display: flex;
          align-items: center;
          gap: 8px;
        }
        .threat-timeline-window {
          display: inline-flex;
          gap: 2px;
          padding: 2px;
          background: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
        }
        .threat-timeline-window-btn {
          background: none;
          border: none;
          border-radius: 4px;
          color: var(--text-secondary);
          font-size: 11px;
          font-weight: 600;
          padding: 4px 8px;
          cursor: pointer;
        }
        .threat-timeline-window-btn.active {
          background: var(--primary);
          color: var(--on-primary);
        }
        .threat-timeline-refresh { padding: 4px 8px; }
        .threat-timeline-legend {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 12px;
          margin-bottom: 8px;
          font-size: 11px;
          color: var(--text-secondary);
        }
        .threat-timeline-legend-item {
          display: inline-flex;
          align-items: center;
          gap: 5px;
        }
        .threat-timeline-swatch {
          width: 9px;
          height: 9px;
          border-radius: 2px;
          display: inline-block;
        }
        .threat-timeline-legend-marker {
          width: 8px;
          height: 8px;
          background: var(--info);
          transform: rotate(45deg);
          display: inline-block;
          border-radius: 1px;
        }
        .threat-timeline-legend-change { color: var(--info); font-weight: 600; }
        .threat-timeline-legend-scale {
          margin-left: auto;
          color: var(--text-tertiary);
          font-family: var(--font-mono);
        }
        .threat-timeline-plot {
          display: flex;
          align-items: stretch;
          gap: 3px;
          height: 176px;
          padding: 6px 8px 4px;
          background: var(--bg);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          overflow-x: auto;
        }
        .threat-timeline-col {
          flex: 1 1 0;
          min-width: 12px;
          display: flex;
          flex-direction: column;
          align-items: stretch;
          gap: 2px;
        }
        .threat-timeline-marker-lane {
          height: 14px;
          display: flex;
          align-items: center;
          justify-content: center;
          flex-shrink: 0;
        }
        .threat-timeline-marker {
          width: 8px;
          height: 8px;
          background: var(--info);
          transform: rotate(45deg);
          border-radius: 1px;
          box-shadow: 0 0 6px rgba(var(--info-rgb), 0.8);
          flex-shrink: 0;
        }
        .threat-timeline-bar-area {
          flex: 1;
          display: flex;
          flex-direction: column-reverse;
          justify-content: flex-start;
          gap: 1px;
          min-height: 0;
          border-bottom: 1px solid var(--border);
        }
        .threat-timeline-seg {
          width: 100%;
          flex-shrink: 0;
          min-height: 2px;
          border-radius: 2px 2px 0 0;
          opacity: 0.9;
        }
        .threat-timeline-zero {
          display: block;
          height: 2px;
          width: 100%;
          background: var(--border);
          border-radius: 1px;
        }
        .threat-timeline-tick {
          height: 16px;
          font-size: 9px;
          font-family: var(--font-mono);
          color: var(--text-tertiary);
          white-space: nowrap;
          overflow: visible;
          text-align: center;
          flex-shrink: 0;
        }
        .threat-timeline-footer {
          display: flex;
          justify-content: space-between;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
          margin-top: 10px;
          font-size: 12px;
          color: var(--text-secondary);
        }
        .threat-timeline-stats {
          display: flex;
          flex-wrap: wrap;
          gap: 12px;
        }
        .threat-timeline-stats strong { color: var(--text); }
        .threat-timeline-stats .correlated { color: var(--info); }
        .threat-timeline-stats .correlated strong { color: var(--info); }
        .threat-timeline-window-label {
          font-size: 11px;
          color: var(--text-tertiary);
          font-family: var(--font-mono);
        }
        .threat-timeline-changes {
          margin-top: 12px;
          padding-top: 12px;
          border-top: 1px solid var(--border);
        }
        .threat-timeline-changes-head {
          display: flex;
          align-items: center;
          gap: 6px;
          font-size: 11px;
          font-weight: 600;
          text-transform: uppercase;
          letter-spacing: 0.4px;
          color: var(--text-secondary);
          margin-bottom: 8px;
        }
        .threat-timeline-change-list {
          list-style: none;
          margin: 0;
          padding: 0;
          display: flex;
          flex-direction: column;
          gap: 4px;
        }
        .threat-timeline-change {
          display: flex;
          align-items: center;
          flex-wrap: wrap;
          gap: 8px;
          padding: 5px 8px;
          border-radius: var(--radius);
          background: rgba(var(--info-rgb), 0.04);
          font-size: 12px;
          color: var(--text-secondary);
        }
        .threat-timeline-change.correlated {
          background: rgba(var(--info-rgb), 0.1);
          border-left: 2px solid var(--info);
        }
        .threat-timeline-change-time {
          font-family: var(--font-mono);
          font-size: 11px;
          color: var(--text-tertiary);
          flex-shrink: 0;
        }
        .threat-timeline-change-action {
          color: var(--text);
          flex: 1;
          min-width: 0;
          overflow-wrap: anywhere;
        }
        .threat-timeline-change-action.failed { color: var(--danger); }
        .threat-timeline-correlation {
          display: inline-flex;
          align-items: center;
          gap: 4px;
          color: var(--info);
          font-size: 11px;
          font-weight: 600;
          white-space: nowrap;
        }
        .threat-timeline-restricted,
        .threat-timeline-error,
        .threat-timeline-placeholder {
          display: flex;
          align-items: center;
          gap: 8px;
          padding: 10px 12px;
          font-size: 12.5px;
          color: var(--text-secondary);
          background: rgba(var(--info-rgb), 0.05);
          border: 1px solid rgba(var(--info-rgb), 0.15);
          border-radius: var(--radius);
        }
        .threat-timeline-restricted { margin-top: 12px; padding: 8px 12px; }
        .threat-timeline-error {
          color: var(--warning);
          background: rgba(var(--warning-rgb), 0.08);
          border-color: rgba(var(--warning-rgb), 0.25);
          margin-bottom: 10px;
        }
        .threat-timeline-placeholder { justify-content: center; padding: 28px 12px; }
        .threat-timeline-retry { margin-left: auto; padding: 3px 10px; }
        @media (max-width: 760px) {
          .threat-timeline-legend-scale { display: none; }
          .threat-timeline-plot { height: 150px; }
        }
      `}</style>
    </div>
  )
}
