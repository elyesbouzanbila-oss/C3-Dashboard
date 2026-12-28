export interface ContainerPort {
  containerPort: number
  protocol?: string
  name?: string
}

export interface ServicePort {
  port: number
  targetPort?: number
  protocol?: string
  name?: string
  nodePort?: number
}

export interface Pod {
  name: string
  namespace: string
  pod_ip: string
  node_name: string
  phase: string
  labels: Record<string, string>
  containers: Array<{ name: string; image: string; ports?: ContainerPort[] | null }>
}

export interface TopologyNode {
  id: string
  type: 'pod' | 'service' | 'node'
  namespace?: string
  name: string
  ip?: string
  labels?: Record<string, string>
  node_name?: string
  role?: 'master' | 'worker'
  node_types?: string[]
  capacity?: Record<string, string>
  ready?: boolean
  ports?: string | null
  service_type?: string | null
  node_ports?: number[] | null
  external_ips?: string[] | null
}

export interface TopologyEdge {
  id: string
  source: string
  target: string
  label?: string
}

export interface ThreatEvent {
  id: string
  priority: 'Critical' | 'High' | 'Medium' | 'Warning'
  rule: string
  output: string
  time: string
}

export interface RbacBinding {
  name: string
  namespace?: string
  binding_type: string
  role_ref: { kind: string; name: string; api_group: string }
  subjects: Array<{ kind: string; name: string; namespace?: string }>
}

export interface PrivilegedPod {
  name: string
  namespace: string
  container: string
  image: string
  privileged: boolean
  run_as_user?: number
}

export interface NodeMetric {
  name: string
  os: string
  kubeletVersion: string
  capacity: { cpu: string; memory: string }
  usage: { cpu: string; memory: string }
}

export interface ContainerMetric {
  name: string
  image: string
  cpu: {
    usage: string
    request?: string
    limit?: string
  }
  memory: {
    usage: string
    request?: string
    limit?: string
  }
}

export interface PodMetric {
  namespace: string
  name: string
  node: string
  containers: ContainerMetric[]
  pod_cpu_usage: string
  pod_memory_usage: string
}

export interface StorageClass {
  metadata: { name: string; annotations?: Record<string, string> }
  provisioner: string
}

export interface PVC {
  metadata: { uid: string; name: string; namespace: string }
  status: { phase: string }
  spec: { resources: { requests: { storage: string } } }
}

export interface StorageData {
  storageClasses: StorageClass[]
  persistentVolumeClaims: PVC[]
}

export interface PromSeriesPoint {
  timestamp: number  // Unix seconds
  value: number
}

export interface PromSeries {
  label: string         // container name or pod name
  values: PromSeriesPoint[]
}

export interface PrometheusResponse {
  status: 'success' | 'mock' | 'error'
  data: {
    resultType: string
    result: Array<{
      metric: Record<string, string>
      values: Array<[number, string]>
    }>
  } | null
}

export type DataSourceStatus = 'live' | 'mock' | 'error' | 'unknown'

export interface MetricsResponse<T> {
  status: 'success' | 'mock' | 'error'
  data: T
}

// ─── CNI (Calico) Types ──────────────────────────────────────────

export interface CalicoNodeStatus {
  node: string
  calico_ready?: boolean      // consolidated indicator (felix + bird share one readiness probe)
  felix_ready: boolean         // legacy, kept for backward compat
  bird_ready: boolean          // legacy, kept for backward compat
  ip?: string | null
  uptime_seconds?: number | null
  last_reported?: string | null
}

export interface BGPPeer {
  name: string
  node?: string | null
  peer_ip?: string | null
  peer_as_number?: number | null
  node_as_number?: number | null
  session_state?: string | null
}

export interface IPPool {
  name: string
  cidr: string
  nat_outgoing: boolean
  disabled: boolean
  mode: string
  node_selector?: string | null
}

export interface IPAMBlockSummary {
  pool: string
  blocks: number
  allocated: number
  total: number
  utilization_pct: number
}

export interface CniPolicy {
  name: string
  namespace?: string | null
  type: 'NetworkPolicy' | 'GlobalNetworkPolicy'
  policy_type?: string[] | null
  selector?: string | null
  order?: number | null
  rules_count: number
  rule_actions?: string[] | null
}

