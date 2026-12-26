/* eslint-disable react-refresh/only-export-components */

import {
  createContext, useContext, useState, useEffect, useRef, useCallback, useMemo, type ReactNode,
} from 'react'
import type {
  Pod, ThreatEvent, CalicoNodeStatus, BGPPeer, IPPool, IPAMBlockSummary,
  CniPolicy, CniTopologyNode, CniTopologyEdge, FelixMetrics,
  DataSourceStatus, PodCoverageItem,
  RbacBinding, PrivilegedPod, PolicyMatrixData, UnsupportedSelectorInfo,
  AlertItem, AlertCounts, AlertsData,
} from '../types'
import { apiJson, unwrapEnvelope, type ApiBody } from '../api'

const REFRESH_MS = 30_000  // 30s background refresh for core data
const STALE_MS = 30_000    // supplementary data refetched if older than this

// ─── Context shape ──────────────────────────────────────────────
export interface DashboardState {
  // Loading / error
  loading: boolean
  setLoading: (v: boolean) => void
  error: string | null
  setError: (v: string | null) => void

  // Core CNI data (always fetched on interval)
  pods: Pod[]
  cniNodes: CalicoNodeStatus[]
  bgpPeers: BGPPeer[]
  ipPools: IPPool[]
  ipamBlocks: IPAMBlockSummary[]
  cniPolicies: CniPolicy[]

  // Supplementary data (fetched per-tab)
  cniTopology: { nodes: CniTopologyNode[]; edges: CniTopologyEdge[] } | null
  felixMetrics: FelixMetrics | null
  policyCoverage: PodCoverageItem[]
  /** Policies whose selector syntax the analyzer couldn't evaluate */
  policyCoverageWarnings: UnsupportedSelectorInfo[]
  policyMatrix: PolicyMatrixData | null
  rbacBindings: RbacBinding[]
  privilegedPods: PrivilegedPod[]
  threats: ThreatEvent[]
  alerts: AlertItem[]
  alertsCounts: AlertCounts
  alertsStatus: DataSourceStatus
  alertsDegraded: string[]
  /** Alert ids dismissed locally until the alert stops firing */
  dismissedAlertIds: string[]
  dismissAlert: (id: string) => void
  dismissAllAlerts: () => void

  // Status tracking for data sources
  cniNodesStatus: DataSourceStatus
  ipPoolsStatus: DataSourceStatus
  ipamStatus: DataSourceStatus
  policiesStatus: DataSourceStatus
  policyMatrixStatus: DataSourceStatus
  felixStatus: DataSourceStatus
  topologyStatus: DataSourceStatus
  rbacBindingsStatus: DataSourceStatus
  privilegedPodsStatus: DataSourceStatus

  // WebSocket
  wsConnected: boolean

  // Active tab (panels use this to know when they're visible)
  activeTab: string
  setActiveTab: (tabId: string) => void

  // Actions
  fetchData: () => Promise<void>
  silentRefresh: () => Promise<void>
  refreshView: () => Promise<void>
  fetchAlerts: () => Promise<void>
  /** Bumps on every manual refresh so panels with local state can reload */
  refreshSignal: number
  connectWebSocket: () => void
  exportData: () => void
  clearThreats: () => void

  // Per-tab subscription triggers (called by tab panels)
  subscribeTab: (tabId: string) => void
}

const DashboardContext = createContext<DashboardState | null>(null)

/** Keep only dismissals whose alert is still firing. */
export function pruneDismissedAlerts(dismissed: string[], alerts: AlertItem[]): string[] {
  const activeIds = new Set(alerts.map(a => a.id))
  const next = dismissed.filter(id => activeIds.has(id))
  return next.length === dismissed.length ? dismissed : next
}

export function useDashboard(): DashboardState {
  const ctx = useContext(DashboardContext)
  if (!ctx) throw new Error('useDashboard must be used within DashboardProvider')
  return ctx
}

// ─── useTabSubscription hook ────────────────────────────────────
// Each panel calls this on mount to subscribe to its supplementary data.
// The hook watches `activeTab` from context, fetches when the tab becomes
// visible, and tears down intervals when the tab is hidden.

