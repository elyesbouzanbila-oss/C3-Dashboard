import { useState, useEffect, useCallback, useMemo } from 'react'
import './App.css'
import { DashboardProvider, useDashboard } from './context/DashboardContext'
import { Icon } from './components/Icon'
import { ErrorBoundary } from './components/ErrorBoundary'
import { NetworkSection } from './components/NetworkSection'
import { SecuritySection } from './components/SecuritySection'
import { ToolsSection } from './components/ToolsSection'
import { AlertsBanner } from './components/AlertsBanner'
import { ChatPanel } from './components/ChatPanel'
import { applyTheme, getStoredTheme, saveTheme, type Theme } from './theme'
import { LoginPage } from './LoginPage'
import { clearSession, saveSession, useSession, getSessionSecondsRemaining, type Session } from './auth'

const API_BASE_URL = import.meta.env.VITE_API_URL || ''

// ── Section definitions ───────────────────────────────────────
interface SectionDef {
  id: string
  label: string
  icon: React.ReactNode
}

const SECTIONS: SectionDef[] = [
  { id: 'network', label: 'Network', icon: <Icon name="network" /> },
  { id: 'security', label: 'Security', icon: <Icon name="shield" /> },
  { id: 'tools', label: 'Tools', icon: <Icon name="settings" /> },
]

