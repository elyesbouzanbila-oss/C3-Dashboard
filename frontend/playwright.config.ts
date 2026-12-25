import { defineConfig } from '@playwright/test'
import { join } from 'node:path'
import process from 'node:process'
import {
  E2E_BACKEND_URL,
  E2E_DATA_DIR,
  E2E_FRONTEND_URL,
  E2E_PASSWORD,
} from './e2e/data-dir'

const baseEnv = Object.fromEntries(
  Object.entries(process.env).filter((entry): entry is [string, string] => entry[1] !== undefined),
)

const backendPython = process.platform === 'win32'
  ? '.venv/Scripts/python.exe'
  : '.venv/bin/python'

export default defineConfig({
  testDir: './e2e',
  globalSetup: './e2e/global-setup.ts',
  globalTeardown: './e2e/global-teardown.ts',
  workers: 1,
  retries: 0,
  timeout: 60_000,
  use: {
    baseURL: E2E_FRONTEND_URL,
  },
  webServer: [
    {
      command: `"${backendPython}" -m uvicorn main:app --host 127.0.0.1 --port 8000 --no-proxy-headers`,
      cwd: '../backend',
      url: `${E2E_BACKEND_URL}/healthz`,
      reuseExistingServer: false,
      timeout: 60_000,
      env: {
        ...baseEnv,
        K8S_MODE: 'mock',
        SUPER_USER_PASSWORD: E2E_PASSWORD,
        POLICY_BASELINE_FILE: join(E2E_DATA_DIR, 'policy_baseline.json'),
        FINDINGS_ACK_FILE: join(E2E_DATA_DIR, 'finding_acks.json'),
        USERS_FILE: join(E2E_DATA_DIR, 'users.json'),
      },
    },
    {
      command: 'npm run dev -- --host 127.0.0.1 --port 5173 --strictPort',
      url: E2E_FRONTEND_URL,
      reuseExistingServer: false,
      timeout: 60_000,
    },
  ],
})
