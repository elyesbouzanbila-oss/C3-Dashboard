import { tmpdir } from 'node:os'
import { join } from 'node:path'

/** Isolated state directory + password for the Playwright mock-mode servers. */
export const E2E_DATA_DIR = join(tmpdir(), 'cni-command-center-e2e')
export const E2E_PASSWORD = 'e2e-super-password-123'
export const E2E_BACKEND_URL = 'http://127.0.0.1:8000'
export const E2E_FRONTEND_URL = 'http://127.0.0.1:5173'
