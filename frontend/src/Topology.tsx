import { useCallback, useEffect, useId, useLayoutEffect, useMemo, useRef, useState } from 'react'
import './Topology.css'
import { NS_COLORS } from './utils'
import { DonutChart } from './components/DonutChart'
import { Icon } from './components/Icon'

interface TopologyNode {
  id: string
  type: 'pod' | 'service' | 'node'
  namespace?: string
  name: string
  ip?: string
  labels?: Record<string, string>
  node_name?: string
  role?: 'master' | 'worker'
  node_types?: string[]
  node_ip?: string
  capacity?: Record<string, string>
  ready?: boolean
  ports?: string | null
  service_type?: string | null
  node_ports?: number[] | null
  external_ips?: string[] | null
}

interface TopologyEdge {
  id: string
  source: string
  target: string
  label?: string
}

interface TopologyProps {
  nodes: TopologyNode[]
  edges: TopologyEdge[]
}

type EdgeKind = 'service' | 'overlay' | 'bgp'

interface EdgedTopologyEdge extends TopologyEdge {
  kind: EdgeKind
}

interface EdgePath {
  id: string
  kind: EdgeKind
  d: string
}

interface InspectorInfo {
  kind: string
  title: string
  chips: string[]
}

interface ServiceExposure {
  label: string
  title: string
  type: string
  nodePorts: number[]
  externalIps: string[]
}

// ─── Color palette ──────────────────────────────────────────────
const COLORS = {
  master: 'var(--topo-master)',
  worker: 'var(--topo-worker)',
  service: 'var(--topo-service)',
  danger: 'var(--danger)',
} as const

// Keep the canonical namespace colors, then spread other namespaces over
// distinct hues so pods from different namespaces stay visually grouped.
const NS_FALLBACK_PALETTE = [
  'var(--ns-fallback)',
  'var(--info)',
  'var(--aqua)',
  'var(--primary)',
  'var(--purple)',
  'var(--success)',
  'var(--warning)',
  'var(--info)',
  'var(--purple)',
  'var(--warning)',
]

function getNamespaceColor(ns?: string): string {
  if (!ns) return 'var(--ns-fallback)'
  if (NS_COLORS[ns]) return NS_COLORS[ns]
  let hash = 0
  for (let i = 0; i < ns.length; i++) {
    hash = (hash * 31 + ns.charCodeAt(i)) >>> 0
  }
  return NS_FALLBACK_PALETTE[hash % NS_FALLBACK_PALETTE.length]
}

function cx(...classes: Array<string | false | null | undefined>): string {
  return classes.filter(Boolean).join(' ')
}

function classifyEdge(edge: TopologyEdge, nodesById: Map<string, TopologyNode>): EdgeKind {
  if (edge.label === 'BGP') return 'bgp'
  if (edge.label === 'Overlay') return 'overlay'
  const sourceType = nodesById.get(edge.source)?.type
  const targetType = nodesById.get(edge.target)?.type
  if (sourceType === 'node' && targetType === 'node') return 'overlay'
  if (edge.source.startsWith('bgp:') || edge.target.startsWith('bgp:')) return 'bgp'
  return 'service'
}

function getNodeTypeLabel(node: TopologyNode): string {
  if (node.role === 'master') return 'CONTROL PLANE'
  const types = node.node_types && node.node_types.length > 0 ? node.node_types : ['general']
  return `${types.map(t => t === 'general' ? 'GENERAL' : t.toUpperCase()).join(' + ')} WORKER`
}

function isHybridNode(node: TopologyNode): boolean {
  return Boolean(node.node_types?.includes('gpu') && node.node_types?.includes('storage'))
}

function getServiceExposure(node: TopologyNode): ServiceExposure | null {
  const type = (node.service_type || 'ClusterIP').trim()
  const normalized = type.toLowerCase()
  const nodePorts = (node.node_ports || []).filter((port): port is number => typeof port === 'number')
  const externalIps = (node.external_ips || []).filter((ip): ip is string => Boolean(ip))

  if (normalized === 'nodeport') {
    const portLabel = nodePorts.length > 1
      ? `${nodePorts[0]}+${nodePorts.length - 1}`
      : nodePorts.length === 1
        ? String(nodePorts[0])
        : ''
    return {
      label: portLabel ? `NP ${portLabel}` : 'NODEPORT',
      title: nodePorts.length > 0 ? `NodePort ${nodePorts.join(', ')}` : 'NodePort service',
      type: 'NodePort',
      nodePorts,
      externalIps,
    }
  }

  if (normalized === 'loadbalancer') {
    return {
      label: 'LB',
      title: externalIps.length > 0 ? `LoadBalancer ${externalIps.join(', ')}` : 'LoadBalancer service',
      type: 'LoadBalancer',
      nodePorts,
      externalIps,
    }
  }

  if (normalized === 'externalname') {
    return {
      label: 'EXT',
      title: 'ExternalName service',
      type: 'ExternalName',
      nodePorts,
      externalIps,
    }
  }

  return null
}

function roundCoord(value: number): number {
  return Math.round(value * 10) / 10
}