function AppContent({ session }: { session: Session }) {
  const {
    loading, error, setError,
    activeTab,
    wsConnected,
    exportData, connectWebSocket, setActiveTab, silentRefresh, refreshView,
    cniNodesStatus, ipPoolsStatus, ipamStatus, policiesStatus, policyMatrixStatus,
    felixStatus, topologyStatus, rbacBindingsStatus, privilegedPodsStatus,
    threats,
    alerts = [],
    alertsCounts = { total: 0, critical: 0, warning: 0 },
    dismissedAlertIds = [],
    dismissAlert,
    dismissAllAlerts,
  } = useDashboard()

  const [currentTime, setCurrentTime] = useState(new Date())
  const [sidebarCollapsed, setSidebarCollapsed] = useState(false)
  const [mobileMenuOpen, setMobileMenuOpen] = useState(false)
  const [refreshing, setRefreshing] = useState(false)
  const [theme, setTheme] = useState<Theme>(() => getStoredTheme())

  // Session token countdown (15-minute TTL). At zero the session is cleared
  // and the login page takes over automatically.
  const secondsLeft = useMemo(
    () => getSessionSecondsRemaining(session, currentTime.getTime()),
    [session, currentTime],
  )
  const countdownLabel = secondsLeft === null
    ? null
    : `${String(Math.floor(secondsLeft / 60)).padStart(2, '0')}:${String(secondsLeft % 60).padStart(2, '0')}`

  useEffect(() => {
    if (secondsLeft === 0) clearSession()
  }, [secondsLeft])

  const visibleAlerts = useMemo(
    () => alerts.filter(a => !dismissedAlertIds.includes(a.id)),
    [alerts, dismissedAlertIds],
  )

  // Tools (Diagnostics + Configure) are for admin accounts only.
  const isAdmin = session.role === 'admin'
  const visibleSections = useMemo(
    () => SECTIONS.filter(section => section.id !== 'tools' || isAdmin),
    [isAdmin],
  )

  const toggleTheme = useCallback(() => {
    const next: Theme = theme === 'gruvbox' ? 'midnight' : 'gruvbox'
    setTheme(next)
    applyTheme(next)
    saveTheme(next)
  }, [theme])

  // ── Manual refresh of the current view ──
  const handleRefresh = useCallback(async () => {
    if (refreshing) return
    setRefreshing(true)
    try {
      await refreshView()
    } finally {
      setRefreshing(false)
    }
  }, [refreshView, refreshing])

  // ── DEMO DATA detection ──
  const mockSources = useMemo(() => {
    const sources: Array<[string, string]> = [
      ['CNI nodes', cniNodesStatus],
      ['IP pools', ipPoolsStatus],
      ['IPAM', ipamStatus],
      ['Policies', policiesStatus],
      ['Policy matrix', policyMatrixStatus],
      ['Felix', felixStatus],
      ['Topology', topologyStatus],
      ['RBAC', rbacBindingsStatus],
      ['Privileged pods', privilegedPodsStatus],
    ]
    return sources.filter(([, status]) => status === 'mock').map(([label]) => label)
  }, [
    cniNodesStatus, ipPoolsStatus, ipamStatus, policiesStatus, policyMatrixStatus,
    felixStatus, topologyStatus, rbacBindingsStatus, privilegedPodsStatus,
  ])

  useEffect(() => {
    const interval = setInterval(() => setCurrentTime(new Date()), 1000)
    return () => clearInterval(interval)
  }, [])

  // Confirm the session with the backend: an expired token signs out, and the
  // role and username always come from the live account record, never from
  // client-writable storage.
  useEffect(() => {
    if (!session.token) { clearSession(); return }
    let cancelled = false
    fetch(`${API_BASE_URL}/api/auth/me`, { headers: { 'X-Super-User-Token': session.token } })
      .then(async res => {
        if (cancelled) return
        if (res.status === 401) { clearSession(); return }
        if (!res.ok) return
        const data = await res.json().catch(() => null)
        const role = data?.data?.role
        const username = data?.data?.username
        if (!cancelled && (role === 'admin' || role === 'viewer')) {
          const nextUsername = typeof username === 'string' && username ? username : session.username
          if (role !== session.role || nextUsername !== session.username) {
            saveSession({ ...session, role, username: nextUsername })
          }
        }
      })
      .catch(() => { /* backend offline: keep the session; role stays read-only */ })
    return () => { cancelled = true }
  }, [session])

  useEffect(() => {
    silentRefresh()
    if (activeTab === 'threats') {
      connectWebSocket()
    }
  }, [activeTab, connectWebSocket, silentRefresh])

  // Determine active section from active tab (viewers never land on Tools)
  const activeSection = useMemo(() => {
    if (['cni-health', 'ipam', 'topology', 'policies', 'endpoints'].includes(activeTab)) return 'network'
    if (['threats', 'security'].includes(activeTab)) return 'security'
    if (['diagnostics', 'config'].includes(activeTab)) return isAdmin ? 'tools' : 'network'
    return 'network'
  }, [activeTab, isAdmin])

  // If a viewer's active tab is a Tools tab, send them back to Network.
  useEffect(() => {
    if (!isAdmin && ['diagnostics', 'config'].includes(activeTab)) {
      setActiveTab('cni-health')
    }
  }, [isAdmin, activeTab, setActiveTab])

  const handleSectionClick = useCallback((sectionId: string) => {
    if (sectionId === 'tools' && !isAdmin) return
    // Map section to default tab
    const defaults: Record<string, string> = {
      'network': 'cni-health',
      'security': 'threats',
      'tools': 'diagnostics',
    }
    setMobileMenuOpen(false)
    setActiveTab(defaults[sectionId] || 'cni-health')
  }, [isAdmin, setActiveTab])

  const handleSidebarKeyDown = useCallback((e: React.KeyboardEvent) => {
    const currentIdx = visibleSections.findIndex(s => s.id === activeSection)

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault()
        handleSectionClick(visibleSections[(currentIdx + 1) % visibleSections.length].id)
        break
      case 'ArrowUp':
        e.preventDefault()
        handleSectionClick(visibleSections[(currentIdx - 1 + visibleSections.length) % visibleSections.length].id)
        break
      default:
        return
    }
  }, [activeSection, handleSectionClick, visibleSections])

  const threatCount = threats.length

  return (
    <div className="app-layout">
      {/* Mobile overlay */}
      {mobileMenuOpen && (
        <div
          className="mobile-overlay"
          onClick={() => setMobileMenuOpen(false)}
          onKeyDown={e => { if (e.key === 'Escape') setMobileMenuOpen(false) }}
          aria-hidden="true"
        />
      )}

      {/* Sidebar */}
      <aside
        className={`sidebar ${sidebarCollapsed ? 'collapsed' : ''} ${mobileMenuOpen ? 'mobile-open' : ''}`}
        aria-label="Main navigation"
      >
        <div className="sidebar-header">
          <img src="/logo.svg" alt="" className="sidebar-logo" aria-hidden="true" />
          {!sidebarCollapsed && (
            <div className="sidebar-brand">
              <h1>CNI Command Center</h1>
              <span className="sidebar-subtitle">Calico Diagnostics</span>
            </div>
          )}
          <button
            className="sidebar-toggle"
            onClick={() => setSidebarCollapsed(!sidebarCollapsed)}
            aria-label={sidebarCollapsed ? 'Expand sidebar' : 'Collapse sidebar'}
            aria-expanded={!sidebarCollapsed}
          >
            <Icon name={sidebarCollapsed ? 'chevron-right' : 'chevron-down'} size={16} />
          </button>
        </div>

        <nav className="sidebar-nav" role="navigation" onKeyDown={handleSidebarKeyDown}>
          {visibleSections.map(section => {
            const isActive = activeSection === section.id
            const hasAlert = section.id === 'security' && threatCount > 0
            return (
              <button
                key={section.id}
                className={`sidebar-item ${isActive ? 'active' : ''}`}
                onClick={() => handleSectionClick(section.id)}
                aria-current={isActive ? 'page' : undefined}
                title={sidebarCollapsed ? section.label : undefined}
              >
                <span className="sidebar-item-icon">{section.icon}</span>
                {!sidebarCollapsed && (
                  <>
                    <span className="sidebar-item-label">{section.label}</span>
                    {hasAlert && (
                      <span className="sidebar-item-badge">{threatCount}</span>
                    )}
                  </>
                )}
              </button>
            )
          })}
        </nav>

        <div className="sidebar-footer">
          {sidebarCollapsed ? (
            <button
              className="sidebar-expand-btn"
              onClick={() => setSidebarCollapsed(false)}
              aria-label="Expand sidebar"
              title="Expand sidebar"
            >
              <img src="/logo.svg" alt="" className="sidebar-expand-logo" aria-hidden="true" />
            </button>
          ) : (
            <>
              <div className={`sidebar-status ${wsConnected ? 'connected' : ''}`}>
                <span className="sidebar-status-dot" />
                <span>{wsConnected ? 'Live' : 'Offline'}</span>
              </div>
              <button className="sidebar-export-btn" onClick={exportData} title="Export data">
                <Icon name="download" size={14} />
                <span>Export</span>
              </button>
            </>
          )}
        </div>
      </aside>

      {/* Main content area */}
      <div className="main-area">
        {/* Top bar */}
        <header className="topbar">
          <div className="topbar-left">
            <button
              className="mobile-menu-btn"
              onClick={() => setMobileMenuOpen(!mobileMenuOpen)}
              aria-label="Toggle menu"
              aria-expanded={mobileMenuOpen}
            >
              <Icon name="list" size={18} />
            </button>
            <span className="topbar-section">{visibleSections.find(s => s.id === activeSection)?.label}</span>
          </div>
          <div className="topbar-right">
            <div className="topbar-role" title={`Signed in as ${session.username}`}>
              <Icon name="user" size={13} />
              <span className="topbar-role-name">{session.username}</span>
              <span className={`topbar-role-access ${session.role}`}>
                {session.role === 'admin' ? 'Admin' : 'Viewer'}
              </span>
            </div>
            <button
              type="button"
              className="topbar-theme-btn topbar-signout-btn"
              onClick={clearSession}
              title="Sign out"
              aria-label="Sign out"
            >
              <Icon name="arrow-left" size={14} />
              <span>Sign out</span>
            </button>
            <button
              type="button"
              className="topbar-theme-btn"
              onClick={toggleTheme}
              aria-label={`Switch to ${theme === 'gruvbox' ? 'Midnight' : 'Gruvbox'} theme`}
              title={`Theme: ${theme === 'gruvbox' ? 'Gruvbox' : 'Midnight'} (click to switch)`}
            >
              <Icon name="palette" size={14} />
              <span>{theme === 'gruvbox' ? 'Gruvbox' : 'Midnight'}</span>
            </button>
            {mockSources.length > 0 && (
              <div className="topbar-demo-badge" title={`Mock data: ${mockSources.join(', ')}`}>
                <Icon name="alert-triangle" size={12} />
                <span>DEMO</span>
              </div>
            )}
            <button
              className={`topbar-refresh-btn ${refreshing ? 'refreshing' : ''}`}
              onClick={handleRefresh}
              disabled={refreshing}
              aria-label="Refresh current view"
              title="Refresh current view"
            >
              <Icon name="refresh-cw" size={14} />
            </button>
            {countdownLabel !== null && (
              <span
                className={`topbar-session-timer ${secondsLeft !== null && secondsLeft <= 60 ? 'warning' : ''}`}
                title={`Session expires in ${countdownLabel}`}
                aria-label={`Session expires in ${countdownLabel}`}
              >
                <Icon name="clock" size={12} />
                <span>{countdownLabel}</span>
              </span>
            )}
            <span className="topbar-clock">{currentTime.toLocaleTimeString()}</span>
          </div>
        </header>

        {/* Threshold alerts banner */}
        <AlertsBanner
          alerts={visibleAlerts}
          counts={alertsCounts}
          onDismiss={dismissAlert}
          onDismissAll={dismissAllAlerts}
        />

        {/* Error banner */}
        {error && (
          <div className="error-banner" role="alert">
            <div className="error-banner-content">
              <Icon name="x" size={16} className="error-icon" />
              <strong>Error:</strong> {error}
            </div>
            <button className="error-dismiss" onClick={() => setError(null)} aria-label="Dismiss error">
              <Icon name="x" size={14} />
            </button>
          </div>
        )}

        {/* Content */}
        <main className="content">
          {loading && (
            <div className="loading-overlay">
              <div className="spinner" />
              <span>Loading data...</span>
            </div>
          )}

          <ErrorBoundary>
            {activeSection === 'network' && <NetworkSection />}
            {activeSection === 'security' && <SecuritySection />}
            {activeSection === 'tools' && isAdmin && <ToolsSection />}
          </ErrorBoundary>
        </main>
      </div>

      {/* Chat Panel */}
      <ChatPanel />
    </div>
  )
}

export default function App() {
  const session = useSession()
  if (!session) {
    return <LoginPage onLogin={saveSession} />
  }
  return (
    <DashboardProvider>
      <AppContent session={session} />
    </DashboardProvider>
  )
}