export interface CniTopologyNode {
  id: string
  type?: 'node' | 'pod' | 'service'
  name: string
  role?: string | null
  node_types?: string[] | null
  ip?: string | null
  namespace?: string | null
  labels?: Record<string, string> | null
  node_name?: string | null
  ready?: boolean | null
  ports?: string | null
  service_type?: string | null
  node_ports?: number[] | null
  external_ips?: string[] | null
}

export interface CniTopologyEdge {
  id?: string
  source: string
  target: string
  type?: 'bgp' | 'overlay' | null
}

export interface CniTopologyResponse {
  nodes: CniTopologyNode[]
  edges: CniTopologyEdge[]
}

export interface FelixMetrics {
  active_local_endpoints?: number
  cluster_network_policies?: number
  iptables_restore_errors?: number
  bgp_sessions_active?: number
  int_dataplane_failures?: number
}

export interface PodCoverageItem {
  pod_name: string
  namespace: string
  labels: Record<string, string>
  selecting_policies: string[]
  exposed: boolean
}

export interface UnsupportedSelectorInfo {
  policy_name: string
  selector: string
}

export interface CoverageResponse extends ApiResponse<PodCoverageItem[]> {
  /** Policies whose selector syntax the analyzer couldn't evaluate */
  unsupported_selectors?: UnsupportedSelectorInfo[]
}

// ─── Policy ↔ Pod Matrix (Workload Endpoints + Policy Impact) ────

export interface EndpointRuleDigest {
  allow: number
  deny: number
  log: number
  pass: number
  ports: string[]
}

export interface WorkloadEndpoint {
  namespace: string
  pod_name: string
  labels: Record<string, string>
  node_name?: string | null
  pod_ip?: string | null
  phase?: string | null
  interface_status: 'up' | 'down'
  selecting_policies: Array<{ name: string; type: string }>
  exposed: boolean
  ingress: EndpointRuleDigest
  egress: EndpointRuleDigest
}

export interface PolicyRuleDetail {
  index: number
  direction: 'Ingress' | 'Egress'
  action: string
  protocol?: string | null
  ports: string[]
  source_selector?: string | null
  destination_selector?: string | null
  matched_pods: Array<{ namespace: string; pod_name: string }>
  matched_count: number
}

export interface PolicyImpact {
  name: string
  namespace?: string | null
  type: 'NetworkPolicy' | 'GlobalNetworkPolicy'
  selector?: string | null
  selected_pods: Array<{ namespace: string; pod_name: string }>
  selected_count: number
  rules: PolicyRuleDetail[]
  actions: string[]
}

export interface PolicyMatrixData {
  workload_endpoints: WorkloadEndpoint[]
  policy_impacts: PolicyImpact[]
}

export interface ApiResponse<T> {
  status: 'success' | 'mock' | 'error'
  data: T
}

// ─── Policy Verdict ───────────────────────────────────────────────

export interface VerdictDecidingRule {
  policy_name: string
  policy_namespace?: string | null
  policy_type: 'NetworkPolicy' | 'GlobalNetworkPolicy'
  policy_order?: number | null
  direction: 'Ingress' | 'Egress'
  index: number
  action: string
  protocol?: string | null
  ports: string[]
  peer_selector?: string | null
  peer_namespace_selector?: string | null
  peer_nets: string[]
}

export interface VerdictSelectingPolicy {
  name: string
  namespace?: string | null
  type: string
}

export interface VerdictDirectionResult {
  direction: 'Ingress' | 'Egress'
  allowed: boolean
  outcome: 'allowed_by_rule' | 'allowed_by_default' | 'denied_by_rule' | 'denied_by_default'
  summary: string
  deciding_rule?: VerdictDecidingRule | null
  selecting_policies: VerdictSelectingPolicy[]
}

export interface VerdictPodInfo {
  name: string
  namespace: string
  labels: Record<string, string>
  pod_ip?: string | null
}

export interface PolicyVerdictResult {
  source: VerdictPodInfo
  target: VerdictPodInfo
  protocol: string
  port?: number | null
  allowed: boolean
  verdict: 'Allowed' | 'Denied'
  directions: {
    egress: VerdictDirectionResult
    ingress: VerdictDirectionResult
  }
  warnings: string[]
}

