export type Theme = 'gruvbox' | 'midnight'

const STORAGE_KEY = 'k8s-dashboard-theme'
const DEFAULT_THEME: Theme = 'gruvbox'

function isTheme(value: string | null): value is Theme {
  return value === 'gruvbox' || value === 'midnight'
}

export function getStoredTheme(): Theme {
  try {
    const stored = localStorage.getItem(STORAGE_KEY)
    return isTheme(stored) ? stored : DEFAULT_THEME
  } catch {
    return DEFAULT_THEME
  }
}

export function applyTheme(theme: Theme) {
  document.documentElement.dataset.theme = theme
  const meta = document.querySelector('meta[name="theme-color"]')
  if (meta) {
    meta.setAttribute('content', theme === 'gruvbox' ? '#1d2021' : '#0a1122')
  }
}

export function saveTheme(theme: Theme) {
  try {
    localStorage.setItem(STORAGE_KEY, theme)
  } catch {
    // Storage can be unavailable (private mode); the theme still applies for this session.
  }
}
