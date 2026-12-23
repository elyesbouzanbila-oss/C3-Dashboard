import { useState } from 'react'
import { Icon } from './Icon'
import { DiagnosticsPanel } from './DiagnosticsPanel'
import { ClusterConfigPanel } from './ClusterConfigPanel'
import { UsersPanel } from './UsersPanel'
import { useSession } from '../auth'

type ToolsSubview = 'diagnostics' | 'configure' | 'users'

const TOOLS_VIEWS: { id: ToolsSubview; label: string; icon: React.ReactNode; adminOnly?: boolean }[] = [
  { id: 'diagnostics', label: 'Diagnostics', icon: <Icon name="play" size={14} /> },
  { id: 'configure', label: 'Configure', icon: <Icon name="settings" size={14} /> },
  { id: 'users', label: 'Users', icon: <Icon name="users" size={14} />, adminOnly: true },
]

export function ToolsSection() {
  const session = useSession()
  const isAdmin = session?.role === 'admin'
  const views = TOOLS_VIEWS.filter(view => !view.adminOnly || isAdmin)

  const [activeView, setActiveView] = useState<ToolsSubview>('diagnostics')
  const currentView: ToolsSubview = views.some(view => view.id === activeView) ? activeView : 'diagnostics'

  return (
    <div className="section-tools">
      {/* Sub-navigation */}
      <div className="network-subnav">
        {views.map(view => (
          <button
            key={view.id}
            className={`network-subnav-item ${currentView === view.id ? 'active' : ''}`}
            onClick={() => setActiveView(view.id)}
            aria-current={currentView === view.id ? 'page' : undefined}
          >
            <span className="network-subnav-icon">{view.icon}</span>
            <span className="network-subnav-label">{view.label}</span>
          </button>
        ))}
      </div>

      {/* Content */}
      <div className="network-content">
        {currentView === 'diagnostics' && <DiagnosticsPanel />}
        {currentView === 'configure' && <ClusterConfigPanel />}
        {currentView === 'users' && isAdmin && <UsersPanel />}
      </div>
    </div>
  )
}
