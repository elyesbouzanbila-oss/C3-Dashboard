import { useState, useCallback } from 'react'
import { Icon } from './components/Icon'
import type { Session, UserRole } from './auth'
import { apiJson } from './api'
import './LoginPage.css'

interface LoginResponse {
  authenticated?: boolean
  token?: string
  username?: string
  role?: string
  expires_at?: number
  detail?: string
}

// Fixed star positions (viewBox units) so the night sky is deterministic.
const STARS: Array<[number, number, number]> = [
  [24, 38, 1.4], [66, 82, 1.1], [98, 26, 1.6], [140, 62, 1.0], [178, 30, 1.3],
  [232, 54, 1.1], [268, 22, 1.5], [306, 74, 1.2], [342, 36, 1.0], [386, 66, 1.5],
  [398, 110, 1.1], [52, 132, 1.2], [120, 116, 0.9], [330, 128, 1.3], [14, 174, 1.0],
  [400, 172, 1.2], [74, 190, 0.9], [286, 176, 1.0], [252, 108, 1.2], [164, 96, 0.9],
]

interface LoginPageProps {
  onLogin: (session: Session) => void
}

export function LoginPage({ onLogin }: LoginPageProps) {
  const [username, setUsername] = useState('')
  const [password, setPassword] = useState('')
  const [showPassword, setShowPassword] = useState(false)
  const [loading, setLoading] = useState(false)
  const [error, setError] = useState<string | null>(null)

  const handleSubmit = useCallback(async (e: React.FormEvent) => {
    e.preventDefault()
    if (!username.trim() || !password) {
      setError('Enter your username and password.')
      return
    }
    setLoading(true)
    setError(null)
    const result = await apiJson<LoginResponse>('/api/auth/login', {
      method: 'POST',
      body: { username: username.trim().toLowerCase(), password },
    })
    setLoading(false)
    const data = result.body as LoginResponse | null
    if (result.status === 0) {
      setError('Cannot reach the backend. Check that it is running.')
    } else if (result.ok && data?.authenticated && typeof data.token === 'string' && data.token) {
      onLogin({
        token: data.token,
        username: typeof data.username === 'string' && data.username ? data.username : username.trim().toLowerCase(),
        role: (data.role === 'admin' ? 'admin' : 'viewer') as UserRole,
        ...(typeof data.expires_at === 'number' ? { expiresAt: data.expires_at } : {}),
      })
    } else if (result.ok && data?.authenticated) {
      // Never start a session without a signed token from the backend.
      setError('Login did not return a session token. Try again.')
    } else if (result.status === 429) {
      setError('Too many attempts. Wait a minute and try again.')
    } else {
      setError(typeof data?.detail === 'string' ? data.detail : 'Invalid username or password')
    }
  }, [username, password, onLogin])

  return (
    <div className="login-page">
      <div className="login-scene" aria-hidden="true">
        <svg className="login-lighthouse" viewBox="0 0 420 520" preserveAspectRatio="xMidYMax meet">
          <defs>
            <linearGradient id="lh-beam" x1="0" y1="0.5" x2="1" y2="0.5">
              <stop offset="0%" stopColor="#ffe3a3" stopOpacity="0.7" />
              <stop offset="55%" stopColor="#f5c56b" stopOpacity="0.2" />
              <stop offset="100%" stopColor="#f5c56b" stopOpacity="0" />
            </linearGradient>
            <radialGradient id="lh-glow" cx="50%" cy="50%" r="50%">
              <stop offset="0%" stopColor="#ffe9b8" stopOpacity="0.95" />
              <stop offset="40%" stopColor="#f5c56b" stopOpacity="0.38" />
              <stop offset="100%" stopColor="#f5c56b" stopOpacity="0" />
            </radialGradient>
            <linearGradient id="lh-sea" x1="0" y1="0" x2="0" y2="1">
              <stop offset="0%" stopColor="#123456" />
              <stop offset="100%" stopColor="#06101f" />
            </linearGradient>
            <linearGradient id="lh-tower" x1="0" y1="0" x2="1" y2="0">
              <stop offset="0%" stopColor="#f7efe0" />
              <stop offset="55%" stopColor="#e8dcc6" />
              <stop offset="100%" stopColor="#b9ab92" />
            </linearGradient>
          </defs>

          {/* Stars */}
          {STARS.map(([x, y, r], i) => (
            <circle
              key={i}
              className="login-star"
              cx={x}
              cy={y}
              r={r}
              fill="#dfe9ff"
              style={{ animationDelay: `${(i % 7) * 0.6}s` }}
            />
          ))}

          {/* Rotating light beams — pair of opposite cones around the lantern */}
          <g className="login-beam-group">
            <polygon
              points="216,146 420,58 420,232 216,154"
              fill="url(#lh-beam)"
              transform="rotate(180 216 150)"
            />
            <polygon points="216,146 420,58 420,232 216,154" fill="url(#lh-beam)" />
          </g>

          {/* Sea */}
          <rect x="0" y="428" width="420" height="92" fill="url(#lh-sea)" />
          <g className="login-waves">
            {[-420, 0, 420].map(offset => (
              <g key={offset} transform={`translate(${offset} 0)`}>
                <path className="login-wave-1" d="M0 448 Q 30 440 60 448 T 120 448 T 180 448 T 240 448 T 300 448 T 360 448 T 420 448 L 420 520 L 0 520 Z" fill="#0d2743" opacity="0.85" />
                <path className="login-wave-2" d="M-40 470 Q -10 462 20 470 T 80 470 T 140 470 T 200 470 T 260 470 T 320 470 T 380 470 T 440 470 T 500 470 L 500 520 L -40 520 Z" fill="#081a30" opacity="0.9" />
              </g>
            ))}
          </g>
          {/* Amber reflection on the water */}
          <g className="login-reflection" opacity="0.65">
            <rect x="196" y="446" width="40" height="3" rx="1.5" fill="#f5c56b" />
            <rect x="188" y="456" width="56" height="3" rx="1.5" fill="#f5c56b" opacity="0.8" />
            <rect x="180" y="468" width="72" height="3" rx="1.5" fill="#f5c56b" opacity="0.55" />
            <rect x="192" y="482" width="48" height="3" rx="1.5" fill="#f5c56b" opacity="0.35" />
          </g>

          {/* Rock base */}
          <path d="M118 436 L142 404 L188 392 L252 392 L292 406 L314 436 Z" fill="#1b2334" />
          <path d="M142 404 L188 392 L204 410 L168 420 Z" fill="#2a3448" opacity="0.8" />

          {/* Tower — tapered body with red/cream bands */}
          <g>
            <polygon points="176,396 190,196 242,196 256,396" fill="url(#lh-tower)" />
            <polygon points="181,340 186,300 246,300 251,340" fill="#e4573a" />
            <polygon points="187,270 190,236 242,236 245,270" fill="#e4573a" />
            <polygon points="192,214 193,204 239,204 240,214" fill="#e4573a" opacity="0.9" />
            {/* Shaded right side */}
            <polygon points="222,396 228,196 242,196 256,396" fill="#000" opacity="0.16" />
            {/* Door */}
            <path d="M203 396 L203 372 Q 216 360 229 372 L 229 396 Z" fill="#2b2430" />
            {/* Windows */}
            <rect x="212" y="312" width="12" height="18" rx="6" fill="#1d2b45" />
            <rect x="214" y="250" width="10" height="15" rx="5" fill="#1d2b45" />
          </g>

          {/* Gallery deck + railing */}
          <rect x="176" y="190" width="80" height="8" rx="3" fill="#3a4460" />
          <rect x="182" y="176" width="68" height="4" rx="2" fill="#3a4460" />
          {[184, 198, 212, 226, 240, 248].map(x => (
            <rect key={x} x={x} y="176" width="2.5" height="16" fill="#3a4460" />
          ))}

          {/* Lantern room */}
          <rect x="194" y="140" width="44" height="38" rx="3" fill="#f9d98b" />
          <rect x="194" y="140" width="44" height="38" rx="3" fill="none" stroke="#3a4460" strokeWidth="3" />
          <line x1="208" y1="141" x2="208" y2="177" stroke="#3a4460" strokeWidth="2.5" />
          <line x1="224" y1="141" x2="224" y2="177" stroke="#3a4460" strokeWidth="2.5" />
          {/* Lamp core */}
          <circle cx="216" cy="159" r="9" fill="#fff6dd" />

          {/* Roof + finial */}
          <path d="M188 140 L216 108 L244 140 Z" fill="#c8462e" />
          <path d="M216 108 L244 140 L228 140 Z" fill="#000" opacity="0.15" />
          <rect x="214" y="96" width="4" height="14" rx="2" fill="#3a4460" />
          <circle cx="216" cy="94" r="4" fill="#f5c56b" />

          {/* Lantern glow */}
          <circle className="login-glow" cx="216" cy="158" r="78" fill="url(#lh-glow)" />
        </svg>

        <div className="login-scene-caption">
          <span className="login-scene-kicker">Night Watch</span>
          <p>Every cluster change passes the beacon.</p>
        </div>
      </div>

      <div className="login-panel">
        <div className="login-card">
          <div className="login-brand">
            <img src="/logo.svg" alt="" className="login-brand-logo" />
            <div>
              <h1>Pharos</h1>
              <span>Calico Diagnostics</span>
            </div>
          </div>

          <h2 className="login-title">Sign in</h2>
          <p className="login-subtitle">Enter your username and password.</p>

          <form onSubmit={handleSubmit} className="login-form">
            <div className="login-field">
              <label htmlFor="login-username" className="login-label">Username</label>
              <div className="login-input-wrap">
                <span className="login-input-icon"><Icon name="user" size={15} /></span>
                <input
                  id="login-username"
                  type="text"
                  className="login-input login-username-input"
                  value={username}
                  onChange={e => setUsername(e.target.value)}
                  placeholder="e.g. super-user"
                  autoComplete="username"
                  autoCapitalize="none"
                  spellCheck={false}
                  autoFocus
                  disabled={loading}
                />
              </div>
            </div>

            <div className="login-field">
              <label htmlFor="login-password" className="login-label">Password</label>
              <div className="login-password-wrap">
                <span className="login-input-icon"><Icon name="lock" size={15} /></span>
                <input
                  id="login-password"
                  type={showPassword ? 'text' : 'password'}
                  className="login-input login-password-input"
                  value={password}
                  onChange={e => setPassword(e.target.value)}
                  placeholder="Enter your password"
                  autoComplete="current-password"
                  disabled={loading}
                />
                <button
                  type="button"
                  className="login-eye-btn"
                  onClick={() => setShowPassword(v => !v)}
                  aria-label={showPassword ? 'Hide password' : 'Show password'}
                  title={showPassword ? 'Hide password' : 'Show password'}
                >
                  <Icon name={showPassword ? 'eye-off' : 'eye'} size={16} />
                </button>
              </div>
            </div>

            {error && (
              <div className="login-error" role="alert">
                <Icon name="alert-triangle" size={14} />
                <span>{error}</span>
              </div>
            )}

            <button type="submit" className="login-submit" disabled={loading || !username.trim() || !password}>
              {loading ? (
                <><div className="spinner login-spinner" /> Checking...</>
              ) : (
                <><Icon name="unlock" size={15} /> Sign in</>
              )}
            </button>
          </form>

          <p className="login-hint">
            <strong>Admin</strong> accounts can change cluster resources and manage users.{' '}
            <strong>Viewer</strong> accounts can only read, and do not see the Tools tab.
          </p>
        </div>
      </div>
    </div>
  )
}