function buildEdgePath(sourceRect: DOMRect, targetRect: DOMRect, canvasRect: DOMRect): string {
  const source = {
    left: sourceRect.left - canvasRect.left,
    right: sourceRect.right - canvasRect.left,
    top: sourceRect.top - canvasRect.top,
    bottom: sourceRect.bottom - canvasRect.top,
  }
  const target = {
    left: targetRect.left - canvasRect.left,
    right: targetRect.right - canvasRect.left,
    top: targetRect.top - canvasRect.top,
    bottom: targetRect.bottom - canvasRect.top,
  }
  const sourceCx = (source.left + source.right) / 2
  const sourceCy = (source.top + source.bottom) / 2
  const targetCx = (target.left + target.right) / 2
  const targetCy = (target.top + target.bottom) / 2
  const dx = targetCx - sourceCx
  const dy = targetCy - sourceCy

  // Horizontal connection: pods/services sit in columns on desktop.
  if (Math.abs(dx) >= Math.abs(dy) * 0.75) {
    const goingRight = dx >= 0
    const sx = goingRight ? source.right : source.left
    const tx = goingRight ? target.left : target.right
    const sy = sourceCy
    const ty = targetCy
    const span = Math.max(24, Math.abs(tx - sx))
    const bend = Math.min(180, span * 0.45)
    const dir = goingRight ? 1 : -1
    return `M ${roundCoord(sx)} ${roundCoord(sy)} C ${roundCoord(sx + dir * bend)} ${roundCoord(sy)}, ${roundCoord(tx - dir * bend)} ${roundCoord(ty)}, ${roundCoord(tx)} ${roundCoord(ty)}`
  }

  // Vertical connection: used on narrow screens where panes stack.
  const goingDown = dy >= 0
  const sx = sourceCx
  const tx = targetCx
  const sy = goingDown ? source.bottom : source.top
  const ty = goingDown ? target.top : target.bottom
  const span = Math.max(20, Math.abs(ty - sy))
  const bend = Math.min(140, span * 0.45)
  const dir = goingDown ? 1 : -1
  return `M ${roundCoord(sx)} ${roundCoord(sy)} C ${roundCoord(sx)} ${roundCoord(sy + dir * bend)}, ${roundCoord(tx)} ${roundCoord(ty - dir * bend)}, ${roundCoord(tx)} ${roundCoord(ty)}`
}

interface PodChipProps {
  pod: TopologyNode
  parentId?: string
  color: string
  selected: boolean
  focused: boolean
  dimmed: boolean
  exposed?: boolean
  exposureTitle?: string
  onSelect: (id: string) => void
  onHover: (id: string) => void
  onLeave: (id: string, fallback?: string | null) => void
}

function PodChip({ pod, parentId, color, selected, focused, dimmed, exposed = false, exposureTitle, onSelect, onHover, onLeave }: PodChipProps) {
  const meta = pod.ip || pod.namespace || 'no IP'
  const tooltip = [pod.name, pod.namespace, pod.ip, pod.node_name, pod.ports, exposureTitle]
    .filter(Boolean)
    .join(' · ')

  return (
    <button
      type="button"
      className={cx(
        'topology-pod-chip',
        exposed && 'has-exposure',
        selected && 'is-selected',
        focused && 'is-focused',
        dimmed && 'is-dimmed',
      )}
      data-topology-id={pod.id}
      title={tooltip}
      aria-pressed={selected}
      aria-label={`Pod ${pod.name}${pod.namespace ? ` in ${pod.namespace}` : ''}${pod.ip ? `, IP ${pod.ip}` : ''}${exposed && exposureTitle ? `, exposed through ${exposureTitle}` : ''}`}
      onClick={(event) => {
        event.stopPropagation()
        onSelect(pod.id)
      }}
      onMouseEnter={() => onHover(pod.id)}
      onMouseLeave={() => onLeave(pod.id, parentId ?? null)}
      onFocus={() => onHover(pod.id)}
      onBlur={() => onLeave(pod.id, null)}
    >
      <span className="topology-pod-dot" style={{ backgroundColor: color }} aria-hidden="true" />
      <span className="topology-pod-text">
        <span className="topology-pod-name">{pod.name}</span>
        <span className="topology-pod-meta">{meta}</span>
      </span>
      {exposed && (
        <span className="topology-pod-exposed" title={exposureTitle} aria-hidden="true">PORT</span>
      )}
    </button>
  )
}

interface ServiceItemProps {
  node: TopologyNode
  kind: 'service' | 'bgp'
  count?: number
  exposure?: ServiceExposure | null
  selected: boolean
  focused: boolean
  dimmed: boolean
  onSelect: (id: string) => void
  onHover: (id: string) => void
  onLeave: (id: string, fallback?: string | null) => void
}

function ServiceItem({ node, kind, count, exposure, selected, focused, dimmed, onSelect, onHover, onLeave }: ServiceItemProps) {
  const isBgp = kind === 'bgp'
  const displayName = isBgp ? node.name.replace(/^BGP\s+/i, '') : node.name
  const countText = typeof count === 'number'
    ? isBgp
      ? `${count} peer link${count === 1 ? '' : 's'}`
      : `${count} connected pod${count === 1 ? '' : 's'}`
    : null
  const tooltip = [node.name, node.namespace, node.ip, node.ports, countText, exposure?.title]
    .filter(Boolean)
    .join(' · ')

  return (
    <button
      type="button"
      className={cx(
        'topology-service-item',
        isBgp && 'topology-service-item--bgp',
        exposure && 'has-exposure',
        selected && 'is-selected',
        focused && 'is-focused',
        dimmed && 'is-dimmed',
      )}
      data-topology-id={node.id}
      title={tooltip}
      aria-pressed={selected}
      aria-label={`${isBgp ? 'BGP peer' : 'Service'} ${node.name}${exposure ? `, ${exposure.title}` : ''}`}
      onClick={(event) => {
        event.stopPropagation()
        onSelect(node.id)
      }}
      onMouseEnter={() => onHover(node.id)}
      onMouseLeave={() => onLeave(node.id, null)}
      onFocus={() => onHover(node.id)}
      onBlur={() => onLeave(node.id, null)}
    >
      <span className="topology-service-dot" aria-hidden="true" />
      <span className="topology-service-name">{displayName}</span>
      {exposure && (
        <span className="topology-service-exposure" title={exposure.title}>{exposure.label}</span>
      )}
      {typeof count === 'number' && count > 0 && (
        <span className="topology-service-count" aria-hidden="true">{count}</span>
      )}
    </button>
  )
}

