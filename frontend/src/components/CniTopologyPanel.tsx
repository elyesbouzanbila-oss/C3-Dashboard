import { useState, useMemo } from 'react'
import type { Pod, TopologyNode, TopologyEdge as TopologyEdgeType } from '../types'
import { useDashboard, useTabSubscription } from '../context/DashboardContext'
import { DataSourceBadge } from './DataSourceBadge'
import { Topology } from '../Topology'
import { EmptyState } from './EmptyState'
import { Icon } from './Icon'
import { getNsColor } from '../utils'

const COMMON_PORT_CHIPS = [
  { port: 53, tooltip: 'DNS' },
  { port: 80, tooltip: 'HTTP' },
  { port: 443, tooltip: 'HTTPS' },
  { port: 5432, tooltip: 'PostgreSQL' },
  { port: 6379, tooltip: 'Redis' },
  { port: 6443, tooltip: 'K8s API' },
  { port: 8080, tooltip: 'HTTP-alt' },
  { port: 9090, tooltip: 'Prometheus' },
] as const

export function CniTopologyPanel() {
  useTabSubscription('topology', { intervalMs: 60_000, refetchOnFocus: true })

  const { pods, cniTopology, topologyStatus } = useDashboard()
  const [inventoryFilter, setInventoryFilter] = useState('')
  const [filterFocused, setFilterFocused] = useState(false)
  const [showPods, setShowPods] = useState(true)
  const [showServices, setShowServices] = useState(true)
  const [namespaceFilter, setNamespaceFilter] = useState('')
  const [nodeFilter, setNodeFilter] = useState('')
  const [workerTypeFilter, setWorkerTypeFilter] = useState('')

  const hasActiveFilters = Boolean(namespaceFilter || nodeFilter || workerTypeFilter)

  const namespaceOptions = useMemo(() => {
    const set = new Set<string>()
    for (const p of pods) {
      if (p.namespace) set.add(p.namespace)
    }
    for (const n of cniTopology?.nodes || []) {
      const nodeType = n.type || 'node'
      if ((nodeType === 'pod' || nodeType === 'service') && n.namespace && !n.id.startsWith('bgp:')) {
        set.add(n.namespace)
      }
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [pods, cniTopology])

  const nodeOptions = useMemo(() => {
    const set = new Set<string>()
    for (const n of cniTopology?.nodes || []) {
      if ((n.type || 'node') === 'node' && n.name) set.add(n.name)
    }
    for (const p of pods) {
      if (p.node_name) set.add(p.node_name)
    }
    return Array.from(set).sort((a, b) => a.localeCompare(b))
  }, [pods, cniTopology])

  const workerTypeOptions = useMemo(() => {
    const set = new Set<string>()
    for (const n of cniTopology?.nodes || []) {
      if ((n.type || 'node') !== 'node' || n.role === 'master') continue
      const types = n.node_types && n.node_types.length > 0 ? n.node_types : ['general']
      for (const t of types) set.add(t)
    }
    const order = ['gpu', 'storage', 'general']
    return Array.from(set).sort((a, b) => {
      const ai = order.indexOf(a)
      const bi = order.indexOf(b)
      if (ai !== -1 && bi !== -1) return ai - bi
      if (ai !== -1) return -1
      if (bi !== -1) return 1
      return a.localeCompare(b)
    })
  }, [cniTopology])

  const workerTypeLabel = (t: string) =>
    t === 'gpu' ? 'GPU' : t === 'storage' ? 'Storage' : t === 'general' ? 'General' : t

  const workerTypeNodeNames = useMemo(() => {
    const set = new Set<string>()
    if (!workerTypeFilter) return set
    for (const n of cniTopology?.nodes || []) {
      if ((n.type || 'node') !== 'node' || n.role === 'master') continue
      const types = n.node_types && n.node_types.length > 0 ? n.node_types : ['general']
      if (types.includes(workerTypeFilter) && n.name) set.add(n.name)
    }
    return set
  }, [cniTopology, workerTypeFilter])

  const scopedPods = useMemo(
    () => pods.filter(p =>
      (!namespaceFilter || p.namespace === namespaceFilter) &&
      (!nodeFilter || p.node_name === nodeFilter) &&
      (!workerTypeFilter || (p.node_name ? workerTypeNodeNames.has(p.node_name) : false))
    ),
    [pods, namespaceFilter, nodeFilter, workerTypeFilter, workerTypeNodeNames],
  )

  // Convert CNI topology to the format expected by Topology component.
  // Filters keep the full map when unset, or narrow pods/services/nodes to
  // the selected namespace and/or node while preserving their links.
  const adaptedTopology = useMemo(() => {
    const nodes: TopologyNode[] = []
    const edges: TopologyEdgeType[] = []

    if (!cniTopology) return { nodes, edges }

    const hasNamespaceFilter = Boolean(namespaceFilter)
    const hasNodeFilter = Boolean(nodeFilter)
    const hasWorkerTypeFilter = Boolean(workerTypeFilter)
    const nodeById = new Map(cniTopology.nodes.map(n => [n.id, n]))
    const isServiceId = (id: string) => {
      const n = nodeById.get(id)
      return (n?.type || '') === 'service' && !id.startsWith('bgp:')
    }
    const serviceAllowed = (id: string) => {
      if (!isServiceId(id)) return false
      return !hasNamespaceFilter || nodeById.get(id)?.namespace === namespaceFilter
    }

    const includedPodIds = new Set<string>()
    const includedServiceIds = new Set<string>()

    for (const n of cniTopology.nodes) {
      const nodeType = n.type || 'node'
      if (nodeType === 'pod') {
        if (hasNamespaceFilter && n.namespace !== namespaceFilter) continue
        if (hasNodeFilter && n.node_name !== nodeFilter) continue
        if (hasWorkerTypeFilter && (!n.node_name || !workerTypeNodeNames.has(n.node_name))) continue
        includedPodIds.add(n.id)
      } else if (nodeType === 'service' && serviceAllowed(n.id)) {
        if (!hasNodeFilter && !hasWorkerTypeFilter) includedServiceIds.add(n.id)
      }
    }

    // Under a node or worker type filter, keep only services connected to included pods.
    if (hasNodeFilter || hasWorkerTypeFilter) {
      for (const e of cniTopology.edges) {
        if (e.type === 'bgp' || e.type === 'overlay') continue
        if (includedPodIds.has(e.source) && serviceAllowed(e.target)) includedServiceIds.add(e.target)
        if (includedPodIds.has(e.target) && serviceAllowed(e.source)) includedServiceIds.add(e.source)
      }
    }

    let allowedNodeNames: Set<string> | null = null
    if (hasNodeFilter) {
      allowedNodeNames = new Set([nodeFilter])
    } else if (hasNamespaceFilter) {
      allowedNodeNames = new Set<string>()
      for (const id of includedPodIds) {
        const pod = nodeById.get(id)
        if (pod?.node_name) allowedNodeNames.add(pod.node_name)
      }
    }
    if (hasWorkerTypeFilter) {
      if (allowedNodeNames) {
        for (const name of Array.from(allowedNodeNames)) {
          if (!workerTypeNodeNames.has(name)) allowedNodeNames.delete(name)
        }
      } else {
        allowedNodeNames = new Set(workerTypeNodeNames)
      }
    }

    const includedIds = new Set<string>([...includedPodIds, ...includedServiceIds])
    for (const n of cniTopology.nodes) {
      const nodeType = n.type || 'node'
      if (nodeType !== 'node') continue
      const includeNode = allowedNodeNames === null ? true : allowedNodeNames.has(n.name)
      if (includeNode) includedIds.add(n.id)
    }

    // Add included nodes from the topology (cluster nodes, pods, services)
    for (const n of cniTopology.nodes) {
      if (!includedIds.has(n.id)) continue
      const nodeType = n.type || 'node'
      if (nodeType === 'node') {
        nodes.push({
          id: n.id,
          type: 'node' as const,
          name: n.name,
          role: (n.role as 'master' | 'worker') || 'worker',
          node_types: n.node_types || undefined,
          ip: n.ip || undefined,
          ready: n.ready ?? true,
        })
      } else if (nodeType === 'pod') {
        nodes.push({
          id: n.id,
          type: 'pod' as const,
          namespace: n.namespace || undefined,
          name: n.name,
          ip: n.ip || undefined,
          labels: n.labels || undefined,
          node_name: n.node_name || undefined,
          ports: n.ports || undefined,
        })
      } else if (nodeType === 'service') {
        nodes.push({
          id: n.id,
          type: 'service' as const,
          namespace: n.namespace || undefined,
          name: n.name,
          ip: n.ip || undefined,
          ports: n.ports || undefined,
          service_type: n.service_type || undefined,
          node_ports: n.node_ports || undefined,
          external_ips: n.external_ips || undefined,
        })
      }
    }

    // Add edges between included nodes. BGP peers are cluster-level, so they
    // appear only on the unfiltered map.
    for (const e of cniTopology.edges) {
      if (e.type === 'bgp') {
        if (hasNamespaceFilter || hasNodeFilter || hasWorkerTypeFilter) continue
        const edgeId = e.id || `cni-${e.source}-to-${e.target}-bgp`
        edges.push({
          id: edgeId,
          source: e.source,
          target: e.target,
          label: 'BGP',
        })
        if (e.target.startsWith('bgp:')) {
          const ip = e.target.replace('bgp:', '')
          if (!nodes.some(n => n.id === e.target)) {
            nodes.push({
              id: e.target,
              type: 'service' as const,
              name: `BGP ${ip}`,
              ip,
            })
          }
        }
        continue
      }
      if (!includedIds.has(e.source) || !includedIds.has(e.target)) continue
      if (e.type === 'overlay') {
        const edgeId = e.id || `cni-${e.source}-to-${e.target}-overlay`
        edges.push({
          id: edgeId,
          source: e.source,
          target: e.target,
          label: 'Overlay',
        })
      } else {
        edges.push({
          id: e.id || `${e.source}-to-${e.target}`,
          source: e.source,
          target: e.target,
        })
      }
    }

    return { nodes, edges }
  }, [cniTopology, namespaceFilter, nodeFilter, workerTypeFilter, workerTypeNodeNames])

  // ── Derive services from the filtered topology nodes ──────────
  const services = useMemo(() => adaptedTopology.nodes
    .filter(n => n.type === 'service' && !n.id.startsWith('bgp:'))
    .map(s => ({
      id: s.id,
      namespace: s.namespace || 'unknown',
      name: s.name,
      clusterIp: s.ip || '-',
      ports: s.ports || null,
    })), [adaptedTopology])

  // Compute matched pod count per service from edges
  const servicePodCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const e of adaptedTopology.edges) {
      if (!e.label && e.target.startsWith('svc:')) {
        counts[e.target] = (counts[e.target] || 0) + 1
      }
    }
    return counts
  }, [adaptedTopology])

  // ── Helper: collect all port search strings from pod containers ─
  const getPodPortStrings = (p: Pod): string[] => {
    const parts: string[] = []
    for (const c of p.containers || []) {
      for (const port of c.ports || []) {
        if (port.name) parts.push(port.name.toLowerCase())
        parts.push(String(port.containerPort))
        if (port.protocol) parts.push(port.protocol.toLowerCase())
      }
    }
    return parts
  }

  // ── Filtered inventories ──────────────────────────────────────
  const filterLower = inventoryFilter.toLowerCase()

  const filteredPods = useMemo(() => {
    if (!filterLower) return scopedPods
    return scopedPods.filter(p =>
      (p.name || '').toLowerCase().includes(filterLower) ||
      (p.namespace || '').toLowerCase().includes(filterLower) ||
      (p.node_name || '').toLowerCase().includes(filterLower) ||
      (p.pod_ip || '').toLowerCase().includes(filterLower) ||
      (p.phase || '').toLowerCase().includes(filterLower) ||
      getPodPortStrings(p).some(s => s.includes(filterLower))
    )
  }, [scopedPods, filterLower])

  const filteredServices = useMemo(() => {
    if (!filterLower) return services
    return services.filter(s =>
      (s.name || '').toLowerCase().includes(filterLower) ||
      (s.namespace || '').toLowerCase().includes(filterLower) ||
      (s.clusterIp || '').toLowerCase().includes(filterLower) ||
      (s.ports || '').toLowerCase().includes(filterLower)
    )
  }, [services, filterLower])

  // ── Port chip match counts ────────────────────────────────────
  const portChipCounts = useMemo(() => {
    const counts: Record<number, { pods: number; services: number }> = {}
    for (const chip of COMMON_PORT_CHIPS) {
      const portStr = String(chip.port)
      let podCount = 0
      let svcCount = 0

      for (const p of scopedPods) {
        let podFound = false
        for (const c of p.containers || []) {
          for (const port of c.ports || []) {
            if (port.containerPort === chip.port) {
              podCount++
              podFound = true
              break
            }
          }
          if (podFound) break
        }
      }

      for (const s of services) {
        if (s.ports) {
          // Split by comma and check each port entry for exact number match
          const entries = s.ports.split(', ')
          if (entries.some(e => {
            const num = e.match(/\d+/)?.[0]
            return num === portStr
          })) {
            svcCount++
          }
        }
      }

      counts[chip.port] = { pods: podCount, services: svcCount }
    }
    return counts
  }, [scopedPods, services])

  // ── Namespace grouping ────────────────────────────────────────
  const nsCounts = useMemo(() => {
    const counts: Record<string, { pods: number; services: number }> = {}
    for (const p of scopedPods) {
      if (!counts[p.namespace]) counts[p.namespace] = { pods: 0, services: 0 }
      counts[p.namespace].pods++
    }
    for (const s of services) {
      if (!counts[s.namespace]) counts[s.namespace] = { pods: 0, services: 0 }
      counts[s.namespace].services++
    }
    return counts
  }, [scopedPods, services])

  const bgpPeerCount = adaptedTopology.edges.filter(e => e.label === 'BGP').length
  const overlayCount = adaptedTopology.edges.filter(e => e.label === 'Overlay').length
  const nodeCount = adaptedTopology.nodes.filter(n => n.type === 'node').length

  return (
    <div className="section cni-topology-section">
      <h2>CNI Topology</h2>

      <div className="subsection">
        <div className="subsection-header">
          <h3>Network Map</h3>
          <DataSourceBadge status={topologyStatus} label="Topology data" />
        </div>

        {/* ── Namespace / node filters ─────────────────────────── */}
        <div className="topology-filters">
          <label className="topology-filter">
            <span>Namespace</span>
            <select
              value={namespaceFilter}
              onChange={e => setNamespaceFilter(e.target.value)}
              aria-label="Filter topology by namespace"
            >
              <option value="">All namespaces</option>
              {namespaceOptions.map(ns => (
                <option key={ns} value={ns}>{ns}</option>
              ))}
            </select>
          </label>
          <label className="topology-filter">
            <span>Node</span>
            <select
              value={nodeFilter}
              onChange={e => setNodeFilter(e.target.value)}
              aria-label="Filter topology by node"
            >
              <option value="">All nodes</option>
              {nodeOptions.map(node => (
                <option key={node} value={node}>{node}</option>
              ))}
            </select>
          </label>
          <label className="topology-filter">
            <span>Worker type</span>
            <select
              value={workerTypeFilter}
              onChange={e => setWorkerTypeFilter(e.target.value)}
              aria-label="Filter topology by worker type"
            >
              <option value="">All worker types</option>
              {workerTypeOptions.map(t => (
                <option key={t} value={t}>{workerTypeLabel(t)}</option>
              ))}
            </select>
          </label>
          {hasActiveFilters && (
            <button
              type="button"
              className="topology-filter-clear"
              onClick={() => {
                setNamespaceFilter('')
                setNodeFilter('')
                setWorkerTypeFilter('')
              }}
            >
              Clear filters
            </button>
          )}
          <span className="topology-filter-summary">
            {hasActiveFilters
              ? `${nodeCount} node${nodeCount !== 1 ? 's' : ''} · ${scopedPods.length} pod${scopedPods.length !== 1 ? 's' : ''} · ${services.length} service${services.length !== 1 ? 's' : ''}`
              : `Showing all namespaces and nodes`}
          </span>
        </div>

        {/* ── Compact Stats Bar (dashboard-compact-bar pattern) ── */}
        <div className="dashboard-compact-bar stagger-item" style={{ animationDelay: '0s' }}>
          <div className="dashboard-mini-stat">
            <span className="dashboard-mini-stat-icon" style={{ color: 'var(--info)' }}>
              <Icon name="server" size={16} />
            </span>
            <div className="dashboard-mini-stat-content">
              <span className="dashboard-mini-stat-value" style={{ color: 'var(--info)' }}>{nodeCount}</span>
              <span className="dashboard-mini-stat-label">Nodes</span>
            </div>
          </div>
          <div className="dashboard-mini-stat">
            <span className="dashboard-mini-stat-icon" style={{ color: 'var(--success)' }}>
              <Icon name="box" size={16} />
            </span>
            <div className="dashboard-mini-stat-content">
              <span className="dashboard-mini-stat-value" style={{ color: 'var(--success)' }}>{scopedPods.length}</span>
              <span className="dashboard-mini-stat-label">Pods</span>
            </div>
          </div>
          <div className="dashboard-mini-stat">
            <span className="dashboard-mini-stat-icon" style={{ color: 'var(--purple)' }}>
              <Icon name="git-branch" size={16} />
            </span>
            <div className="dashboard-mini-stat-content">
              <span className="dashboard-mini-stat-value" style={{ color: 'var(--purple)' }}>{bgpPeerCount}</span>
              <span className="dashboard-mini-stat-label">BGP Peers</span>
            </div>
          </div>
          <div className="dashboard-mini-stat">
            <span className="dashboard-mini-stat-icon" style={{ color: 'var(--aqua)' }}>
              <Icon name="layers" size={16} />
            </span>
            <div className="dashboard-mini-stat-content">
              <span className="dashboard-mini-stat-value" style={{ color: 'var(--aqua)' }}>{overlayCount}</span>
              <span className="dashboard-mini-stat-label">Overlay Links</span>
            </div>
          </div>
        </div>

        {!cniTopology || (adaptedTopology.nodes.length === 0) ? (
          <EmptyState
            icon={<Icon name="network" size={48} />}
            message={hasActiveFilters ? 'No topology data matches the current filters' : 'No topology data available'}
            submessage={hasActiveFilters
              ? 'Clear a filter or choose another namespace, node or worker type.'
              : 'Ensure Calico is configured and the backend can access the K8s API.'}
          />
        ) : (
          <Topology
            nodes={adaptedTopology.nodes}
            edges={adaptedTopology.edges}
          />
        )}
      </div>

      {/* ── Pod & Service Inventory ────────────────────────────────── */}
      <div className="subsection">
        <div className="subsection-header">
          <h3>Cluster Inventory</h3>
          <span className="dashboard-last-updated">
            <Icon name="layers" size={14} />
            {`${Object.keys(nsCounts).length} namespace${Object.keys(nsCounts).length !== 1 ? 's' : ''} · ${scopedPods.length} pod${scopedPods.length !== 1 ? 's' : ''} · ${services.length} service${services.length !== 1 ? 's' : ''}`}
          </span>
        </div>

        {/* ── Search filter (security-search pattern) ── */}
        <div className="security-toolbar" style={{ marginBottom: '12px' }}>
          <div className="security-search">
            <span className="security-search-icon">
              <Icon name="search" size={14} />
            </span>
            <input
              type="text"
              placeholder="Filter by name, namespace, IP, port, or node…"
              value={inventoryFilter}
              onChange={e => setInventoryFilter(e.target.value)}
              onFocus={() => setFilterFocused(true)}
              onBlur={() => setTimeout(() => setFilterFocused(false), 220)}
              className="security-search-input"
              aria-label="Filter pods and services"
            />
            {inventoryFilter && (
              <button
                className="security-search-clear"
                onClick={() => setInventoryFilter('')}
                aria-label="Clear filter"
              >
                <Icon name="x" size={14} />
              </button>
            )}
          </div>

          {/* Port quick-filter chips */}
          {filterFocused && !inventoryFilter && (
            <div className="security-filter-chips" style={{ flex: 1, minWidth: 0, overflow: 'auto' }}>
              <span style={{
                fontSize: '10px',
                color: 'var(--text-tertiary)',
                fontWeight: 700,
                textTransform: 'uppercase',
                letterSpacing: '0.6px',
                alignSelf: 'center',
                marginRight: '2px',
                whiteSpace: 'nowrap',
              }}>Ports</span>
              {COMMON_PORT_CHIPS.map(chip => {
                const counts = portChipCounts[chip.port]
                const hasMatches = (counts?.pods ?? 0) + (counts?.services ?? 0) > 0
                return (
                  <button
                    key={chip.port}
                    onClick={() => setInventoryFilter(String(chip.port))}
                    title={`${chip.tooltip} — ${counts?.pods ?? 0} pods, ${counts?.services ?? 0} services`}
                    className={`security-chip${hasMatches ? ' active' : ''}`}
                    style={{
                      opacity: hasMatches ? 1 : 0.4,
                      fontSize: '11px',
                      padding: '5px 10px',
                      fontFamily: 'monospace',
                    }}
                  >
                    {String(chip.port)}
                  </button>
                )
              })}
            </div>
          )}
        </div>

        {/* ── Namespace summary chips ──────────────────────────── */}
        <div className="namespace-chips" style={{
          display: 'flex',
          gap: '6px',
          flexWrap: 'wrap',
          marginBottom: '16px',
          padding: '10px 14px',
          backgroundColor: 'var(--surface)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-lg)',
          transition: 'border-color 0.2s ease',
        }}>
          <span style={{
            fontSize: '9px',
            fontWeight: 700,
            textTransform: 'uppercase',
            color: 'var(--text-tertiary)',
            letterSpacing: '0.8px',
            alignSelf: 'center',
            marginRight: '4px',
            opacity: 0.7,
          }}>NS</span>
          {Object.entries(nsCounts).sort().map(([ns, counts]) => (
            <span
              key={ns}
              style={{
                backgroundColor: getNsColor(ns),
                color: 'var(--on-ns)',
                padding: '3px 10px',
                borderRadius: '12px',
                fontSize: '12px',
                fontWeight: 600,
                whiteSpace: 'nowrap',
                border: '1px solid rgba(255,255,255,0.15)',
                transition: 'all 0.15s ease',
                cursor: 'default',
              }}
              title={`${counts.pods} pods · ${counts.services} services`}
            >
              {ns} <span style={{ opacity: 0.8, fontWeight: 500 }}>{counts.pods}p / {counts.services}s</span>
            </span>
          ))}
        </div>

        {/* ── Pods table ───────────────────────────────────────── */}
        <div className="inventory-section" style={{ marginBottom: '24px' }}>
          <button
            className="dashboard-card-header-btn inventory-toggle"
            onClick={() => setShowPods(!showPods)}
            aria-expanded={showPods}
          >
            <div className="dashboard-card-header-left">
              <Icon name="box" size={16} style={{ color: 'var(--success)' }} />
              <span>Pods</span>
              <span className="dashboard-card-sub" style={{ padding: 0, marginTop: 0 }}>
                {filteredPods.length}{inventoryFilter ? ` / ${scopedPods.length}` : ''}
              </span>
            </div>
            <span className="dashboard-card-expand-icon" style={{ transform: showPods ? 'rotate(90deg)' : 'none', transition: 'transform 0.2s ease' }}>
              <Icon name="chevron-right" size={14} />
            </span>
          </button>

          {showPods && filteredPods.length > 0 && (
            <div className="storage-table-wrapper" style={{ marginTop: '8px' }}>
              <table className="storage-table" style={{ fontSize: '12px' }}>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Namespace</th>
                    <th>IP</th>
                    <th>Ports</th>
                    <th>Node</th>
                    <th>Phase</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredPods.map(p => (
                    <tr key={`${p.namespace}/${p.name}`} className="stagger-item" style={{ animationDelay: '0s' }}>
                      <td className="cell-mono">{p.name}</td>
                      <td>
                        <span className="namespace-badge-cell" style={{
                          backgroundColor: getNsColor(p.namespace),
                          color: 'var(--on-ns)',
                          padding: '2px 8px',
                          borderRadius: '8px',
                          fontSize: '11px',
                          fontWeight: 600,
                          display: 'inline-block',
                        }}>{p.namespace}</span>
                      </td>
                      <td className="cell-mono" style={{ color: 'var(--text-secondary)' }}>{p.pod_ip || <span className="empty-cell">—</span>}</td>
                      <td className="cell-mono" style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                        <PodPortsBadge containers={p.containers} />
                      </td>
                      <td className="cell-mono" style={{ color: 'var(--text-secondary)' }}>{p.node_name}</td>
                      <td><PhaseBadge phase={p.phase} /></td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {showPods && filteredPods.length === 0 && (
            <div className="empty" style={{ marginTop: '8px' }}>
              {inventoryFilter ? 'No pods match your filter.' : 'No pod data available.'}
            </div>
          )}
        </div>

        {/* ── Services table ───────────────────────────────────── */}
        <div className="inventory-section">
          <button
            className="dashboard-card-header-btn inventory-toggle"
            onClick={() => setShowServices(!showServices)}
            aria-expanded={showServices}
          >
            <div className="dashboard-card-header-left">
              <Icon name="zap" size={16} style={{ color: 'var(--purple)' }} />
              <span>Services</span>
              <span className="dashboard-card-sub" style={{ padding: 0, marginTop: 0 }}>
                {filteredServices.length}{inventoryFilter ? ` / ${services.length}` : ''}
              </span>
            </div>
            <span className="dashboard-card-expand-icon" style={{ transform: showServices ? 'rotate(90deg)' : 'none', transition: 'transform 0.2s ease' }}>
              <Icon name="chevron-right" size={14} />
            </span>
          </button>

          {showServices && filteredServices.length > 0 && (
            <div className="storage-table-wrapper" style={{ marginTop: '8px' }}>
              <table className="storage-table" style={{ fontSize: '12px' }}>
                <thead>
                  <tr>
                    <th>Name</th>
                    <th>Namespace</th>
                    <th>Cluster IP</th>
                    <th>Ports</th>
                    <th>Endpoints</th>
                  </tr>
                </thead>
                <tbody>
                  {filteredServices.map(s => (
                    <tr key={s.id} className="stagger-item" style={{ animationDelay: '0s' }}>
                      <td className="cell-mono">{s.name}</td>
                      <td>
                        <span className="namespace-badge-cell" style={{
                          backgroundColor: getNsColor(s.namespace),
                          color: 'var(--on-ns)',
                          padding: '2px 8px',
                          borderRadius: '8px',
                          fontSize: '11px',
                          fontWeight: 600,
                          display: 'inline-block',
                        }}>{s.namespace}</span>
                      </td>
                      <td className="cell-mono" style={{ color: 'var(--text-secondary)' }}>{s.clusterIp}</td>
                      <td className="cell-mono" style={{ fontSize: '11px', color: 'var(--text-secondary)' }}>
                        {s.ports ? (
                          <span title={s.ports} style={{ cursor: 'help' }}>
                            {s.ports.length > 30 ? s.ports.slice(0, 28) + '…' : s.ports}
                          </span>
                        ) : (
                          <span className="empty-cell">—</span>
                        )}
                      </td>
                      <td>
                        {servicePodCounts[s.id] ? (
                          <span className="badge badge-success" style={{ fontSize: '11px' }}>
                            {servicePodCounts[s.id]} pod{servicePodCounts[s.id] !== 1 ? 's' : ''}
                          </span>
                        ) : (
                          <span className="badge badge-muted" style={{ fontSize: '11px' }}>0 pods</span>
                        )}
                      </td>
                    </tr>
                  ))}
                </tbody>
              </table>
            </div>
          )}

          {showServices && filteredServices.length === 0 && (
            <div className="empty" style={{ marginTop: '8px' }}>
              {inventoryFilter ? 'No services match your filter.' : 'No service data available.'}
            </div>
          )}
        </div>
      </div>

      {/* ── Scoped CSS for custom bits ── */}
      <style>{`
        .inventory-section {
          background: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius-lg);
          padding: 16px;
          transition: border-color 0.2s ease, box-shadow 0.2s ease;
        }
        .inventory-section:hover {
          border-color: var(--border-hover);
          box-shadow: var(--shadow-hover);
        }
        .inventory-toggle {
          padding: 0 !important;
        }
        .namespace-badge-cell {
          transition: all 0.15s ease;
        }
        .namespace-badge-cell:hover {
          filter: brightness(1.15);
        }
        .empty-cell {
          color: var(--text-tertiary);
          font-style: italic;
        }
        .cni-topology-section .dashboard-compact-bar {
          margin-bottom: 16px;
        }
        .cni-topology-section .namespace-chips:hover {
          border-color: var(--border-hover);
        }
        .namespace-chips > span {
          transition: filter 0.15s ease, transform 0.15s ease;
        }
        .namespace-chips > span:hover {
          filter: brightness(1.2);
          transform: translateY(-1px);
        }
        .topology-filters {
          display: flex;
          align-items: center;
          gap: 12px;
          flex-wrap: wrap;
          padding: 10px 14px;
          margin-bottom: 14px;
          background-color: var(--surface);
          border: 1px solid var(--border);
          border-radius: var(--radius-lg);
          transition: border-color 0.2s ease;
        }
        .topology-filters:hover {
          border-color: var(--border-hover);
        }
        .topology-filter {
          display: inline-flex;
          align-items: center;
          gap: 6px;
          font-size: 10px;
          font-weight: 700;
          text-transform: uppercase;
          letter-spacing: 0.6px;
          color: var(--text-tertiary);
        }
        .topology-filter select {
          background-color: var(--bg);
          color: var(--text);
          border: 1px solid var(--border);
          border-radius: var(--radius);
          padding: 6px 10px;
          font-size: 12px;
          min-width: 130px;
          cursor: pointer;
        }
        .topology-filter select:hover {
          border-color: var(--border-hover);
        }
        .topology-filter-clear {
          background: none;
          border: 1px solid var(--border);
          border-radius: var(--radius);
          color: var(--text-secondary);
          padding: 6px 10px;
          font-size: 11px;
          font-weight: 600;
          cursor: pointer;
        }
        .topology-filter-clear:hover {
          color: var(--text);
          border-color: var(--primary);
          background-color: var(--primary-light);
        }
        .topology-filter-summary {
          margin-left: auto;
          font-size: 11px;
          color: var(--text-tertiary);
          white-space: nowrap;
        }
        @media (max-width: 640px) {
          .topology-filter-summary {
            margin-left: 0;
            white-space: normal;
          }
        }
      `}</style>
    </div>
  )
}

function PodPortsBadge({ containers }: { containers: Array<{ name: string; image: string; ports?: Array<{ containerPort: number; protocol?: string; name?: string }> | null }> }) {
  // Collect all unique ports from all containers
  const ports = containers.reduce<string[]>((acc, c) => {
    for (const p of c.ports || []) {
      const label = p.name
        ? `${p.name}:${p.containerPort}/${p.protocol || 'TCP'}`
        : `${p.containerPort}/${p.protocol || 'TCP'}`
      if (!acc.includes(label)) acc.push(label)
    }
    return acc
  }, [])

  if (ports.length === 0) {
    return <span style={{ color: 'var(--text-tertiary)', fontStyle: 'italic', fontSize: '11px' }}>—</span>
  }

  const displayText = ports.join(', ')
  return (
    <span
      title={ports.map(p => p.replace(':', ' → ')).join('\n')}
      style={{ cursor: 'help', fontSize: '11px' }}
    >
      {displayText.length > 36 ? displayText.slice(0, 34) + '…' : displayText}
    </span>
  )
}

function PhaseBadge({ phase }: { phase: string }) {
  const colorMap: Record<string, string> = {
    Running: 'var(--success, #22C55E)',
    Pending: 'var(--warning, #F59E0B)',
    Succeeded: 'var(--text-tertiary, #94A3B8)',
    Failed: 'var(--danger, #EF4444)',
    Unknown: 'var(--text-tertiary, #94A3B8)',
  }
  const bgMap: Record<string, string> = {
    Running: 'var(--success-light)',
    Pending: 'var(--warning-light)',
    Succeeded: 'rgba(148, 163, 184, 0.1)',
    Failed: 'var(--danger-light)',
    Unknown: 'rgba(148, 163, 184, 0.1)',
  }
  const color = colorMap[phase] || colorMap.Unknown
  const bg = bgMap[phase] || bgMap.Unknown
  return (
    <span style={{
      backgroundColor: bg,
      color: color,
      padding: '1px 8px',
      borderRadius: '10px',
      fontSize: '11px',
      fontWeight: 600,
    }}>
      {phase}
    </span>
  )
}