export function useTabSubscription(
  tabId: string,
  options?: {
    /** Re-fetch at this interval (ms) while the tab is active */
    intervalMs?: number
    /** Re-fetch when the window regains focus */
    refetchOnFocus?: boolean
  }
) {
  const { activeTab, subscribeTab } = useDashboard()
  const isActive = activeTab === tabId
  const intervalRef = useRef<ReturnType<typeof setInterval> | null>(null)

  // Fetch when tab becomes active; clean up interval when hidden
  useEffect(() => {
    if (!isActive) {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
      return
    }

    // Fetch immediately (subscribeTab handles staleness internally)
    subscribeTab(tabId)

    // Set up periodic refresh while tab is active
    if (options?.intervalMs) {
      intervalRef.current = setInterval(() => subscribeTab(tabId), options.intervalMs)
    }

    return () => {
      if (intervalRef.current) {
        clearInterval(intervalRef.current)
        intervalRef.current = null
      }
    }
  }, [isActive, tabId, options?.intervalMs, subscribeTab])

  // Refetch on window focus (only while tab is active)
  useEffect(() => {
    if (!isActive || !options?.refetchOnFocus) return

    const handleVisible = () => {
      if (document.visibilityState === 'visible') subscribeTab(tabId)
    }
    const handleFocus = () => subscribeTab(tabId)

    document.addEventListener('visibilitychange', handleVisible)
    window.addEventListener('focus', handleFocus)
    return () => {
      document.removeEventListener('visibilitychange', handleVisible)
      window.removeEventListener('focus', handleFocus)
    }
  }, [isActive, tabId, options?.refetchOnFocus, subscribeTab])
}

function toStatus(status: string | undefined): DataSourceStatus {
  return status === 'success' ? 'live' : status === 'mock' ? 'mock' : 'error'
}

/** Fetch a JSON envelope endpoint, retrying transient failures like before. */
async function fetchEnvelope<T>(path: string) {
  const result = await apiJson<T>(path, { retries: 2 })
  return unwrapEnvelope<T>(result, { allowMock: true, requireData: false })
}