// ─── Cluster Management Types ─────────────────────────────────────

export interface K8sNamespace {
  name: string
  status?: string
  labels?: Record<string, string>
}

export interface K8sService {
  name: string
  namespace: string
  cluster_ip: string
  type: string
  ports: string
}

export interface K8sConfigMap {
  name: string
  namespace: string
  keys: string[]
}

export interface K8sSecret {
  name: string
  namespace: string
  type: string
  keys: string[]
}

export interface K8sDeployment {
  name: string
  namespace: string
  replicas: number
  ready_replicas: number
  image: string
}

export interface K8sNode {
  name: string
  role: string
  node_types?: string[]
  ip: string
  ready: boolean
  unschedulable: boolean
  kubelet_version: string
  os_image: string
}

export interface ConfigSettings {
  k8s_mode: string
  prometheus_url: string
  ai_enabled: boolean
  ai_model: string
  frontend_url: string
  has_api_key: boolean
  has_super_user_password: boolean
  has_redis_password: boolean
  has_falco_webhook_secret: boolean
}

export interface IPPoolFormData {
  name: string
  cidr: string
  nat_outgoing: boolean
  disabled: boolean
  mode: 'ipip' | 'vxlan' | 'none'
  node_selector: string
}

export interface BGPPeerFormData {
  name: string
  peer_ip: string
  peer_as_number: number
  node_as_number?: number | null
  node?: string | null
}

// ─── Policy What-if Simulator ─────────────────────────────────────

export interface PolicyDraftPayload {
  name: string
  type: 'NetworkPolicy' | 'GlobalNetworkPolicy'
  namespace?: string | null
  selector: string
  order?: number | null
  tier?: string | null
  namespace_selector?: string | null
  policy_type: Array<'Ingress' | 'Egress'>
  ingress: Array<Record<string, unknown>>
  egress: Array<Record<string, unknown>>
}

export interface PolicySimulationResult {
  policy: {
    name: string
    namespace?: string | null
    type: 'NetworkPolicy' | 'GlobalNetworkPolicy'
    selector: string
    policy_type: string[]
    order?: number | null
    tier?: string | null
    namespace_selector?: string | null
  }
  replaces_existing: boolean
  /** Changes against the existing policy when replacing; [] for a new policy. */
  diff?: DriftChange[]
  selected_pods: Array<{ namespace: string; pod_name: string }>
  selected_count: number
  newly_covered: Array<{ namespace: string; pod_name: string }>
  newly_covered_count: number
  newly_exposed: Array<{ namespace: string; pod_name: string }>
  newly_exposed_count: number
  changes: Array<{
    namespace: string
    pod_name: string
    change: 'became_covered' | 'became_exposed'
    before_policies: string[]
    after_policies: string[]
  }>
  exposed_before: number
  exposed_after: number
  covered_before: number
  covered_after: number
  namespace_summary: Array<{
    namespace: string
    total: number
    exposed_before: number
    exposed_after: number
  }>
  warnings: string[]
}

export interface PolicyRemovalResult {
  policy: {
    name: string
    namespace?: string | null
    type: 'NetworkPolicy' | 'GlobalNetworkPolicy'
  }
  removed: boolean
  removed_policy?: Record<string, unknown> | null
  newly_covered: Array<{ namespace: string; pod_name: string }>
  newly_covered_count: number
  newly_exposed: Array<{ namespace: string; pod_name: string }>
  newly_exposed_count: number
  changes: PolicySimulationResult['changes']
  exposed_before: number
  exposed_after: number
  covered_before: number
  covered_after: number
  namespace_summary: PolicySimulationResult['namespace_summary']
  warnings: string[]
}

// ─── Policy Drift ─────────────────────────────────────────────────

export interface BaselineMeta {
  saved_at?: string | null
  saved_by?: string | null
  policy_count: number
}

export interface DriftPolicySummary {
  name: string
  namespace?: string | null
  type: string
  selector?: string | null
  policy_type?: string[] | null
  order?: number | null
  rule_count: number
}

export interface DriftRuleChange {
  index: number
  rule?: Record<string, unknown>
  before?: Record<string, unknown>
  after?: Record<string, unknown>
}