export function Topology({ nodes, edges }: TopologyProps) {
  const canvasRef = useRef<HTMLDivElement>(null)
  const [selectedId, setSelectedId] = useState<string | null>(null)
  const [hoveredId, setHoveredId] = useState<string | null>(null)
  const [collapsedNamespaces, setCollapsedNamespaces] = useState<Set<string>>(() => new Set())
  const [edgePaths, setEdgePaths] = useState<EdgePath[]>([])
  const markerPrefix = useId().replace(/[^a-zA-Z0-9_-]/g, '')

  // ── Derived collections ────────────────────────────────────────
  const nodesById = useMemo(() => new Map(nodes.map(node => [node.id, node])), [nodes])

  const clusterNodes = useMemo(() => nodes
    .filter(node => node.type === 'node')
    .sort((a, b) => {
      const roleOrder = (a.role === 'master' ? 0 : 1) - (b.role === 'master' ? 0 : 1)
      if (roleOrder !== 0) return roleOrder
      return a.name.localeCompare(b.name)
    }), [nodes])

  const podNodes = useMemo(() => nodes
    .filter(node => node.type === 'pod')
    .sort((a, b) =>
      (a.namespace || '').localeCompare(b.namespace || '') || a.name.localeCompare(b.name)
    ), [nodes])

  const serviceNodes = useMemo(() => nodes
    .filter(node => node.type === 'service' && !node.id.startsWith('bgp:'))
    .sort((a, b) =>
      (a.namespace || '').localeCompare(b.namespace || '') || a.name.localeCompare(b.name)
    ), [nodes])

  const serviceExposureById = useMemo(() => {
    const map = new Map<string, ServiceExposure>()
    for (const service of serviceNodes) {
      const exposure = getServiceExposure(service)
      if (exposure) map.set(service.id, exposure)
    }
    return map
  }, [serviceNodes])

  const bgpPeers = useMemo(() => nodes
    .filter(node => node.type === 'service' && node.id.startsWith('bgp:'))
    .sort((a, b) => a.name.localeCompare(b.name)), [nodes])

  const masterNodes = useMemo(() => clusterNodes.filter(node => node.role === 'master'), [clusterNodes])
  const workerNodes = useMemo(() => clusterNodes.filter(node => node.role === 'worker'), [clusterNodes])
  const offlineNodes = useMemo(() => clusterNodes.filter(node => node.ready === false), [clusterNodes])
  const hasGpuNodes = clusterNodes.some(node => node.role !== 'master' && node.node_types?.includes('gpu') && !isHybridNode(node))
  const hasStorageNodes = clusterNodes.some(node => node.role !== 'master' && node.node_types?.includes('storage') && !isHybridNode(node))
  const hasHybridNodes = clusterNodes.some(node => node.role !== 'master' && isHybridNode(node))

  const { podsByNodeName, orphanPods } = useMemo(() => {
    const validNodeNames = new Set(clusterNodes.map(node => node.name))
    const byNode = new Map<string, TopologyNode[]>()
    const orphans: TopologyNode[] = []
    for (const pod of podNodes) {
      if (pod.node_name && validNodeNames.has(pod.node_name)) {
        const list = byNode.get(pod.node_name) ?? []
        list.push(pod)
        byNode.set(pod.node_name, list)
      } else {
        orphans.push(pod)
      }
    }
    return { podsByNodeName: byNode, orphanPods: orphans }
  }, [podNodes, clusterNodes])

  const serviceGroups = useMemo(() => {
    const grouped = new Map<string, TopologyNode[]>()
    for (const service of serviceNodes) {
      const namespace = service.namespace || 'unknown'
      const list = grouped.get(namespace) ?? []
      list.push(service)
      grouped.set(namespace, list)
    }
    return Array.from(grouped.entries())
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([namespace, services]) => ({ namespace, services }))
  }, [serviceNodes])

  const serviceNamespaceById = useMemo(() => {
    const map = new Map<string, string>()
    for (const group of serviceGroups) {
      for (const service of group.services) map.set(service.id, group.namespace)
    }
    return map
  }, [serviceGroups])

  const edgesWithKind = useMemo<EdgedTopologyEdge[]>(
    () => edges.map(edge => ({ ...edge, kind: classifyEdge(edge, nodesById) })),
    [edges, nodesById],
  )

  const edgeCounts = useMemo(() => {
    const counts = { service: 0, overlay: 0, bgp: 0 }
    for (const edge of edgesWithKind) counts[edge.kind]++
    return counts
  }, [edgesWithKind])

  const servicePodCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const edge of edgesWithKind) {
      if (edge.kind !== 'service') continue
      const source = nodesById.get(edge.source)
      const target = nodesById.get(edge.target)
      if (source?.type === 'pod' && target?.type === 'service') {
        counts[edge.target] = (counts[edge.target] || 0) + 1
      } else if (target?.type === 'pod' && source?.type === 'service') {
        counts[edge.source] = (counts[edge.source] || 0) + 1
      }
    }
    return counts
  }, [edgesWithKind, nodesById])

  const bgpPeerCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const edge of edgesWithKind) {
      if (edge.kind !== 'bgp') continue
      if (edge.target.startsWith('bgp:')) {
        counts[edge.target] = (counts[edge.target] || 0) + 1
      } else if (edge.source.startsWith('bgp:')) {
        counts[edge.source] = (counts[edge.source] || 0) + 1
      }
    }
    return counts
  }, [edgesWithKind])

  const podExposures = useMemo(() => {
    const map = new Map<string, Array<{ serviceName: string; exposure: ServiceExposure }>>()
    for (const edge of edgesWithKind) {
      if (edge.kind !== 'service') continue
      const source = nodesById.get(edge.source)
      const target = nodesById.get(edge.target)
      const pod = source?.type === 'pod' ? source : target?.type === 'pod' ? target : null
      const service = source?.type === 'service' ? source : target?.type === 'service' ? target : null
      if (!pod || !service) continue
      const exposure = serviceExposureById.get(service.id)
      if (!exposure) continue
      const list = map.get(pod.id) ?? []
      if (!list.some(item => item.serviceName === service.name)) {
        list.push({ serviceName: service.name, exposure })
      }
      map.set(pod.id, list)
    }
    return map
  }, [edgesWithKind, nodesById, serviceExposureById])

  const getPodExposureTitle = (podId: string): string | undefined => {
    const exposures = podExposures.get(podId)
    if (!exposures?.length) return undefined
    return exposures.map(item => `${item.serviceName} (${item.exposure.title})`).join(' · ')
  }

  const namespaceCounts = useMemo(() => {
    const counts: Record<string, number> = {}
    for (const pod of podNodes) {
      const namespace = pod.namespace || 'unknown'
      counts[namespace] = (counts[namespace] || 0) + 1
    }
    return counts
  }, [podNodes])

  const namespaceLegend = useMemo(
    () => Object.entries(namespaceCounts).sort(([a], [b]) => a.localeCompare(b)),
    [namespaceCounts],
  )

  // ── Focus / related-highlight state ───────────────────────────
  const focusId = selectedId && nodesById.has(selectedId)
    ? selectedId
    : hoveredId && nodesById.has(hoveredId)
      ? hoveredId
      : null

  const focusState = useMemo(() => {
    if (!focusId) return { activeEdgeIds: null as Set<string> | null, relatedIds: null as Set<string> | null }
    const activeEdgeIds = new Set<string>()
    const relatedIds = new Set<string>([focusId])
    const focusedNode = nodesById.get(focusId)
    const isClusterNode = focusedNode?.type === 'node'

    let focusedPodIds: Set<string> | null = null
    if (isClusterNode && focusedNode) {
      focusedPodIds = new Set((podsByNodeName.get(focusedNode.name) ?? []).map(pod => pod.id))
      focusedPodIds.forEach(id => relatedIds.add(id))
    }

    for (const edge of edgesWithKind) {
      const hit = isClusterNode
        ? edge.source === focusId ||
          edge.target === focusId ||
          Boolean(focusedPodIds?.has(edge.source)) ||
          Boolean(focusedPodIds?.has(edge.target))
        : edge.source === focusId || edge.target === focusId

      if (hit) {
        activeEdgeIds.add(edge.id)
        relatedIds.add(edge.source)
        relatedIds.add(edge.target)
      }
    }

    return { activeEdgeIds, relatedIds }
  }, [focusId, nodesById, podsByNodeName, edgesWithKind])

  const relatedIds = focusState.relatedIds

  // ── Selected item details shown in the toolbar ────────────────
  const selectedInfo = useMemo<InspectorInfo | null>(() => {
    if (!selectedId) return null
    const item = nodesById.get(selectedId)
    if (!item) return null
    const chips: string[] = []

    if (item.type === 'node') {
      const nodePods = podsByNodeName.get(item.name) ?? []
      const nodePodIds = new Set(nodePods.map(pod => pod.id))
      let serviceLinks = 0
      let overlayLinks = 0
      let bgpLinks = 0
      for (const edge of edgesWithKind) {
        if (edge.kind === 'overlay' && (edge.source === item.id || edge.target === item.id)) {
          overlayLinks++
        } else if (edge.kind === 'bgp' && (edge.source === item.id || edge.target === item.id)) {
          bgpLinks++
        } else if (edge.kind === 'service' && (nodePodIds.has(edge.source) || nodePodIds.has(edge.target))) {
          serviceLinks++
        }
      }
      chips.push(getNodeTypeLabel(item))
      chips.push(item.ready === false ? 'Offline' : 'Ready')
      if (item.ip) chips.push(`IP ${item.ip}`)
      chips.push(`${nodePods.length} pod${nodePods.length === 1 ? '' : 's'}`)
      chips.push(`${serviceLinks} service link${serviceLinks === 1 ? '' : 's'}`)
      chips.push(`${overlayLinks} overlay link${overlayLinks === 1 ? '' : 's'}`)
      if (bgpLinks > 0) chips.push(`${bgpLinks} BGP link${bgpLinks === 1 ? '' : 's'}`)
      return { kind: 'Node', title: item.name, chips }
    }

    const neighborNames = Array.from(new Set(
      edgesWithKind
        .filter(edge => edge.source === selectedId || edge.target === selectedId)
        .map(edge => nodesById.get(edge.source === selectedId ? edge.target : edge.source)?.name)
        .filter((name): name is string => Boolean(name)),
    ))

    if (item.type === 'pod') {
      if (item.namespace) chips.push(item.namespace)
      if (item.ip) chips.push(`IP ${item.ip}`)
      if (item.node_name) chips.push(`Node ${item.node_name}`)
      if (item.ports) chips.push(item.ports)
      const exposures = podExposures.get(item.id)
      if (exposures?.length) {
        chips.push(`Exposed via ${exposures.map(entry => `${entry.serviceName} (${entry.exposure.title})`).join(', ')}`)
      }
      chips.push(`${neighborNames.length} service${neighborNames.length === 1 ? '' : 's'}`)
      if (neighborNames.length > 0) {
        chips.push(`→ ${neighborNames.slice(0, 4).join(', ')}${neighborNames.length > 4 ? ` +${neighborNames.length - 4}` : ''}`)
      }
      return { kind: 'Pod', title: item.name, chips }
    }

    if (selectedId.startsWith('bgp:')) {
      if (item.ip) chips.push(`IP ${item.ip}`)
      chips.push(`${neighborNames.length} peer link${neighborNames.length === 1 ? '' : 's'}`)
      if (neighborNames.length > 0) chips.push(neighborNames.join(', '))
      return { kind: 'BGP peer', title: item.name.replace(/^BGP\s+/i, ''), chips }
    }

    if (item.namespace) chips.push(item.namespace)
    if (item.ip) chips.push(`IP ${item.ip}`)
    if (item.ports) chips.push(item.ports)
    const exposure = serviceExposureById.get(item.id)
    if (exposure) {
      chips.push(`Type ${exposure.type}`)
      if (exposure.nodePorts.length > 0) chips.push(`Node port ${exposure.nodePorts.join(', ')}`)
      if (exposure.externalIps.length > 0) chips.push(`External IP ${exposure.externalIps.join(', ')}`)
    }
    chips.push(`${neighborNames.length} connected pod${neighborNames.length === 1 ? '' : 's'}`)
    if (neighborNames.length > 0) {
      chips.push(`← ${neighborNames.slice(0, 4).join(', ')}${neighborNames.length > 4 ? ` +${neighborNames.length - 4}` : ''}`)
    }
    return { kind: 'Service', title: item.name, chips }
  }, [selectedId, nodesById, podsByNodeName, edgesWithKind, podExposures, serviceExposureById])

  // ── Edge geometry (measured from rendered cards/chips) ────────
  const measureEdges = useCallback(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    const canvasRect = canvas.getBoundingClientRect()
    const rendered = new Map<string, HTMLElement>()
    canvas.querySelectorAll<HTMLElement>('[data-topology-id]').forEach(element => {
      const id = element.dataset.topologyId
      if (id) rendered.set(id, element)
    })

    const nextPaths: EdgePath[] = []
    for (const edge of edgesWithKind) {
      const sourceEl = rendered.get(edge.source)
      const targetEl = rendered.get(edge.target)
      if (!sourceEl || !targetEl) continue
      const sourceRect = sourceEl.getBoundingClientRect()
      const targetRect = targetEl.getBoundingClientRect()
      if (sourceRect.width === 0 || sourceRect.height === 0 || targetRect.width === 0 || targetRect.height === 0) {
        continue
      }
      nextPaths.push({
        id: edge.id,
        kind: edge.kind,
        d: buildEdgePath(sourceRect, targetRect, canvasRect),
      })
    }

    setEdgePaths(prev => {
      if (
        prev.length === nextPaths.length &&
        prev.every((path, index) =>
          path.id === nextPaths[index].id &&
          path.d === nextPaths[index].d &&
          path.kind === nextPaths[index].kind
        )
      ) {
        return prev
      }
      return nextPaths
    })
  }, [edgesWithKind])

  useLayoutEffect(() => {
    measureEdges()
    const frame = requestAnimationFrame(measureEdges)
    return () => cancelAnimationFrame(frame)
  }, [measureEdges, collapsedNamespaces])

  useEffect(() => {
    const canvas = canvasRef.current
    if (!canvas) return
    let frame = 0
    let cancelled = false
    const schedule = () => {
      cancelAnimationFrame(frame)
      frame = requestAnimationFrame(measureEdges)
    }

    let observer: ResizeObserver | null = null
    if (typeof ResizeObserver !== 'undefined') {
      observer = new ResizeObserver(schedule)
      observer.observe(canvas)
    }
    window.addEventListener('resize', schedule)
    if (typeof document !== 'undefined' && document.fonts?.ready) {
      document.fonts.ready.then(() => {
        if (!cancelled) schedule()
      }).catch(() => undefined)
    }

    return () => {
      cancelled = true
      cancelAnimationFrame(frame)
      window.removeEventListener('resize', schedule)
      observer?.disconnect()
    }
  }, [measureEdges])

  // ── Interaction handlers ──────────────────────────────────────
  const handleSelect = useCallback((id: string) => {
    setSelectedId(prev => (prev === id ? null : id))
    setHoveredId(null)
  }, [])

  const handleHover = useCallback((id: string) => {
    setHoveredId(id)
  }, [])

  const handleLeave = useCallback((id: string, fallback: string | null = null) => {
    setHoveredId(prev => (prev === id ? fallback : prev))
  }, [])

  const clearFocus = useCallback(() => {
    setSelectedId(null)
    setHoveredId(null)
  }, [])

  const toggleNamespace = useCallback((namespace: string) => {
    const willCollapse = !collapsedNamespaces.has(namespace)
    setCollapsedNamespaces(prev => {
      const next = new Set(prev)
      if (next.has(namespace)) next.delete(namespace)
      else next.add(namespace)
      return next
    })
    if (willCollapse) {
      setSelectedId(prev => (prev && serviceNamespaceById.get(prev) === namespace ? null : prev))
      setHoveredId(prev => (prev && serviceNamespaceById.get(prev) === namespace ? null : prev))
    }
  }, [collapsedNamespaces, serviceNamespaceById])

  // ── Stats ─────────────────────────────────────────────────────
  const totalNodeCount = clusterNodes.length
  const healthyNodeCount = clusterNodes.filter(node => node.ready !== false).length
  const healthPct = totalNodeCount > 0 ? (healthyNodeCount / totalNodeCount) * 100 : 0
  const healthColor =
    healthPct >= 90 ? 'var(--success)' :
    healthPct >= 70 ? 'var(--warning)' :
    'var(--danger)'

  const orphanCardRelated = orphanPods.some(pod => relatedIds?.has(pod.id))
  const orphanCardDimmed = Boolean(focusId) && !orphanCardRelated

  return (
    <div
      className="topology-container"
      role="region"
      tabIndex={0}
      aria-label="Cluster topology diagram showing nodes, pods, services, and their connections"
      onKeyDown={(event) => {
        if (event.key === 'Escape') clearFocus()
      }}
      onMouseLeave={() => setHoveredId(null)}
    >
      {/* ── Summary bar ─────────────────────────────────────────── */}
      <div className="topology-stats-bar">
        <div className="stat">
          <span className="stat-dot master-dot" />
          <div className="stat-content">
            <span className="stat-value" style={{ color: COLORS.master }}>{masterNodes.length}</span>
            <span className="stat-label">Master{masterNodes.length !== 1 ? 's' : ''}</span>
          </div>
        </div>
        <div className="stat">
          <span className="stat-dot worker-dot" />
          <div className="stat-content">
            <span className="stat-value" style={{ color: COLORS.worker }}>{workerNodes.length}</span>
            <span className="stat-label">Worker{workerNodes.length !== 1 ? 's' : ''}</span>
          </div>
        </div>
        <div className="stat">
          <span className="stat-dot pod-dot" />
          <div className="stat-content">
            <span className="stat-value" style={{ color: 'var(--success)' }}>{podNodes.length}</span>
            <span className="stat-label">Pod{podNodes.length !== 1 ? 's' : ''}</span>
          </div>
        </div>
        <div className="stat">
          <span className="stat-dot service-dot" />
          <div className="stat-content">
            <span className="stat-value" style={{ color: COLORS.service }}>{serviceNodes.length}</span>
            <span className="stat-label">Service{serviceNodes.length !== 1 ? 's' : ''}</span>
          </div>
        </div>
        <div className="stat">
          <span className="stat-dot edge-dot" />
          <div className="stat-content">
            <span className="stat-value" style={{ color: 'var(--text-secondary)' }}>{edges.length}</span>
            <span className="stat-label">Connection{edges.length !== 1 ? 's' : ''}</span>
          </div>
        </div>

        <div className="stats-actions">
          {totalNodeCount > 0 && (
            <div className="stats-health-badge" title={`${healthyNodeCount}/${totalNodeCount} nodes healthy`}>
              <DonutChart
                percentage={healthPct}
                size={22}
                strokeWidth={3}
                color={healthColor}
                showLabel={false}
                glow
              />
              <span style={{ color: healthColor, fontWeight: 700, fontVariantNumeric: 'tabular-nums' }}>
                {healthPct.toFixed(0)}%
              </span>
              <span style={{ color: 'var(--text-tertiary)' }}>healthy</span>
            </div>
          )}
          {offlineNodes.length > 0 && (
            <span className="stats-health-badge" style={{ borderColor: 'rgba(239, 68, 68, 0.3)', color: 'var(--danger)' }}>
              ⚠ {offlineNodes.length} offline
            </span>
          )}
        </div>
      </div>

      {/* ── Focus / inspector bar ──────────────────────────────── */}
      <div className="topology-toolbar">
        <div className="topology-inspector">
          {selectedInfo ? (
            <>
              <span className="topology-inspector-kind">{selectedInfo.kind}</span>
              <span className="topology-inspector-title" title={selectedInfo.title}>{selectedInfo.title}</span>
              {selectedInfo.chips.map((chip, index) => (
                <span key={`${chip}-${index}`} className="topology-inspector-chip" title={chip}>{chip}</span>
              ))}
            </>
          ) : (
            <span className="topology-inspector-hint">
              Click a pod, service, or node to focus it. Click it again to unfocus.
            </span>
          )}
        </div>
        {selectedId && (
          <button type="button" className="topology-clear-btn" onClick={clearFocus}>
            <Icon name="x" size={12} />
            Clear focus
          </button>
        )}
      </div>

      {/* ── Diagram viewport ───────────────────────────────────── */}
      <div className="topology-viewport" onMouseLeave={() => setHoveredId(null)}>
        <div ref={canvasRef} className="topology-canvas" onClick={clearFocus}>
          <svg className="topology-edges" aria-hidden="true" focusable="false">
            <defs>
              <marker
                id={`${markerPrefix}-service-arrow`}
                markerWidth="7"
                markerHeight="7"
                refX="6"
                refY="3.5"
                orient="auto"
                markerUnits="userSpaceOnUse"
              >
                <path d="M 0 0 L 7 3.5 L 0 7 z" fill="var(--topo-amber)" />
              </marker>
            </defs>
            {edgePaths.map(path => {
              const active = Boolean(focusId) && Boolean(focusState.activeEdgeIds?.has(path.id))
              const dimmed = Boolean(focusId) && !active
              return (
                <path
                  key={path.id}
                  d={path.d}
                  className={cx(
                    'topology-edge',
                    `topology-edge--${path.kind}`,
                    active && 'is-active',
                    dimmed && 'is-dimmed',
                  )}
                  markerEnd={path.kind === 'service' ? `url(#${markerPrefix}-service-arrow)` : undefined}
                />
              )
            })}
          </svg>

          {/* Cluster nodes + pods */}
          <div className="topology-pane topology-clusters-pane" aria-label="Cluster nodes and pods">
            <div className="topology-pane-header">
              <div className="topology-pane-heading">
                <h4>Cluster Nodes</h4>
                <span className="topology-pane-count">{clusterNodes.length}</span>
              </div>
              <span className="topology-pane-sub">Pods grouped by node</span>
            </div>

            <div className="topology-node-grid">
              {clusterNodes.map(node => {
                const nodePods = podsByNodeName.get(node.name) ?? []
                const isMaster = node.role === 'master'
                const isOffline = node.ready === false
                const isHybrid = !isMaster && isHybridNode(node)
                const isGpu = !isMaster && !isHybrid && Boolean(node.node_types?.includes('gpu'))
                const isStorage = !isMaster && !isHybrid && Boolean(node.node_types?.includes('storage'))
                const selected = selectedId === node.id
                const focused = focusId === node.id
                const dimmed = Boolean(focusId) &&
                  !selected &&
                  !relatedIds?.has(node.id) &&
                  !nodePods.some(pod => relatedIds?.has(pod.id))

                return (
                  <section
                    key={node.id}
                    className={cx(
                      'topology-node-card',
                      isMaster ? 'is-master' : 'is-worker',
                      isGpu && 'is-gpu',
                      isStorage && 'is-storage',
                      isHybrid && 'is-hybrid',
                      isOffline && 'is-offline',
                      selected && 'is-selected',
                      focused && 'is-focused',
                      dimmed && 'is-dimmed',
                    )}
                    data-topology-id={node.id}
                    role="button"
                    tabIndex={0}
                    aria-pressed={selected}
                    aria-label={`${getNodeTypeLabel(node)} node ${node.name}${node.ip ? `, IP ${node.ip}` : ''}, ${nodePods.length} pods`}
                    onClick={(event) => {
                      event.stopPropagation()
                      handleSelect(node.id)
                    }}
                    onKeyDown={(event) => {
                      if (event.target === event.currentTarget && (event.key === 'Enter' || event.key === ' ')) {
                        event.preventDefault()
                        event.stopPropagation()
                        handleSelect(node.id)
                      }
                    }}
                    onMouseEnter={() => handleHover(node.id)}
                    onMouseLeave={() => handleLeave(node.id, null)}
                    onFocus={(event) => {
                      if (event.target === event.currentTarget) handleHover(node.id)
                    }}
                    onBlur={(event) => {
                      if (event.target === event.currentTarget) handleLeave(node.id, null)
                    }}
                  >
                    <div className="topology-node-header">
                      <div className="topology-node-main">
                        <span
                          className={cx('topology-node-indicator', isOffline && 'is-offline')}
                          aria-hidden="true"
                        />
                        <div className="topology-node-identity">
                          <span className="topology-node-name" title={node.name}>{node.name}</span>
                          <span className="topology-node-meta">
                            {[
                              node.ip,
                              `${nodePods.length} pod${nodePods.length === 1 ? '' : 's'}`,
                              isOffline ? 'OFFLINE' : null,
                            ].filter(Boolean).join(' · ')}
                          </span>
                        </div>
                      </div>
                      <span className="topology-node-role">
                        {isOffline ? 'OFFLINE' : getNodeTypeLabel(node)}
                      </span>
                    </div>

                    {nodePods.length > 0 ? (
                      <div className="topology-pod-grid">
                        {nodePods.map(pod => (
                          <PodChip
                            key={pod.id}
                            pod={pod}
                            parentId={node.id}
                            color={getNamespaceColor(pod.namespace)}
                            selected={selectedId === pod.id}
                            focused={focusId === pod.id}
                            dimmed={Boolean(focusId) && selectedId !== pod.id && !relatedIds?.has(pod.id)}
                            exposed={podExposures.has(pod.id)}
                            exposureTitle={getPodExposureTitle(pod.id)}
                            onSelect={handleSelect}
                            onHover={handleHover}
                            onLeave={handleLeave}
                          />
                        ))}
                      </div>
                    ) : (
                      <div className="topology-node-empty">No pods scheduled on this node</div>
                    )}
                  </section>
                )
              })}

              {orphanPods.length > 0 && (
                <section
                  className={cx(
                    'topology-node-card',
                    'is-unassigned',
                    orphanCardDimmed && 'is-dimmed',
                  )}
                  aria-label={`Unassigned pods, ${orphanPods.length} pods`}
                >
                  <div className="topology-node-header">
                    <div className="topology-node-main">
                      <span className="topology-node-indicator" aria-hidden="true" />
                      <div className="topology-node-identity">
                        <span className="topology-node-name">Unassigned pods</span>
                        <span className="topology-node-meta">
                          {orphanPods.length} pod{orphanPods.length === 1 ? '' : 's'} · no matching node
                        </span>
                      </div>
                    </div>
                    <span className="topology-node-role">NO NODE</span>
                  </div>
                  <div className="topology-pod-grid">
                    {orphanPods.map(pod => (
                      <PodChip
                        key={pod.id}
                        pod={pod}
                        color={getNamespaceColor(pod.namespace)}
                        selected={selectedId === pod.id}
                        focused={focusId === pod.id}
                        dimmed={Boolean(focusId) && selectedId !== pod.id && !relatedIds?.has(pod.id)}
                        exposed={podExposures.has(pod.id)}
                        exposureTitle={getPodExposureTitle(pod.id)}
                        onSelect={handleSelect}
                        onHover={handleHover}
                        onLeave={handleLeave}
                      />
                    ))}
                  </div>
                </section>
              )}

              {clusterNodes.length === 0 && orphanPods.length === 0 && (
                <div className="topology-pane-empty">No cluster nodes in topology data.</div>
              )}
            </div>
          </div>

          {/* Services grouped by namespace */}
          <aside className="topology-pane topology-services-pane" aria-label="Services and BGP peers">
            <div className="topology-pane-header">
              <div className="topology-pane-heading">
                <h4>Services</h4>
                <span className="topology-pane-count">{serviceNodes.length}</span>
              </div>
              <span className="topology-pane-sub">Grouped by namespace</span>
            </div>

            {serviceNodes.length === 0 && bgpPeers.length === 0 && (
              <div className="topology-pane-empty">No services in topology data.</div>
            )}

            {serviceGroups.length > 0 && (
              <div className="topology-service-columns">
                {serviceGroups.map(group => {
                  const collapsed = collapsedNamespaces.has(group.namespace)
                  const groupDimmed = Boolean(focusId) && group.services.every(service =>
                    selectedId !== service.id && !relatedIds?.has(service.id)
                  )
                  return (
                    <section
                      key={group.namespace}
                      className={cx(
                        'topology-service-group',
                        collapsed && 'is-collapsed',
                        groupDimmed && 'is-dimmed',
                      )}
                    >
                      <button
                        type="button"
                        className="topology-service-group-header"
                        onClick={(event) => {
                          event.stopPropagation()
                          toggleNamespace(group.namespace)
                        }}
                        aria-expanded={!collapsed}
                      >
                        <span className="topology-ns-chevron" aria-hidden="true">
                          <Icon name="chevron-right" size={11} />
                        </span>
                        <span
                          className="topology-ns-dot"
                          style={{ backgroundColor: getNamespaceColor(group.namespace) }}
                          aria-hidden="true"
                        />
                        <span className="topology-ns-name" title={group.namespace}>{group.namespace}</span>
                        <span className="topology-ns-count">{group.services.length}</span>
                      </button>
                      {!collapsed && (
                        <div className="topology-service-list">
                          {group.services.map(service => (
                            <ServiceItem
                              key={service.id}
                              node={service}
                              kind="service"
                              count={servicePodCounts[service.id] ?? 0}
                              exposure={serviceExposureById.get(service.id) ?? null}
                              selected={selectedId === service.id}
                              focused={focusId === service.id}
                              dimmed={Boolean(focusId) && selectedId !== service.id && !relatedIds?.has(service.id)}
                              onSelect={handleSelect}
                              onHover={handleHover}
                              onLeave={handleLeave}
                            />
                          ))}
                        </div>
                      )}
                    </section>
                  )
                })}
              </div>
            )}

            {bgpPeers.length > 0 && (
              <section
                className={cx(
                  'topology-service-group',
                  'topology-bgp-group',
                  Boolean(focusId) && bgpPeers.every(peer =>
                    selectedId !== peer.id && !relatedIds?.has(peer.id)
                  ) && 'is-dimmed',
                )}
              >
                <div className="topology-service-group-header topology-service-group-header--static">
                  <span
                    className="topology-ns-dot"
                    style={{ backgroundColor: COLORS.master }}
                    aria-hidden="true"
                  />
                  <span className="topology-ns-name">BGP peers</span>
                  <span className="topology-ns-count">{bgpPeers.length}</span>
                </div>
                <div className="topology-service-list">
                  {bgpPeers.map(peer => (
                    <ServiceItem
                      key={peer.id}
                      node={peer}
                      kind="bgp"
                      count={bgpPeerCounts[peer.id] ?? 0}
                      selected={selectedId === peer.id}
                      focused={focusId === peer.id}
                      dimmed={Boolean(focusId) && selectedId !== peer.id && !relatedIds?.has(peer.id)}
                      onSelect={handleSelect}
                      onHover={handleHover}
                      onLeave={handleLeave}
                    />
                  ))}
                </div>
              </section>
            )}
          </aside>
        </div>
      </div>

      {/* ── Compact legend ─────────────────────────────────────── */}
      <div className="topology-legend">
        <div className="topology-legend-group">
          <span className="topology-legend-label">Pod namespaces</span>
          <div className="topology-legend-items">
            {namespaceLegend.length === 0 && (
              <span className="topology-legend-item">No pods</span>
            )}
            {namespaceLegend.map(([namespace, count]) => (
              <span
                key={namespace}
                className="topology-legend-item"
                title={`${namespace}: ${count} pod${count === 1 ? '' : 's'}`}
              >
                <span
                  className="topology-legend-dot"
                  style={{ backgroundColor: getNamespaceColor(namespace) }}
                  aria-hidden="true"
                />
                {namespace}
                <span className="topology-legend-count">{count}</span>
              </span>
            ))}
          </div>
        </div>

        <div className="topology-legend-group">
          <span className="topology-legend-label">Nodes &amp; links</span>
          <div className="topology-legend-items">
            <span className="topology-legend-item">
              <span className="topology-legend-node topology-legend-node--master" aria-hidden="true" />
              Control plane
            </span>
            <span className="topology-legend-item">
              <span className="topology-legend-node topology-legend-node--worker" aria-hidden="true" />
              Worker
            </span>
            {hasGpuNodes && (
              <span className="topology-legend-item">
                <span className="topology-legend-node topology-legend-node--gpu" aria-hidden="true" />
                GPU
              </span>
            )}
            {hasStorageNodes && (
              <span className="topology-legend-item">
                <span className="topology-legend-node topology-legend-node--storage" aria-hidden="true" />
                Storage
              </span>
            )}
            {hasHybridNodes && (
              <span className="topology-legend-item">
                <span className="topology-legend-node topology-legend-node--hybrid" aria-hidden="true" />
                Hybrid
              </span>
            )}
            <span className="topology-legend-item">
              <span className="topology-legend-line topology-legend-line--service" aria-hidden="true" />
              Pod → Service
              <span className="topology-legend-count">{edgeCounts.service}</span>
            </span>
            <span className="topology-legend-item">
              <span className="topology-legend-line topology-legend-line--overlay" aria-hidden="true" />
              Overlay
              <span className="topology-legend-count">{edgeCounts.overlay}</span>
            </span>
            {edgeCounts.bgp > 0 && (
              <span className="topology-legend-item">
                <span className="topology-legend-line topology-legend-line--bgp" aria-hidden="true" />
                BGP
                <span className="topology-legend-count">{edgeCounts.bgp}</span>
              </span>
            )}
            {serviceExposureById.size > 0 && (
              <span
                className="topology-legend-item"
                title={`${serviceExposureById.size} exposed service${serviceExposureById.size === 1 ? '' : 's'} · ${podExposures.size} pod${podExposures.size === 1 ? '' : 's'} behind them`}
              >
                <span className="topology-legend-exposed">PORT</span>
                Exposed
                <span className="topology-legend-count">{serviceExposureById.size}</span>
              </span>
            )}
          </div>
        </div>
      </div>

      <div className="topology-hint">
        Click to focus · Click again to unfocus · Press Esc to clear · Scroll inside the map to explore
      </div>
    </div>
  )
}