// ─── Provider ───────────────────────────────────────────────────
export function DashboardProvider({ children }: { children: ReactNode }) {
  // ── Loading / error ─────────────────────────────────────────
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  // ── Core CNI data (always fetched) ──────────────────────────
  const [pods, setPods] = useState<Pod[]>([])
  const [cniNodes, setCniNodes] = useState<CalicoNodeStatus[]>([])
  const [bgpPeers, setBgpPeers] = useState<BGPPeer[]>([])
  const [ipPools, setIpPools] = useState<IPPool[]>([])
  const [ipamBlocks, setIpamBlocks] = useState<IPAMBlockSummary[]>([])
  const [cniPolicies, setCniPolicies] = useState<CniPolicy[]>([])

  // ── Supplementary data (per-tab) ────────────────────────────
  const [cniTopology, setCniTopology] = useState<{ nodes: CniTopologyNode[]; edges: CniTopologyEdge[] } | null>(null)
  const [felixMetrics, setFelixMetrics] = useState<FelixMetrics | null>(null)
  const [policyCoverage, setPolicyCoverage] = useState<PodCoverageItem[]>([])
  const [policyCoverageWarnings, setPolicyCoverageWarnings] = useState<UnsupportedSelectorInfo[]>([])
  const [policyMatrix, setPolicyMatrix] = useState<PolicyMatrixData | null>(null)
  const [rbacBindings, setRbacBindings] = useState<RbacBinding[]>([])
  const [privilegedPods, setPrivilegedPods] = useState<PrivilegedPod[]>([])
  const [threats, setThreats] = useState<ThreatEvent[]>([])
  const [alerts, setAlerts] = useState<AlertItem[]>([])
  const [alertsCounts, setAlertsCounts] = useState<AlertCounts>({ total: 0, critical: 0, warning: 0 })
  const [alertsStatus, setAlertsStatus] = useState<DataSourceStatus>('unknown')
  const [alertsDegraded, setAlertsDegraded] = useState<string[]>([])
  const [dismissedAlertIds, setDismissedAlertIds] = useState<string[]>([])

  // ── Data source status tracking ─────────────────────────────
  const [cniNodesStatus, setCniNodesStatus] = useState<DataSourceStatus>('unknown')
  const [ipPoolsStatus, setIpPoolsStatus] = useState<DataSourceStatus>('unknown')
  const [ipamStatus, setIpamStatus] = useState<DataSourceStatus>('unknown')
  const [policiesStatus, setPoliciesStatus] = useState<DataSourceStatus>('unknown')
  const [policyMatrixStatus, setPolicyMatrixStatus] = useState<DataSourceStatus>('unknown')
  const [felixStatus, setFelixStatus] = useState<DataSourceStatus>('unknown')
  const [topologyStatus, setTopologyStatus] = useState<DataSourceStatus>('unknown')
  const [rbacBindingsStatus, setRbacBindingsStatus] = useState<DataSourceStatus>('unknown')
  const [privilegedPodsStatus, setPrivilegedPodsStatus] = useState<DataSourceStatus>('unknown')

  // ── WebSocket ───────────────────────────────────────────────
  const [wsConnected, setWsConnected] = useState(false)

  // ── Active tab state ────────────────────────────────────────
  const [activeTab, setActiveTab] = useState(() => {
    const stored = localStorage.getItem('pharos-tab')
    return stored && stored !== 'dashboard' ? stored : 'cni-health'
  })

  // ── Manual refresh signal (bumped by the topbar refresh button) ──
  const [refreshSignal, setRefreshSignal] = useState(0)
  const handleSetActiveTab = useCallback((tabId: string) => {
    setActiveTab(tabId)
    localStorage.setItem('pharos-tab', tabId)
  }, [])

  // ── Refs ────────────────────────────────────────────────────
  const refreshIntervalRef = useRef<ReturnType<typeof setInterval> | null>(null)
  const wsRef = useRef<WebSocket | null>(null)
  const threatIdRef = useRef(1)
  const reconnectRef = useRef(0)

  // Per-tab subscription tracking: stores the last-fetch timestamp per tab
  const tabLastFetch = useRef<Record<string, number>>({})

  // ── Core data fetch (always on interval) ────────────────────
  const fetchCoreData = useCallback(async () => {
    const [podsRes, nodesRes, poolsRes, ipamRes, policiesRes, bgpRes] = await Promise.all([
      apiJson<{ items?: Pod[] }>('/api/network/pods', { retries: 2 }),
      fetchEnvelope<CalicoNodeStatus[]>('/api/cni/nodes'),
      fetchEnvelope<IPPool[]>('/api/cni/ippools'),
      fetchEnvelope<IPAMBlockSummary[]>('/api/cni/ipam/utilization'),
      fetchEnvelope<CniPolicy[]>('/api/cni/policies'),
      apiJson<BGPPeer[]>('/api/cni/bgp-peers', { retries: 2 }),
    ])

    if (podsRes.ok) {
      setPods(podsRes.body?.items || [])
    }
    setCniNodes(nodesRes.data || [])
    setCniNodesStatus(nodesRes.source)
    setIpPools(poolsRes.data || [])
    setIpPoolsStatus(poolsRes.source)
    setIpamBlocks(ipamRes.data || [])
    setIpamStatus(ipamRes.source)
    setCniPolicies(policiesRes.data || [])
    setPoliciesStatus(policiesRes.source)
    if (bgpRes.ok) {
      setBgpPeers(bgpRes.body?.data || [])
    }
  }, [])

  // ── Supplementary data fetchers (per-tab) ───────────────────
  const fetchTopology = useCallback(async () => {
    const env = await fetchEnvelope<{ nodes: CniTopologyNode[]; edges: CniTopologyEdge[] }>(
      '/api/cni/topology',
    )
    setCniTopology(env.data || null)
    setTopologyStatus(env.source)
  }, [])

  const fetchFelix = useCallback(async () => {
    const env = await fetchEnvelope<FelixMetrics>('/api/cni/metrics/felix')
    setFelixMetrics(env.data || null)
    setFelixStatus(env.source)
  }, [])

  const fetchCoverage = useCallback(async () => {
    const result = await apiJson<PodCoverageItem[]>('/api/cni/policies/coverage', { retries: 2 })
    if (result.ok) {
      const d = result.body as CoverageResponse | null
      setPolicyCoverage(d?.data || [])
      setPolicyCoverageWarnings(d?.unsupported_selectors || [])
    }
  }, [])

  const fetchPolicyMatrix = useCallback(async () => {
    const env = await fetchEnvelope<PolicyMatrixData>('/api/cni/policy-matrix')
    setPolicyMatrix(env.data || null)
    setPolicyMatrixStatus(env.source)
  }, [])

  // The policies tab needs both coverage and the policy-matrix (endpoints + impact)
  const fetchPoliciesTab = useCallback(async () => {
    await Promise.all([fetchCoverage(), fetchPolicyMatrix()])
  }, [fetchCoverage, fetchPolicyMatrix])

  const fetchSecurity = useCallback(async () => {
    const [rbacEnv, privEnv] = await Promise.all([
      fetchEnvelope<RbacBinding[]>('/api/security/rbac'),
      fetchEnvelope<PrivilegedPod[]>('/api/security/privileged-pods'),
    ])
    setRbacBindings(rbacEnv.data || [])
    setRbacBindingsStatus(rbacEnv.source)
    setPrivilegedPods(privEnv.data || [])
    setPrivilegedPodsStatus(privEnv.source)
  }, [])

  // ── Threat vault history fetcher ───────────────────────────────
  const fetchThreatHistory = useCallback(async () => {
    const result = await apiJson('/api/threats/history', { retries: 2 })
    if (result.ok) {
      const events = result.body?.events
      const newEvents = (Array.isArray(events) ? events : []) as ThreatEvent[]
      if (newEvents.length === 0) return

      setThreats(prev => {
        // If the WebSocket has already delivered live events, don't
        // overwrite them — history is only meant to seed an empty tab.
        if (prev.length > 0) return prev
        return newEvents.map((evt, i) => ({
          ...evt,
          id: `history-${i}`,
        }))
      })
    }
  }, [])

  // ── Threshold alerts fetcher ───────────────────────────────────
  const fetchAlerts = useCallback(async () => {
    const result = await apiJson<AlertsData>('/api/alerts', { retries: 2 })
    const d = result.body as (ApiBody<AlertsData> & { degraded?: string[] }) | null
    if (result.ok && d) {
      const data = d.data
      const list = Array.isArray(data?.alerts) ? data.alerts : []
      setAlerts(list)
      // Drop dismissal records for alerts that are no longer firing so a
      // later recurrence surfaces in the banner again.
      setDismissedAlertIds(prev => pruneDismissedAlerts(prev, list))
      setAlertsCounts(
        data?.counts && typeof data.counts.total === 'number'
          ? data.counts
          : {
              total: list.length,
              critical: list.filter(a => a.severity === 'critical').length,
              warning: list.filter(a => a.severity === 'warning').length,
            },
      )
      setAlertsDegraded(
        Array.isArray(data?.degraded)
          ? data.degraded
          : Array.isArray(d.degraded)
            ? d.degraded
            : [],
      )
      setAlertsStatus(toStatus(d.status))
    } else {
      setAlertsStatus('error')
    }
  }, [])

  // Map tab IDs to their supplementary fetch function
  const tabDataFetchers = useMemo<Record<string, () => Promise<void>>>(() => ({
    'topology': fetchTopology,
    'cni-health': fetchFelix,
    'policies': fetchPoliciesTab,
    'security': fetchSecurity,
    'threats': fetchThreatHistory,
  }), [fetchTopology, fetchFelix, fetchPoliciesTab, fetchSecurity, fetchThreatHistory])

  // ── Alert dismissal (local, cleared when the alert stops firing) ──
  const dismissAlert = useCallback((id: string) => {
    setDismissedAlertIds(prev => (prev.includes(id) ? prev : [...prev, id]))
  }, [])

  const dismissAllAlerts = useCallback(() => {
    setDismissedAlertIds(prev => {
      const next = [...prev]
      for (const alert of alerts) {
        if (!next.includes(alert.id)) next.push(alert.id)
      }
      return next
    })
  }, [alerts])

  // ── Manual refresh of the current view (topbar button) ─────
  // Force-fetches core data AND all supplementary data, bypassing the
  // staleness gate, then bumps refreshSignal so panels that hold their
  // own local state (e.g. Cluster Config) reload too.
  const refreshView = useCallback(async () => {
    setError(null)
    try {
      await fetchCoreData()
      await Promise.all([
        fetchTopology(),
        fetchFelix(),
        fetchPoliciesTab(),
        fetchSecurity(),
        fetchThreatHistory(),
        fetchAlerts(),
      ])
      setRefreshSignal(n => n + 1)
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connection lost'
      setError(`Data fetch failed: ${msg}`)
      setCniNodesStatus('error')
      setIpPoolsStatus('error')
      setIpamStatus('error')
      setPoliciesStatus('error')
      setFelixStatus('error')
      setPolicyMatrixStatus('error')
      setTopologyStatus('error')
    }
  }, [fetchCoreData, fetchTopology, fetchFelix, fetchPoliciesTab, fetchSecurity, fetchThreatHistory, fetchAlerts])

  // ── Silent refresh (background — no loading overlay) ────────
  const silentRefresh = useCallback(async () => {
    try {
      await fetchCoreData()
      // Keep Felix metrics and alert rules fresh for background views
      await Promise.all([fetchFelix(), fetchAlerts()])
    } catch (err) {
      const msg = err instanceof Error ? err.message : 'Connection lost'
      setError(`Data fetch failed: ${msg}`)
      setCniNodesStatus('error')
      setIpPoolsStatus('error')
      setIpamStatus('error')
      setPoliciesStatus('error')
      setFelixStatus('error')
      setTopologyStatus('error')
    }
  }, [fetchCoreData, fetchFelix, fetchAlerts])

  // ── Explicit fetch with loading overlay ─────────────────────
  const fetchData = useCallback(async () => {
    setLoading(true)
    setError(null)
    try {
      await fetchCoreData()
      // Also fetch supplementary data on initial load
      await Promise.all([
        fetchTopology(),
        fetchFelix(),
        fetchPoliciesTab(),
        fetchSecurity(),
        fetchAlerts(),
      ])
    } catch (err) {
      setError(`Error: ${err instanceof Error ? err.message : 'Unknown error'}`)
    } finally {
      setLoading(false)
    }
  }, [fetchCoreData, fetchTopology, fetchFelix, fetchPoliciesTab, fetchSecurity, fetchAlerts])

  // ── Per-tab subscription: called when a tab becomes active ──
  const subscribeTab = useCallback((tabId: string) => {
    const now = Date.now()
    const lastFetch = tabLastFetch.current[tabId] ?? 0
    const fetcher = tabDataFetchers[tabId]

    if (fetcher && (now - lastFetch > STALE_MS)) {
      tabLastFetch.current[tabId] = now
      fetcher()
    }
  }, [tabDataFetchers])

  // ── WebSocket for threats ───────────────────────────────────
  const MAX_RECONNECT_ATTEMPTS = 10

  const connectWebSocket = useCallback(function connectWebSocketImpl() {
    if (wsRef.current && (wsRef.current.readyState === WebSocket.OPEN || wsRef.current.readyState === WebSocket.CONNECTING)) {
      return
    }
    reconnectRef.current = 0
    if (wsRef.current) {
      wsRef.current.onclose = null
      wsRef.current.close()
      wsRef.current = null
    }

    const protocol = window.location.protocol === 'https:' ? 'wss:' : 'ws:'
    const wsUrl = `${protocol}//${window.location.host}/api/threats/ws/threats`
    const ws = new WebSocket(wsUrl)
    wsRef.current = ws

    ws.onopen = () => { reconnectRef.current = 0; setWsConnected(true); setError(null) }
    ws.onmessage = (event) => {
      try {
        const threat = JSON.parse(event.data)
        threat.id = `threat-${threatIdRef.current++}`
        setThreats(prev => [threat, ...prev].slice(0, 50))
      } catch { /* ignore parse errors */ }
    }
    ws.onerror = () => { setWsConnected(false); setError('WebSocket connection failed') }
    ws.onclose = () => {
      if (wsRef.current === ws) {
        wsRef.current = null
        setWsConnected(false)
        const attempt = reconnectRef.current
        if (attempt < MAX_RECONNECT_ATTEMPTS) {
          reconnectRef.current = attempt + 1
          const delay = Math.min(30000, 1000 * 2 ** attempt) + Math.random() * 500
          window.setTimeout(() => {
            connectWebSocketImpl()
          }, delay)
        }
      }
    }
  }, [])

  // Cleanup WebSocket on unmount
  useEffect(() => {
    return () => {
      if (wsRef.current) {
        wsRef.current.onclose = null
        wsRef.current.close()
        wsRef.current = null
      }
    }
  }, [])

  // ── Export data as JSON ─────────────────────────────────────
  const exportData = useCallback(() => {
    const data = {
      exportedAt: new Date().toISOString(),
      dashboard: {
        pods,
        cniNodes,
        bgpPeers,
        ipPools,
        ipamBlocks,
        cniPolicies,
        cniTopology,
        felixMetrics,
        policyCoverage,
        policyMatrix,
        rbacBindings,
        privilegedPods,
        alerts,
      },
      threats,
    }

    const blob = new Blob([JSON.stringify(data, null, 2)], { type: 'application/json' })
    const url = URL.createObjectURL(blob)
    const a = document.createElement('a')
    a.href = url
    a.download = `pharos-export-${new Date().toISOString().slice(0, 10)}.json`
    document.body.appendChild(a)
    a.click()
    document.body.removeChild(a)
    URL.revokeObjectURL(url)
  }, [pods, cniNodes, bgpPeers, ipPools, ipamBlocks, cniPolicies, cniTopology, felixMetrics, policyCoverage, policyMatrix, rbacBindings, privilegedPods, threats, alerts])

  const clearThreats = useCallback(() => { setThreats([]) }, [])

  // ── Effects ─────────────────────────────────────────────────

  // Background refresh interval (core data only)
  useEffect(() => {
    if (refreshIntervalRef.current) clearInterval(refreshIntervalRef.current)
    refreshIntervalRef.current = setInterval(silentRefresh, REFRESH_MS)
    return () => {
      if (refreshIntervalRef.current) clearInterval(refreshIntervalRef.current)
    }
  }, [silentRefresh])

  // Initial data load
  useEffect(() => {
    const timer = window.setTimeout(() => {
      void fetchData()
    }, 0)
    return () => window.clearTimeout(timer)
  }, [fetchData])

  const value: DashboardState = {
    loading, setLoading, error, setError,
    pods, cniNodes, bgpPeers, ipPools, ipamBlocks, cniPolicies,
    cniTopology, felixMetrics, policyCoverage, policyCoverageWarnings,
    policyMatrix, rbacBindings, privilegedPods, threats,
    alerts, alertsCounts, alertsStatus, alertsDegraded,
    dismissedAlertIds, dismissAlert, dismissAllAlerts,
    cniNodesStatus, ipPoolsStatus, ipamStatus, policiesStatus, policyMatrixStatus,
    felixStatus, topologyStatus, rbacBindingsStatus, privilegedPodsStatus,
    wsConnected,
    activeTab, setActiveTab: handleSetActiveTab,
    fetchData, silentRefresh, refreshView, fetchAlerts, refreshSignal,
    connectWebSocket, exportData, clearThreats,
    subscribeTab,
  }

  return (
    <DashboardContext.Provider value={value}>
      {children}
    </DashboardContext.Provider>
  )
}