export interface DriftChange {
  field: string
  before?: unknown
  after?: unknown
  direction?: string
  added?: DriftRuleChange[]
  removed?: DriftRuleChange[]
  modified?: DriftRuleChange[]
}

export interface ChangedPolicy {
  name: string
  namespace?: string | null
  type: string
  selector?: string | null
  changes: DriftChange[]
}

export interface PolicyDriftData {
  has_baseline: boolean
  baseline: BaselineMeta | null
  /** Saved snapshots, newest first (includes the current baseline). */
  history?: BaselineMeta[]
  drift: {
    summary: {
      added: number
      removed: number
      changed: number
      unchanged: number
      has_changes: boolean
    }
    added: DriftPolicySummary[]
    removed: DriftPolicySummary[]
    changed: ChangedPolicy[]
  } | null
}

// ─── Exposure Findings ────────────────────────────────────────────

export type FindingCategory =
  | 'exposed-pod'
  | 'no-default-deny'
  | 'bgp-down'
  | 'ipam-high'
  | 'privileged-pod'

export type FindingSeverity = 'critical' | 'high' | 'medium' | 'low'

export interface FindingItem {
  id: string
  category: FindingCategory
  severity: FindingSeverity
  title: string
  detail: string
  namespace?: string | null
  target: string
  suggestion: string
  acknowledged?: boolean
  acknowledged_at?: string | null
  acknowledged_by?: string | null
}

export interface FindingsReport {
  generated_at: string
  ipam_threshold_pct: number
  summary: {
    critical: number
    high: number
    medium: number
    low: number
    total: number
    acknowledged?: number
  }
  by_category: Record<string, number>
  findings: FindingItem[]
  warnings: string[]
}

// ─── SecOps Types ────────────────────────────────────────────────

export interface AlertItem {
  id: string
  rule: 'ipam_utilization' | 'bgp_peer_down' | 'threat_burst' | string
  severity: 'critical' | 'warning'
  title: string
  message: string
  value?: number | string
  threshold?: number | string
  resource?: string
  details?: Record<string, unknown>
}

export interface AlertCounts {
  total: number
  critical: number
  warning: number
}

export interface AlertWebhookSummary {
  configured: boolean
  sent: number
  failed: number
  skipped: number
  alerts?: number
  error?: string
}

export interface AlertsData {
  alerts: AlertItem[]
  counts: AlertCounts
  thresholds?: Record<string, number>
  evaluated_at?: number
  evaluated_at_iso?: string
  degraded?: string[]
  webhook?: AlertWebhookSummary
}

export interface ActiveSession {
  id: string
  username: string
  role: 'admin' | 'viewer'
  ip: string
  created_at: number
  expires_at: number
  last_seen: number
  current?: boolean
}

export interface ThreatTimelineEvent {
  id: string
  priority: 'Critical' | 'High' | 'Medium' | 'Warning'
  original_priority: string
  rule: string
  output: string
  time: string
  ts: number
  bucket_index: number
}

export interface ThreatTimelineBucket {
  start: number
  iso: string
  Critical: number
  High: number
  Medium: number
  Warning: number
  total: number
  audit_changes: number
}

export interface ThreatAuditChange {
  id: string
  ts: number
  iso: string
  actor: string
  action: string
  target: string
  success: boolean
  bucket_index: number
  related_threats: number
  error?: string
}

export interface ThreatTimelineTotals {
  Critical: number
  High: number
  Medium: number
  Warning: number
  total: number
  audit_changes: number
  correlated_changes: number
}

export interface ThreatTimelineData {
  window_minutes: number
  bucket_seconds: number
  start: number
  end: number
  generated_at: number
  buckets: ThreatTimelineBucket[]
  events: ThreatTimelineEvent[]
  audit_changes: ThreatAuditChange[]
  totals: ThreatTimelineTotals
  correlation_window_seconds: number
  audit_restricted?: boolean
}

export interface StaleIpamBlock {
  name: string
  cidr: string
  pool: string
  allocations: number
  total_slots?: number
  node?: string | null
  affinity?: unknown
  created_at?: string | null
  reason?: string
}

export interface StaleBlockReleaseResult {
  released: string[]
  released_count: number
  skipped: string[]
  skipped_count: number
  errors: Array<{ name: string; error: string }>
  stale_count: number
}
